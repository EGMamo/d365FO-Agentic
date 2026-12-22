import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import type { AppConfig } from '../config/index.js';
import type { LlmCompleteRequest, LlmCompleteResponse, LlmMessage } from '../llm/types.js';
import type { TestCase } from '../testing/types.js';
import { AgentOrchestrator } from './orchestrator.js';
import { METER_PREFIX, meterLine } from './usage-meter.js';

describe('meterLine', () => {
  it('shows turns, tokens, cost and time against the budget', () => {
    assert.equal(
      meterLine({ turns: 18, maxTurns: 42, tokens: 61_400, tokenLimit: 120_000, costUsd: 0.8412, elapsedMs: 190_000, timeoutMs: 540_000 }),
      '[Run budget] Turn 18 of 42, 61K of 120K tokens, about $0.84, 3m 10s of 9m.',
    );
  });

  it('leaves out the cost without a price, and the limit when there is none', () => {
    assert.equal(
      meterLine({ turns: 1, maxTurns: 20, tokens: 950, tokenLimit: 0, elapsedMs: 4_000, timeoutMs: 0 }),
      '[Run budget] Turn 1 of 20, 950 tokens, 4s.',
    );
    assert.match(meterLine({ turns: 2, maxTurns: 20, tokens: 1_250_000, tokenLimit: 2_000_000, costUsd: 0.004, elapsedMs: 3_900_000, timeoutMs: 7_200_000 }), /1\.3M of 2M tokens, under \$0\.01, 1h 5m of 2h\./);
  });
});

describe('usage meter in a run', () => {
  const tc: TestCase = { id: 'T1', source: 'local', title: 'meter', steps: [{ index: 1, action: 'Open' }] };

  async function run(over: Partial<AppConfig>) {
    const dir = await mkdtemp(join(tmpdir(), 'meter-'));
    const seen: LlmMessage[][] = [];
    const turns: LlmCompleteResponse[] = [
      { text: '', stopReason: 'tool_use', toolCalls: [{ id: '1', name: 'record_value', arguments: { key: 'a', value: 'b' } }], usage: { inputTokens: 1000, outputTokens: 200 } },
      { text: '', stopReason: 'tool_use', toolCalls: [{ id: '2', name: 'finish_test', arguments: { outcome: 'blocked', errorMessage: 'stop' } }], usage: { inputTokens: 1000, outputTokens: 100 } },
    ];
    const cfg = {
      LLM_PROVIDER: 'anthropic', LLM_MODEL: 'claude-opus-5-5', AGENT_DRY_RUN: true, AGENT_VERBOSE: false, AGENT_MAX_STEPS: 20,
      AGENT_MAX_TOKENS_PER_TEST: 100_000, REPORT_DIR: dir, D365_BASE_URL: 'https://x', D365_COMPANY: 'USMF', ...over,
    } as AppConfig;
    const llm = { name: 'fake', async complete(req: LlmCompleteRequest) { seen.push(structuredClone(req.messages)); return turns.shift()!; } };
    const mcp = { async listTools() { return []; }, async callTool() { return { content: 'page', isError: false }; } };
    await new AgentOrchestrator({ cfg, llm, mcp, mcpServers: [] } as never).runTestCase(tc);
    return seen;
  }

  it('adds the meter as its own message after the tool results, leaving them unchanged', async () => {
    const seen = await run({ AGENT_USAGE_METER: true });
    const [tool, meter] = seen[1].slice(-2);
    assert.equal(tool.role, 'tool');
    assert.deepEqual(JSON.parse(tool.content), { ok: true, recorded: 'a' });
    assert.equal(meter.role, 'user');
    assert.equal(meter.content, `${METER_PREFIX} Turn 1 of 20, 1K of 100K tokens, under $0.01, 0s of 4m.`);
  });

  it('shows nothing when it is off', async () => {
    const seen = await run({ AGENT_USAGE_METER: false });
    assert.equal(seen[1].at(-1)!.role, 'tool');
    assert.ok(seen[1].every((m) => !m.content.includes(METER_PREFIX)));
  });
});
