import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { AgentOrchestrator, turnBudget } from './orchestrator.js';
import type { AppConfig } from '../config/index.js';
import type { LlmCompleteResponse, LlmMessage } from '../llm/types.js';
import type { TestCase } from '../testing/types.js';

const tc: TestCase = { id: 'T1', source: 'local', title: 'login', steps: [{ index: 1, action: 'Open' }] };

function build(dir: string, over: Partial<AppConfig>, next: () => LlmCompleteResponse, called: string[]) {
  const cfg = {
    LLM_PROVIDER: 'anthropic', AGENT_DRY_RUN: true, AGENT_VERBOSE: false, AGENT_MAX_STEPS: 20,
    REPORT_DIR: dir,
    D365_BASE_URL: 'https://x', D365_COMPANY: 'USMF', ...over,
  } as AppConfig;
  const llm = { name: 'fake', async complete() { return next(); } };
  const mcp = {
    async listTools() { return []; },
    async callTool(_s: string, tool: string) { called.push(tool); return { content: 'page', isError: false }; },
  };
  return new AgentOrchestrator({ cfg, llm, mcp, mcpServers: ['playwright', 'learn'] } as never);
}

const nav = (id: string): LlmCompleteResponse => ({
  text: '', stopReason: 'tool_use',
  toolCalls: [{ id, name: 'playwright__browser_navigate', arguments: { url: 'https://x' } }],
});

describe('dry-run classification', () => {
  it('skips state-changing browser tools but still runs read-only ones', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'orch-'));
    const called: string[] = [];
    const tools = ['browser_snapshot', 'browser_take_screenshot', 'browser_wait_for', 'browser_click', 'browser_type', 'browser_fill_form', 'browser_press_key', 'browser_select_option'];
    const turns: LlmCompleteResponse[] = [
      ...tools.map((t, i): LlmCompleteResponse => ({ text: '', stopReason: 'tool_use', toolCalls: [{ id: String(i), name: `playwright__${t}`, arguments: { i } }] })),
      { text: '', stopReason: 'tool_use', toolCalls: [{ id: 'f', name: 'finish_test', arguments: { outcome: 'passed' } }] },
    ];
    await build(dir, {}, () => turns.shift()!, called).runTestCase(tc);
    assert.deepEqual(called, ['browser_snapshot', 'browser_take_screenshot', 'browser_wait_for']);
  });

  it('executes browser_navigate in a dry run', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'orch-'));
    const called: string[] = [];
    const turns = [nav('1'), { text: '', stopReason: 'tool_use', toolCalls: [{ id: '2', name: 'finish_test', arguments: { outcome: 'passed' } }] } as LlmCompleteResponse];
    const res = await build(dir, {}, () => turns.shift()!, called).runTestCase(tc);
    assert.deepEqual(called, ['browser_navigate']);
    assert.equal(res.outcome, 'passed');
  });
});

describe('repeated tool call guard', () => {
  it('stops with a clear message after too many identical consecutive calls', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'orch-'));
    const called: string[] = [];
    let n = 0;
    const res = await build(dir, { AGENT_MAX_REPEATED_CALLS: 3 }, () => nav(String(n++)), called).runTestCase(tc);
    assert.equal(res.outcome, 'blocked');
    assert.equal(called.length, 3);
    assert.match(res.errorMessage ?? '', /browser_navigate.*4 times in a row/);
  });

  it('does not trigger when calls differ, and 0 disables it', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'orch-'));
    const called: string[] = [];
    let n = 0;
    const mk = (): LlmCompleteResponse => n++ < 6
      ? { text: '', stopReason: 'tool_use', toolCalls: [{ id: String(n), name: 'playwright__browser_navigate', arguments: { url: `https://x/${n % 2}` } }] }
      : { text: '', stopReason: 'tool_use', toolCalls: [{ id: 'f', name: 'finish_test', arguments: { outcome: 'passed' } }] };
    assert.equal((await build(dir, {}, mk, called).runTestCase(tc)).outcome, 'passed');

    n = 0; called.length = 0;
    await build(dir, { AGENT_MAX_REPEATED_CALLS: 0, AGENT_MAX_STEPS: 5 }, () => nav(String(n++)), called).runTestCase(tc);
    assert.equal(called.length, 5);
  });
});

describe('empty model response', () => {
  it('nudges once then continues when the model later calls a tool', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'orch-'));
    const called: string[] = [];
    const turns: LlmCompleteResponse[] = [
      { text: '', stopReason: 'end_turn', toolCalls: [] },
      { text: '', stopReason: 'tool_use', toolCalls: [{ id: 'f', name: 'finish_test', arguments: { outcome: 'passed' } }] },
    ];
    const res = await build(dir, {}, () => turns.shift()!, called).runTestCase(tc);
    assert.equal(res.outcome, 'passed');
    assert.equal(turns.length, 0);
  });

  it('blocks after a second empty response', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'orch-'));
    const called: string[] = [];
    const res = await build(dir, {}, () => ({ text: '', stopReason: 'end_turn', toolCalls: [] }), called).runTestCase(tc);
    assert.equal(res.outcome, 'blocked');
    assert.match(res.errorMessage ?? '', /no tool calls and no final verdict/);
  });
});

describe('bare playwright tool names', () => {
  it('accepts browser_navigate without the playwright__ prefix', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'orch-'));
    const called: string[] = [];
    const turns: LlmCompleteResponse[] = [
      { text: '', stopReason: 'tool_use', toolCalls: [{ id: '1', name: 'browser_navigate', arguments: { url: 'https://x' } }] },
      { text: '', stopReason: 'tool_use', toolCalls: [{ id: 'f', name: 'finish_test', arguments: { outcome: 'passed' } }] },
    ];
    const res = await build(dir, {}, () => turns.shift()!, called).runTestCase(tc);
    assert.equal(res.outcome, 'passed');
    assert.deepEqual(called, ['browser_navigate']);
  });
});

describe('same data query', () => {
  const query = (id: string, filter: string, extra: Record<string, unknown> = {}): LlmCompleteResponse => ({
    text: '', stopReason: 'tool_use',
    toolCalls: [{ id, name: 'd365_odata_query', arguments: { entity: 'VendorsV2', company: 'USMF', filter, ...extra } }],
  });

  it('holds the same query after a snapshot and still runs a different one', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'orch-'));
    const notes: string[] = [];
    const turns: LlmCompleteResponse[] = [
      query('1', "Name eq 'A'", { select: 'A,B', top: 5 }),
      query('2', "Name eq 'A'", { select: 'B,A', top: 25, orderby: 'Name' }),
      { text: '', stopReason: 'tool_use', toolCalls: [{ id: 's', name: 'playwright__browser_snapshot', arguments: {} }] },
      query('3', "Name eq 'A'"),
      query('4', "Name eq 'B'"),
      { text: '', stopReason: 'tool_use', toolCalls: [{ id: 'f', name: 'finish_test', arguments: { outcome: 'passed' } }] },
    ];
    const cfg = {
      LLM_PROVIDER: 'anthropic', AGENT_DRY_RUN: true, AGENT_VERBOSE: false, AGENT_MAX_STEPS: 20,
      REPORT_DIR: dir, D365_BASE_URL: 'https://x', D365_COMPANY: 'USMF',
    } as AppConfig;
    const llm = {
      name: 'fake',
      async complete(req: { messages: LlmMessage[] }) {
        const last = req.messages.filter((m) => m.role === 'tool').at(-1);
        if (last) notes.push(last.content);
        return turns.shift()!;
      },
    };
    const mcp = { async listTools() { return []; }, async callTool() { return { content: 'page', isError: false }; } };
    const res = await new AgentOrchestrator({ cfg, llm, mcp, mcpServers: ['playwright'] } as never).runTestCase(tc);
    assert.equal(res.outcome, 'passed');
    assert.match(notes[1], /same query was already run/);
    assert.match(notes[3], /same query was already run/);
    assert.doesNotMatch(notes[4], /same query was already run/);
  });

  it('does not end the case when the same data query is repeated, and points at the open form', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'orch-'));
    const notes: string[] = [];
    let n = 0;
    const cfg = {
      LLM_PROVIDER: 'anthropic', AGENT_DRY_RUN: true, AGENT_VERBOSE: false, AGENT_MAX_STEPS: 20,
      AGENT_MAX_REPEATED_CALLS: 3, REPORT_DIR: dir, D365_BASE_URL: 'https://x', D365_COMPANY: 'USMF',
    } as AppConfig;
    const llm = {
      name: 'fake',
      async complete(req: { messages: LlmMessage[] }) {
        const last = req.messages.filter((m) => m.role === 'tool').at(-1);
        if (last) notes.push(last.content);
        n += 1;
        if (n > 4) return { text: '', stopReason: 'tool_use' as const, toolCalls: [{ id: 'f', name: 'finish_test', arguments: { outcome: 'passed' } }] };
        return query(String(n), "Name eq 'A'");
      },
    };
    const mcp = { async listTools() { return []; }, async callTool() { return { content: 'page', isError: false }; } };
    const res = await new AgentOrchestrator({ cfg, llm, mcp, mcpServers: ['playwright'] } as never).runTestCase(tc);
    assert.equal(res.outcome, 'passed');
    assert.doesNotMatch(res.errorMessage ?? '', /identical arguments/);
    assert.match(notes[3], /form already open/);
  });

  it('does not end the case when the same browser find is repeated, and points at the open form', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'orch-'));
    const notes: string[] = [];
    const called: string[] = [];
    let n = 0;
    const cfg = {
      LLM_PROVIDER: 'anthropic', AGENT_DRY_RUN: true, AGENT_VERBOSE: false, AGENT_MAX_STEPS: 20,
      AGENT_MAX_REPEATED_CALLS: 3, REPORT_DIR: dir, D365_BASE_URL: 'https://x', D365_COMPANY: 'USMF',
    } as AppConfig;
    const find = (id: string): LlmCompleteResponse => ({
      text: '', stopReason: 'tool_use',
      toolCalls: [{ id, name: 'playwright__browser_find', arguments: { text: 'Open record' } }],
    });
    const llm = {
      name: 'fake',
      async complete(req: { messages: LlmMessage[] }) {
        const last = req.messages.filter((m) => m.role === 'tool').at(-1);
        if (last) notes.push(last.content);
        n += 1;
        if (n > 4) return { text: '', stopReason: 'tool_use' as const, toolCalls: [{ id: 'f', name: 'finish_test', arguments: { outcome: 'passed' } }] };
        return find(String(n));
      },
    };
    const mcp = {
      async listTools() { return []; },
      async callTool(_s: string, tool: string) { called.push(tool); return { content: 'page', isError: false }; },
    };
    const res = await new AgentOrchestrator({ cfg, llm, mcp, mcpServers: ['playwright'] } as never).runTestCase(tc);
    assert.equal(res.outcome, 'passed');
    assert.doesNotMatch(res.errorMessage ?? '', /identical arguments/);
    assert.match(notes[3], /form already open/);
    assert.equal(called.filter((tool) => tool === 'browser_find').length, 1);
  });

  it('does not end the case when the same browser snapshot is repeated, and points at the open form', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'orch-'));
    const notes: string[] = [];
    const called: string[] = [];
    let n = 0;
    const cfg = {
      LLM_PROVIDER: 'anthropic', AGENT_DRY_RUN: true, AGENT_VERBOSE: false, AGENT_MAX_STEPS: 20,
      AGENT_MAX_REPEATED_CALLS: 3, REPORT_DIR: dir, D365_BASE_URL: 'https://x', D365_COMPANY: 'USMF',
    } as AppConfig;
    const shot = (id: string): LlmCompleteResponse => ({
      text: '', stopReason: 'tool_use',
      toolCalls: [{ id, name: 'playwright__browser_snapshot', arguments: {} }],
    });
    const llm = {
      name: 'fake',
      async complete(req: { messages: LlmMessage[] }) {
        const last = req.messages.filter((m) => m.role === 'tool').at(-1);
        if (last) notes.push(last.content);
        n += 1;
        if (n > 4) return { text: '', stopReason: 'tool_use' as const, toolCalls: [{ id: 'f', name: 'finish_test', arguments: { outcome: 'passed' } }] };
        return shot(String(n));
      },
    };
    const mcp = {
      async listTools() { return []; },
      async callTool(_s: string, tool: string) { called.push(tool); return { content: 'page', isError: false }; },
    };
    const res = await new AgentOrchestrator({ cfg, llm, mcp, mcpServers: ['playwright'] } as never).runTestCase(tc);
    assert.equal(res.outcome, 'passed');
    assert.doesNotMatch(res.errorMessage ?? '', /identical arguments/);
    assert.match(notes[3], /form already open/);
    assert.equal(called.filter((tool) => tool === 'browser_snapshot').length, 1);
  });

  it('closes a dialog whose title does not contain the words of the current step and keeps looking', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'orch-'));
    const notes: string[] = [];
    const called: Array<{ tool: string; args: Record<string, unknown> }> = [];
    const dialog = [
      '### Page',
      '- Page URL: https://x/?cmp=USMF&mi=Form',
      '- Page Title: Open record -- App',
      '### Snapshot',
      '```yaml',
      '- dialog "Other title" [ref=e1]:',
      '  - button "Close" [ref=e2]',
      '```',
    ].join('\n');
    const closed = [
      '### Page',
      '- Page URL: https://x/?cmp=USMF&mi=Form',
      '- Page Title: Open record -- App',
      '### Snapshot',
      '```yaml',
      '- main [ref=e3]',
      '```',
    ].join('\n');
    let shots = 0;
    const cfg = {
      LLM_PROVIDER: 'anthropic', AGENT_DRY_RUN: true, AGENT_VERBOSE: false, AGENT_MAX_STEPS: 20,
      REPORT_DIR: dir, D365_BASE_URL: 'https://x', D365_COMPANY: 'USMF',
    } as AppConfig;
    const turns: LlmCompleteResponse[] = [
      { text: '', stopReason: 'tool_use', toolCalls: [{ id: 's', name: 'playwright__browser_snapshot', arguments: {} }] },
      { text: '', stopReason: 'tool_use', toolCalls: [{ id: 'f', name: 'finish_test', arguments: { outcome: 'passed' } }] },
    ];
    const llm = {
      name: 'fake',
      async complete(req: { messages: LlmMessage[] }) {
        const last = req.messages.filter((m) => m.role === 'tool').at(-1);
        if (last) notes.push(last.content);
        return turns.shift()!;
      },
    };
    const mcp = {
      async listTools() { return []; },
      async callTool(_s: string, tool: string, args: Record<string, unknown> = {}) {
        called.push({ tool, args });
        if (tool === 'browser_snapshot') return { content: ++shots === 1 ? dialog : closed, isError: false };
        return { content: 'ok', isError: false };
      },
    };
    const caseWithStep: TestCase = { id: 'T1', source: 'local', title: 'A case', steps: [{ index: 1, action: 'Open record' }] };
    const res = await new AgentOrchestrator({ cfg, llm, mcp, mcpServers: ['playwright'] } as never).runTestCase(caseWithStep);
    assert.equal(res.outcome, 'passed');
    assert.deepEqual(called.find((c) => c.tool === 'browser_click')?.args, { target: 'e2', element: 'Close' });
    assert.match(notes[0], /does not contain the words of this step/);
    assert.match(notes[0], /Keep looking/);
  });
});

describe('turn budget', () => {
  it('scales with the number of steps but never goes below AGENT_MAX_STEPS', () => {
    assert.equal(turnBudget(40, 5), 40);
    assert.equal(turnBudget(40, 20), 80);
  });

  it('says the test ran out of model turns instead of "ended without a reason"', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'orch-'));
    const called: string[] = [];
    let n = 0;
    const res = await build(dir, { AGENT_MAX_REPEATED_CALLS: 0, AGENT_MAX_STEPS: 3 }, () => nav(String(n++)), called).runTestCase(tc);
    assert.equal(res.outcome, 'blocked');
    assert.equal(called.length, 4);
    assert.match(res.errorMessage ?? '', /used all 4 model turns \(AGENT_MAX_STEPS\).*step 1 was not reported/);
    assert.equal(res.failureCategory, 'budget');
  });
});

describe('F&O loading screen', () => {
  it('waits past the splash after a navigation and hands the model the loaded page', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'orch-'));
    const called: string[] = [];
    const seen: string[] = [];
    const turns: LlmCompleteResponse[] = [nav('1'), { text: '', stopReason: 'tool_use', toolCalls: [{ id: 'f', name: 'finish_test', arguments: { outcome: 'blocked' } }] }];
    const cfg = {
      LLM_PROVIDER: 'anthropic', AGENT_DRY_RUN: false, AGENT_VERBOSE: false, AGENT_MAX_STEPS: 20,
      REPORT_DIR: dir,
      D365_BASE_URL: 'https://x', D365_COMPANY: 'USMF',
    } as unknown as AppConfig;
    const llm = {
      name: 'fake',
      async complete(req: { messages: Array<{ role: string; content: string }> }) {
        const last = req.messages.at(-1);
        if (last?.role === 'tool') seen.push(last.content);
        return turns.shift()!;
      },
    };
    let snapshots = 0;
    const splash = '### Page\n- Page URL: https://x/?cmp=USMF&mi=VendTableListPage\n### Snapshot\n```yaml\n- generic: Finance and Operations\n```';
    const loaded = '### Page\n- Page URL: https://x/?cmp=USMF&mi=VendTableListPage\n- Page Title: All suppliers -- Finance and Operations\n### Snapshot\n```yaml\n- button "New"\n```';
    const mcp = {
      async listTools() { return []; },
      async callTool(_s: string, tool: string) {
        called.push(tool);
        if (tool === 'browser_navigate') return { content: splash, isError: false };
        if (tool === 'browser_snapshot') return { content: ++snapshots > 1 ? loaded : splash, isError: false };
        return { content: 'ok', isError: false };
      },
    };

    await new AgentOrchestrator({ cfg, llm, mcp, mcpServers: ['playwright'] } as never).runTestCase(tc);
    assert.deepEqual(called.slice(0, 5), ['browser_navigate', 'browser_snapshot', 'browser_snapshot', 'browser_wait_for', 'browser_snapshot']);
    assert.match(seen[0], /finished loading:[\s\S]*All suppliers/);
  });
});
