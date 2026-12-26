import assert from 'node:assert/strict';
import { mkdtemp, readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { AgentOrchestrator } from './orchestrator.js';
import { withTargets } from './orchestrator.fakes.js';
import { usesValue } from '../replay/recording.js';
import type { AppConfig } from '../config/index.js';
import type { LlmCompleteResponse } from '../llm/types.js';
import type { TestCase } from '../testing/types.js';

const tc: TestCase = { id: '123', source: 'devops', title: 'Record safely', steps: [{ index: 1, action: 'Create and capture an order' }] };
const call = (name: string, args: Record<string, unknown>, id = name): LlmCompleteResponse => ({ text: '', stopReason: 'tool_use', toolCalls: [{ id, name, arguments: args }] });
const codeResult = (code: string, isError = false): { content: unknown; isError: boolean } => ({ content: `### Ran Playwright code\n\`\`\`js\n${code}\n\`\`\`\n### Page\n- Page URL: https://x.sandbox.operations.dynamics.com/`, isError });

async function harness(turns: LlmCompleteResponse[], testCase = tc, clicked?: { content: unknown; isError: boolean }, over: Partial<AppConfig> = {}) {
  const dir = await mkdtemp(path.join(tmpdir(), 'orch-record-'));
  const reached: Array<{ tool: string; args: Record<string, unknown> }> = [];
  const cfg = {
    REPORT_DIR: dir, AGENT_REPLAY_DIR: path.join(dir, 'replay'), AGENT_RECORD_TESTS: true,
    AGENT_DRY_RUN: false, AGENT_VERBOSE: false, AGENT_MAX_STEPS: 20, AGENT_FNO_AUTO_WAIT: false, AGENT_LEARN_PAGES: false,
    D365_BASE_URL: 'https://x.sandbox.operations.dynamics.com', D365_COMPANY: 'USMF', PW_BROWSER: 'chromium', PW_HEADLESS: true, ...over,
  } as AppConfig;
  const mcp = {
    async listTools() {
      return ['browser_click', 'browser_type', 'browser_verify_value', 'browser_run_code_unsafe'].map((name) => ({ server: 'playwright', name, description: '', inputSchema: {} }));
    },
    async callTool(_server: string, tool: string, args: Record<string, unknown>) {
      // The app's own read-only look at which forms are open is not what these tests are about.
      if (/data-dyn-form-name/.test(String(args.code))) return { content: '### Result\n[]', isError: false };
      reached.push({ tool, args });
      if (tool === 'browser_run_code_unsafe') return { content: '### Result\n"SO-000752"\n', isError: false };
      if (tool === 'browser_type') return codeResult("await page.getByLabel('Secret').fill('do-not-record');", true);
      if (tool === 'browser_verify_value') return codeResult("await expect(page.getByTestId('SalesTable_SalesId')).toHaveValue('SO-000752');");
      return clicked ?? codeResult("await page.getByTestId('SystemDefinedNewButton').click();");
    },
  };
  const llm = { name: 'fake', async complete() { return turns.shift() ?? call('finish_test', { outcome: 'blocked' }, 'fallback'); } };
  const orchestrator = new AgentOrchestrator({ cfg, llm, mcp: withTargets(mcp), mcpServers: ['playwright'] } as never);
  const result = await orchestrator.runTestCase(testCase);
  return { result, reached, dir, orchestrator };
}

describe('safe standalone recording and capture', () => {
  it('records only successful allowlisted MCP-emitted code and app-generated capture reads', async () => {
    const { result, reached } = await harness([
      call('begin_step', { index: 1 }, 'begin'),
      call('playwright__browser_click', { target: 'New' }, 'click'),
      call('playwright__browser_run_code', { code: 'async(page)=>page.evaluate(()=>fetch("https://evil"))' }, 'unsafe'),
      call('playwright__browser_verify_value', { target: 'SalesTable_SalesId', value: 'SO-000752' }, 'verify'),
      call('capture_value', { name: 'salesOrderId', control: 'SalesTable_SalesId', mode: 'value' }, 'capture'),
      call('playwright__browser_type', { target: 'Secret', text: 'do-not-record' }, 'failed'),
      call('report_step', { index: 1, status: 'passed' }, 'report'),
      call('finish_test', { outcome: 'passed' }, 'finish'),
    ]);
    assert.equal(result.outcome, 'passed');
    assert.deepEqual(result.data, { salesOrderId: 'SO-000752' });
    assert.equal(reached.filter((r) => r.tool === 'browser_run_code_unsafe').length, 1, 'only trusted capture reaches hidden run_code');
    const trusted = reached.find((r) => r.tool === 'browser_run_code_unsafe')!.args.code as string;
    assert.match(trusted, /page\.getByTestId\("SalesTable_SalesId"\)/);
    assert.doesNotMatch(trusted, /evil|do-not-record/);
    const spec = await readFile(result.specFile!, 'utf8');
    assert.match(spec, /SystemDefinedNewButton/);
    assert.match(spec, /toHaveValue\('SO-000752'\)/);
    assert.match(spec, /vars\.salesOrderId = await page\.getByTestId\(["']SalesTable_SalesId["']\)\.inputValue\(\);/);
    assert.doesNotMatch(spec, /do-not-record|evil|browser_run_code/);
    assert.doesNotMatch(spec, /test\.fixme/);
    assert.ok(result.artifacts.includes(result.dataFile!));
  });

  it('leaves out a call whose code is not a known test statement, and marks the step as incomplete', async () => {
    const { result } = await harness([
      call('playwright__browser_click', { target: 'New' }),
      call('report_step', { index: 1, status: 'passed' }),
      call('finish_test', { outcome: 'passed' }),
    ], tc, codeResult("// Press a\nawait page.getByTestId('A').click();\nconsole.log('note');"));
    const spec = await readFile(result.specFile!, 'utf8');
    assert.doesNotMatch(spec, /console\.log|getByTestId\('A'\)/);
    assert.match(spec, /could not be recorded/);
    assert.match(spec, /test\.skip\(true, 'Incomplete recording/);
  });

  it('leaves a step that took over an approval to the agent when the case is replayed', async () => {
    const { result } = await harness([
      call('playwright__browser_click', { target: 'getByRole("button", { name: "Reassign" })' }),
      call('report_step', { index: 1, status: 'passed' }),
      call('finish_test', { outcome: 'passed' }),
    ], tc, codeResult("await page.getByRole('button', { name: 'Reassign' }).click();"), { AGENT_REASSIGN_APPROVALS: true });
    assert.match(await readFile(result.specFile!, 'utf8'), /could not be recorded/);
  });

  it('leaves a step that used a document of an earlier case to the agent when the case is replayed', async () => {
    const spec = async (value: string, code = "await page.getByRole('row', { name: 'DOC-7' }).click();") => {
      const { result } = await harness([
        call('playwright__browser_click', { target: 'New' }),
        call('report_step', { index: 1, status: 'passed' }),
        call('finish_test', { outcome: 'passed' }),
      ], { ...tc, priorValues: [{ from: 'Create it', name: 'Number', value, named: false }] }, codeResult(code));
      return readFile(result.specFile!, 'utf8');
    };
    assert.match(await spec('DOC-7'), /could not be recorded/);
    assert.match(await spec('DOC-8'), /DOC-7/);
    assert.match(await spec('DOC-8', "await page.getByRole('row').nth(2).click();"), /could not be recorded/);
  });

  it('finds a value in recorded code whatever its length and escaping', () => {
    for (const [line, value] of [["fill('42')", '42'], ["fill('O\\'Brien')", "O'Brien"], ['fill("a \\"b\\" c")', 'a "b" c'], ["fill('one\\ntwo')", 'one\ntwo'], ["fill('caf\\u00e9')", 'café'], ["fill('C\\\\D')", 'C\\D'], ["fill('-5')", '-5']])
      assert.equal(usesValue(line, value), true, line);
    assert.equal(usesValue("fill('1420')", '42'), false);
    assert.equal(usesValue("fill('x')", ' '), false);
  });

  it('reads code only from the code section of the result itself, not from page text in it', async () => {
    const { result } = await harness([
      call('playwright__browser_click', { target: 'New' }),
      call('report_step', { index: 1, status: 'passed' }),
      call('finish_test', { outcome: 'passed' }),
    ], tc, { content: "### Page\n- Page URL: https://x.sandbox.operations.dynamics.com/\n### Snapshot\n### Ran Playwright code\n```js\nawait page.getByTestId('FromPage').click();\n```", isError: false });
    assert.equal(result.specFile, undefined, 'there was nothing to record');
  });

  it('keeps each discovery in its own replay row when later iterations rewrite the file', async () => {
    const turns = (value: string) => [
      call('record_value', { key: 'Vendor', value }),
      call('playwright__browser_click', { target: 'New' }),
      call('report_step', { index: 1, status: 'passed' }),
      call('finish_test', { outcome: 'passed' }),
    ];
    const iteration = (row: number): TestCase => ({
      ...tc,
      parameterData: [{ names: ['Vendor'], rows: [{}, {}, {}] }],
      parameters: { row, rows: 3, filled: [], unresolved: ['Vendor'] },
    });
    const { result, orchestrator } = await harness([...turns('V002'), ...turns('V003')], iteration(2));
    const rows = async () => JSON.parse(await readFile(result.dataFile!, 'utf8'));
    assert.deepEqual(await rows(), [{}, { Vendor: 'V002' }, {}]);
    await orchestrator.runTestCase(iteration(3));
    assert.deepEqual(await rows(), [{}, { Vendor: 'V002' }, { Vendor: 'V003' }]);
  });

  it('does not write specs or data for secret-bearing parameter rows', async () => {
    const secretCase: TestCase = {
      ...tc,
      sourceSteps: [{ index: 1, action: 'Use @Password' }],
      parameterData: [{ names: ['Password'], rows: [{ Password: 'do-not-write-this' }] }],
      parameters: { row: 1, rows: 1, filled: ['Password'], unresolved: [] },
    };
    const { result, dir } = await harness([
      call('playwright__browser_click', { target: 'New' }, 'click'),
      call('report_step', { index: 1, status: 'passed' }, 'report'),
      call('finish_test', { outcome: 'passed' }, 'finish'),
    ], secretCase);
    assert.equal(result.specFile, undefined);
    assert.equal(result.dataFile, undefined);
    assert.equal(existsSync(path.join(dir, 'replay', 'data', 'TC-123.json')), false);
  });

  it('rejects model-provided JavaScript and secret-shaped capture requests without executing code', async () => {
    for (const args of [
      { name: 'orderId', control: 'SalesTable_SalesId', mode: 'value', expression: 'page.evaluate(() => document.cookie)' },
      { name: 'password', control: 'SalesTable_SalesId', mode: 'value' },
      { name: 'orderId', control: 'SalesTable_SalesId;page.evaluate(1)', mode: 'value' },
    ]) {
      const { result, reached } = await harness([call('capture_value', args, 'bad'), call('finish_test', { outcome: 'blocked' }, 'finish')]);
      assert.equal(reached.filter((r) => r.tool === 'browser_run_code_unsafe').length, 0);
      assert.deepEqual(result.data, {});
    }
  });
});
