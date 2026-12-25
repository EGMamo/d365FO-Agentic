import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { describe, it } from 'node:test';
import { AgentOrchestrator } from './orchestrator.js';
import type { AppConfig } from '../config/index.js';
import type { LlmCompleteRequest, LlmCompleteResponse } from '../llm/types.js';
import type { TestCase } from '../testing/types.js';
import { replayProjectConfig, writeSpec } from '../replay/spec.js';
import { fakePage } from '../replay/replay-first.fakes.js';

const BASE = 'https://x.sandbox.operations.dynamics.com';
const tc: TestCase = {
  id: '30', source: 'devops', title: 'Create purchase order',
  steps: [
    { index: 1, action: 'Open purchase orders and create a new one' },
    { index: 2, action: 'Enter the vendor and save', expected: 'The order is saved' },
    { index: 3, action: 'Confirm the order', expected: 'Status is Confirmed' },
  ],
};
const call = (name: string, args: Record<string, unknown>, id = name): LlmCompleteResponse => ({ text: '', stopReason: 'tool_use', toolCalls: [{ id, name, arguments: args }] });

/** A recording as the agent saved it after a passing run. `check2: false` drops step 2's check. */
async function recorded(check2 = true) {
  const dir = await mkdtemp(path.join(tmpdir(), 'orch-replay-first-'));
  const cfg = {
    REPORT_DIR: dir, AGENT_REPLAY_DIR: path.join(dir, 'replay'), AGENT_RECORD_TESTS: true, AGENT_REPLAY_FIRST: true,
    AGENT_DRY_RUN: false, AGENT_VERBOSE: false, AGENT_MAX_STEPS: 20, AGENT_FNO_AUTO_WAIT: false, AGENT_LEARN_PAGES: false,
    AGENT_PREFLIGHT: 'off', D365_BASE_URL: BASE, D365_COMPANY: 'USMF', PW_BROWSER: 'chromium', PW_HEADLESS: true,
  } as AppConfig;
  writeSpec({
    cfg: replayProjectConfig(cfg), testCase: tc, rows: [{}], recordedRow: 0, setup: [`await page.goto('${BASE}/?cmp=USMF&mi=PurchTableListPage');`],
    steps: [
      { index: 1, code: ["await page.getByTestId('SystemDefinedNewButton').click();"] },
      { index: 2, code: ["await page.getByTestId('PurchTable_OrderAccount').fill('1001');", "await page.getByTestId('SystemDefinedSaveButton').click();", ...(check2 ? ["await expect(page.getByText('Saved')).toBeVisible();"] : [])] },
      { index: 3, code: ["await page.getByTestId('Confirm').click();", "await expect(page.getByTestId('PurchTable_Status')).toHaveValue('Confirmed');"] },
    ],
    vars: [], result: { outcome: 'passed', summary: 'ok' },
  });
  return cfg;
}

/** Playwright MCP stand-in: the trusted run-code tool executes code in a vm holding only `page`, like the real one. */
function harness(cfg: AppConfig, page: ReturnType<typeof fakePage>, turns: LlmCompleteResponse[] = []) {
  const reached: string[] = [];
  const asked: LlmCompleteRequest[] = [];
  const mcp = {
    async listTools() {
      return ['browser_click', 'browser_snapshot', 'browser_run_code_unsafe'].map((name) => ({ server: 'playwright', name, description: '', inputSchema: {} }));
    },
    async callTool(_server: string, tool: string, args: Record<string, unknown>) {
      reached.push(tool);
      if (tool !== 'browser_run_code_unsafe') return { content: '### Result\nDone\n### Page\n- Page URL: ' + BASE + '/\n### Snapshot\n```yaml\n- textbox "Status" [ref=e9]: Confirmed\n```', isError: false };
      try {
        const fn = vm.runInContext(`(${String(args.code)})`, vm.createContext({ page })) as (p: unknown) => Promise<unknown>;
        return { content: `### Result\n${JSON.stringify(await fn(page))}\n`, isError: false };
      } catch (e) {
        return { content: [{ type: 'text', text: `### Error\n${(e as Error).message}` }], isError: true };
      }
    },
  };
  const llm = { name: 'fake', async complete(req: LlmCompleteRequest) { asked.push(req); return turns.shift() ?? call('finish_test', { outcome: 'blocked' }, 'fallback'); } };
  return { run: () => new AgentOrchestrator({ cfg, llm, mcp, mcpServers: ['playwright'] } as never).runTestCase(tc), reached, asked };
}

describe('replay first, agent on a miss', () => {
  it('passes a case its recording runs and checks in full, with no model call', async () => {
    const cfg = await recorded();
    const page = fakePage({ PurchTable_Status: 'Confirmed' });
    const h = harness(cfg, page);
    const result = await h.run();
    assert.equal(result.outcome, 'passed');
    assert.equal(result.executionMode, 'replay');
    assert.equal(result.replay?.outcome, 'passed');
    assert.equal(h.asked.length, 0, 'no model call at all: no budget, no preflight, no turns');
    assert.deepEqual(result.usage, { turns: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, modelMs: 0 });
    assert.deepEqual(result.steps.map((s) => [s.index, s.status, s.verified]), [[1, 'passed', undefined], [2, 'passed', true], [3, 'passed', true]]);
    assert.deepEqual(h.reached, Array(4).fill('browser_run_code_unsafe'), 'setup and three steps, one trusted call each');
    assert.equal(page.calls[0], `goto ${BASE}/?cmp=USMF&mi=PurchTableListPage`);
  });

  it('hands the failing step and the rest to the agent, which starts there on the same page', async () => {
    const cfg = await recorded();
    const h = harness(cfg, fakePage({ PurchTable_Status: 'Draft' }), [
      call('playwright__browser_click', { target: 'Confirm' }, 'click'),
      call('report_step', { index: 3, status: 'passed', observed: 'Status: "Confirmed"', verified: true }, 'report'),
      call('finish_test', { outcome: 'passed' }, 'finish'),
    ]);
    const result = await h.run();
    assert.equal(result.outcome, 'passed');
    assert.equal(h.asked.length, 3, 'only the agent turns for step 3');
    const prompt = h.asked[0].messages[0].content;
    assert.match(prompt, /Steps 1, 2 were replayed from this case's saved recording/);
    assert.match(prompt, /Start at step 3\. The recording could not do it: The recorded actions failed: .*Replay check failed: expect\(getByTestId\('PurchTable_Status'\)\)\.toHaveValue \(value "Draft"\)/);
    assert.deepEqual(result.steps.map((s) => [s.index, s.status]), [[1, 'passed'], [2, 'passed'], [3, 'passed']]);
    assert.match(result.steps[0].observed!, /Replayed from the recording/);
  });

  it('does not count a step whose expected result the recording never checked: the agent takes it', async () => {
    const cfg = await recorded(false);
    const h = harness(cfg, fakePage({ PurchTable_Status: 'Confirmed' }));
    const result = await h.run();
    assert.ok(h.asked.length > 0);
    assert.match(h.asked[0].messages[0].content, /Start at step 2\. The recording could not do it: the recording has no check of this step's expected result/);
    assert.deepEqual(result.steps.filter((s) => s.status === 'passed').map((s) => s.index), [1]);
    assert.notEqual(result.outcome, 'passed', 'the scripted agent did not finish step 2, so the case is not a pass');
  });

  it('is off unless asked for', async () => {
    const cfg = { ...(await recorded()), AGENT_REPLAY_FIRST: false } as AppConfig;
    const h = harness(cfg, fakePage({ PurchTable_Status: 'Confirmed' }));
    await h.run();
    assert.ok(!h.reached.includes('browser_run_code_unsafe'));
    assert.ok(h.asked.length > 0);
  });
});
