import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { AgentOrchestrator, MAX_REFUSALS_IN_A_ROW, timeBudget, tokenBudget, turnBudget } from './orchestrator.js';
import { SCREENSHOT_NOTE, forgetLast, isObservation, malformedQuery, nextDataLookups } from './run-guard.js';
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
    assert.equal(res.outcome, 'skipped');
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
    assert.match(res.errorMessage ?? '', /browser_navigate.*5 times in a row/);
  });

  it('does not trigger when calls differ, and 0 disables it', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'orch-'));
    const called: string[] = [];
    let n = 0;
    const mk = (): LlmCompleteResponse => n++ < 6
      ? { text: '', stopReason: 'tool_use', toolCalls: [{ id: String(n), name: 'playwright__browser_navigate', arguments: { url: `https://x/${n % 2}` } }] }
      : { text: '', stopReason: 'tool_use', toolCalls: [{ id: 'f', name: 'finish_test', arguments: { outcome: 'passed' } }] };
    assert.equal((await build(dir, {}, mk, called).runTestCase(tc)).outcome, 'skipped');

    n = 0; called.length = 0;
    await build(dir, { AGENT_MAX_REPEATED_CALLS: 0, AGENT_MAX_STEPS: 16 }, () => nav(String(n++)), called).runTestCase(tc);
    assert.equal(called.length, 16);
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
    assert.equal(res.outcome, 'skipped');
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
    assert.equal(res.outcome, 'skipped');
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
    assert.equal(res.outcome, 'skipped');
    assert.match(notes[1], /Do not repeat this lookup/);
    assert.doesNotMatch(notes[1], /Use a value this case already has/);
    assert.equal(notes[3], 'Refused.');
    assert.doesNotMatch(notes[4], /Do not repeat this lookup/);
  });

  it('does not cite a stored value when nothing was accepted for the lookup being held', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'orch-'));
    const notes: string[] = [];
    const turns = ['A', 'B', 'C', 'A'].map((filter, i) => query(String(i), `Name eq '${filter}'`));
    turns.push({ text: '', stopReason: 'tool_use', toolCalls: [{ id: 'f', name: 'finish_test', arguments: { outcome: 'passed' } }] });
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
    assert.equal(res.outcome, 'skipped');
    assert.match(notes[3], /Continue the current step on the form already open/);
    assert.match(notes[3], /Do not repeat this lookup/);
    assert.doesNotMatch(notes[3], /Use a value this case already has/);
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
    assert.equal(res.outcome, 'skipped');
    assert.doesNotMatch(res.errorMessage ?? '', /identical arguments/);
    assert.match(notes[1], /form already open/);
    assert.equal(notes[3], 'Refused.');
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
    assert.equal(res.outcome, 'skipped');
    assert.doesNotMatch(res.errorMessage ?? '', /identical arguments/);
    assert.match(notes[1], /form already open/);
    assert.equal(notes[3], 'Refused.');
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
    assert.equal(res.outcome, 'skipped');
    assert.doesNotMatch(res.errorMessage ?? '', /identical arguments/);
    assert.match(notes[1], /form already open/);
    assert.equal(notes[3], 'Refused.');
    assert.equal(called.filter((tool) => tool === 'browser_snapshot').length, 1);
  });

  it('records a lookup matched as a whole and still runs a query with a different signature', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'orch-'));
    const called: string[] = [];
    const notes: string[] = [];
    const row = JSON.stringify({ Result: { Value: [{ Name: 'Open record', RecId: 7 }] } });
    const matched = "SELECT Name FROM Records WHERE Name LIKE '%Open record%'";
    const step: TestCase = { id: 'T1', source: 'local', title: 'login', steps: [{ index: 1, action: 'Confirm the open record is ready' }] };
    let n = 0;
    const llm = {
      name: 'fake',
      async complete(req: { messages: LlmMessage[] }) {
        const last = req.messages.at(-1);
        if (last?.role === 'tool') notes.push(last.content);
        n += 1;
        if (n === 1) return { text: '', stopReason: 'tool_use' as const, toolCalls: [{ id: '1', name: 'd365__data_find_entities_sql', arguments: { sqlExpression: matched } }] };
        if (n === 2) return { text: '', stopReason: 'tool_use' as const, toolCalls: [{ id: '2', name: 'd365__data_find_entities_sql', arguments: { sqlExpression: matched } }] };
        if (n === 3) return { text: '', stopReason: 'tool_use' as const, toolCalls: [{ id: '3', name: 'd365__data_find_entities_sql', arguments: { sqlExpression: "SELECT Name FROM Records WHERE Name LIKE '%Other value%'" } }] };
        if (n === 4) return { text: '', stopReason: 'tool_use' as const, toolCalls: [{ id: '4', name: 'playwright__browser_find', arguments: { text: 'Open record' } }] };
        return { text: '', stopReason: 'tool_use' as const, toolCalls: [{ id: 'f', name: 'finish_test', arguments: { outcome: 'passed' } }] };
      },
    };
    const cfg = {
      LLM_PROVIDER: 'anthropic', AGENT_DRY_RUN: true, AGENT_VERBOSE: false, AGENT_MAX_STEPS: 20,
      REPORT_DIR: dir, D365_BASE_URL: 'https://x', D365_COMPANY: 'USMF',
    } as AppConfig;
    const mcp = {
      async listTools() { return []; },
      async callTool(_s: string, tool: string) { called.push(tool); return { content: row, isError: false }; },
    };
    const res = await new AgentOrchestrator({ cfg, llm, mcp, mcpServers: ['d365', 'playwright'] } as never).runTestCase(step);
    assert.equal(res.outcome, 'skipped');
    assert.match(notes[0], /Recorded Open record/);
    assert.match(notes[1], /Do not search again for this lookup/);
    assert.doesNotMatch(notes[2], /Recorded Open record/);
    assert.deepEqual(called, ['data_find_entities_sql', 'data_find_entities_sql', 'browser_find']);
  });
});

describe('finished step', () => {
  it('does not snapshot or query a step that already succeeded, then continues on the next step', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'orch-'));
    const called: string[] = [];
    const notes: string[] = [];
    const two: TestCase = { id: 'T1', source: 'local', title: 'login', steps: [{ index: 1, action: 'Do the first' }, { index: 2, action: 'Do the next' }] };
    const turns: LlmCompleteResponse[] = [
      { text: '', stopReason: 'tool_use', toolCalls: [{ id: 'r', name: 'report_step', arguments: { index: 1, status: 'passed' } }] },
      { text: '', stopReason: 'tool_use', toolCalls: [{ id: 's', name: 'playwright__browser_snapshot', arguments: {} }] },
      { text: '', stopReason: 'tool_use', toolCalls: [{ id: 'q', name: 'd365__data_find_entities_sql', arguments: { sqlExpression: 'SELECT Name FROM Records' } }] },
      { text: '', stopReason: 'tool_use', toolCalls: [{ id: 'b', name: 'begin_step', arguments: { index: 2 } }] },
      { text: '', stopReason: 'tool_use', toolCalls: [{ id: 's2', name: 'playwright__browser_snapshot', arguments: {} }] },
      { text: '', stopReason: 'tool_use', toolCalls: [{ id: 'r2', name: 'report_step', arguments: { index: 2, status: 'passed' } }] },
      { text: '', stopReason: 'tool_use', toolCalls: [{ id: 'f', name: 'finish_test', arguments: { outcome: 'passed' } }] },
    ];
    const cfg = {
      LLM_PROVIDER: 'anthropic', AGENT_DRY_RUN: true, AGENT_VERBOSE: false, AGENT_MAX_STEPS: 20,
      REPORT_DIR: dir, D365_BASE_URL: 'https://x', D365_COMPANY: 'USMF',
    } as AppConfig;
    const llm = {
      name: 'fake',
      async complete(req: { messages: LlmMessage[] }) {
        const last = req.messages.at(-1);
        if (last?.role === 'tool') notes.push(last.content);
        return turns.shift()!;
      },
    };
    const mcp = {
      async listTools() { return []; },
      async callTool(_s: string, tool: string) { called.push(tool); return { content: '### Page\n- ready', isError: false }; },
    };
    const res = await new AgentOrchestrator({ cfg, llm, mcp, mcpServers: ['d365', 'playwright'] } as never).runTestCase(two);
    assert.equal(res.outcome, 'skipped');
    assert.match(notes[1], /Start the next step/);
    assert.match(notes[2], /Do not snapshot or query the finished step/);
    assert.deepEqual(called, ['browser_snapshot']);
  });
});

describe('held lookup', () => {
  const form = '### Page\n- Page URL: https://x/?cmp=USMF&mi=Records\n- Page Title: Open records -- Finance and Operations\n';
  const query = (id: string, filter: string): LlmCompleteResponse => ({
    text: '', stopReason: 'tool_use',
    toolCalls: [{ id, name: 'd365_odata_query', arguments: { entity: 'Records', company: 'USMF', filter } }],
  });

  it('does not end the step as missing data when a held lookup finds the form already open', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'orch-'));
    const notes: string[] = [];
    const turns: LlmCompleteResponse[] = [
      { text: '', stopReason: 'tool_use', toolCalls: [{ id: 's', name: 'playwright__browser_snapshot', arguments: {} }] },
      query('1', "Name eq 'A'"),
      query('2', "Name eq 'B'"),
      query('3', "Name eq 'C'"),
      query('4', "Name eq 'A'"),
      { text: '', stopReason: 'tool_use', toolCalls: [{ id: 'r', name: 'report_step', arguments: { index: 1, status: 'blocked', cause: 'missing_data', observed: 'The lookup was refused' } }] },
      { text: '', stopReason: 'tool_use', toolCalls: [{ id: 'r2', name: 'report_step', arguments: { index: 1, status: 'passed', observed: 'Did the step on the open form' } }] },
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
    const mcp = { async listTools() { return []; }, async callTool() { return { content: form, isError: false }; } };
    const res = await new AgentOrchestrator({ cfg, llm, mcp, mcpServers: ['playwright'] } as never).runTestCase(tc);
    assert.equal(res.outcome, 'skipped');
    assert.match(notes[4], /not missing data/);
    assert.match(notes[4], /step stays in progress/);
    assert.match(notes[5], /Nothing was recorded/);
    assert.deepEqual(res.steps.map((s) => [s.index, s.status]), [[1, 'passed']]);
  });

  it('still records missing data when the form is not open', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'orch-'));
    const turns: LlmCompleteResponse[] = [
      { text: '', stopReason: 'tool_use', toolCalls: [{ id: 'r', name: 'report_step', arguments: { index: 1, status: 'blocked', cause: 'missing_data', observed: 'The value is not in the case' } }] },
      { text: '', stopReason: 'tool_use', toolCalls: [{ id: 'f', name: 'finish_test', arguments: { outcome: 'blocked' } }] },
    ];
    const cfg = {
      LLM_PROVIDER: 'anthropic', AGENT_DRY_RUN: true, AGENT_VERBOSE: false, AGENT_MAX_STEPS: 20,
      REPORT_DIR: dir, D365_BASE_URL: 'https://x', D365_COMPANY: 'USMF',
    } as AppConfig;
    const llm = { name: 'fake', async complete() { return turns.shift()!; } };
    const mcp = { async listTools() { return []; }, async callTool() { return { content: form, isError: false }; } };
    const res = await new AgentOrchestrator({ cfg, llm, mcp, mcpServers: ['playwright'] } as never).runTestCase(tc);
    assert.equal(res.outcome, 'blocked');
    assert.deepEqual(res.steps.map((s) => [s.index, s.status, s.cause]), [[1, 'blocked', 'missing_data']]);
  });
});

describe('recorded lookup on an open form', () => {
  it('does not add another snapshot, find, or query payload', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'orch-'));
    const called: string[] = [];
    const notes: string[] = [];
    const form = '### Page\n- Page URL: https://x/?cmp=USMF&mi=Records\n- Page Title: Open records -- Finance and Operations\n';
    const row = JSON.stringify({ Result: { Value: [{ Name: 'Open record', RecId: 7 }] } });
    const matched = "SELECT Name FROM Records WHERE Name LIKE '%Open record%'";
    const step: TestCase = { id: 'T1', source: 'local', title: 'login', steps: [{ index: 1, action: 'Confirm the open record is ready' }] };
    const turns: LlmCompleteResponse[] = [
      { text: '', stopReason: 'tool_use', toolCalls: [{ id: 's', name: 'playwright__browser_snapshot', arguments: {} }] },
      { text: '', stopReason: 'tool_use', toolCalls: [{ id: 'q', name: 'd365__data_find_entities_sql', arguments: { sqlExpression: matched } }] },
      { text: '', stopReason: 'tool_use', toolCalls: [{ id: 's2', name: 'playwright__browser_snapshot', arguments: { target: 'grid' } }] },
      { text: '', stopReason: 'tool_use', toolCalls: [{ id: 'find', name: 'playwright__browser_find', arguments: { text: 'Open record' } }] },
      { text: '', stopReason: 'tool_use', toolCalls: [{ id: 'q2', name: 'd365__data_find_entities_sql', arguments: { sqlExpression: "SELECT Name FROM Records WHERE Name LIKE '%Other%'" } }] },
      { text: '', stopReason: 'tool_use', toolCalls: [{ id: 'r', name: 'report_step', arguments: { index: 1, status: 'passed' } }] },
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
    const mcp = {
      async listTools() { return []; },
      async callTool(_s: string, tool: string) {
        called.push(tool);
        return { content: tool.includes('sql') || tool.includes('find_entities') ? row : form, isError: false };
      },
    };
    const res = await new AgentOrchestrator({ cfg, llm, mcp, mcpServers: ['d365', 'playwright'] } as never).runTestCase(step);
    assert.equal(res.outcome, 'skipped');
    assert.deepEqual(called, ['browser_snapshot', 'data_find_entities_sql']);
    assert.match(notes[2], /form is open/);
    assert.match(notes[3], /Continue the step on that form/);
    assert.match(notes[4], /already recorded/);
    assert.ok(notes.slice(2, 5).every((note) => note.length < 200));
  });
});

describe('observations after the form is open', () => {
  it('allows a few snapshots, then the next call must act or report', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'orch-'));
    const called: string[] = [];
    const notes: string[] = [];
    const form = '### Page\n- Page URL: https://x/?cmp=USMF&mi=Records\n- Page Title: Open records -- Finance and Operations\n';
    const shot = (id: string): LlmCompleteResponse => ({
      text: '', stopReason: 'tool_use', toolCalls: [{ id, name: 'playwright__browser_snapshot', arguments: { n: id } }],
    });
    const turns: LlmCompleteResponse[] = [
      shot('open'), shot('1'), shot('2'), shot('3'), shot('4'),
      { text: '', stopReason: 'tool_use', toolCalls: [{ id: 'c', name: 'playwright__browser_click', arguments: { element: 'Save', ref: 'e1' } }] },
      shot('after'),
      { text: '', stopReason: 'tool_use', toolCalls: [{ id: 'r', name: 'report_step', arguments: { index: 1, status: 'passed' } }] },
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
    const mcp = { async listTools() { return []; }, async callTool(_s: string, tool: string) { called.push(tool); return { content: form, isError: false }; } };
    const res = await new AgentOrchestrator({ cfg, llm, mcp, mcpServers: ['playwright'] } as never).runTestCase(tc);
    assert.equal(res.outcome, 'skipped');
    assert.deepEqual(called.filter((tool) => tool === 'browser_snapshot'), ['browser_snapshot', 'browser_snapshot', 'browser_snapshot', 'browser_snapshot', 'browser_snapshot']);
    assert.match(notes.find((note) => /next call must be an action/.test(note)) ?? '', /report_step/);
  });

  it('tells a model that tries another reading tool after the hold why, instead of a bare refusal', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'orch-'));
    const notes: string[] = [];
    const form = '### Page\n- Page URL: https://x/?cmp=USMF&mi=Records\n- Page Title: Open records -- Finance and Operations\n';
    const call = (id: string, name: string): LlmCompleteResponse => ({ text: '', stopReason: 'tool_use', toolCalls: [{ id, name, arguments: { n: id } }] });
    const turns: LlmCompleteResponse[] = [
      call('open', 'playwright__browser_snapshot'), call('1', 'playwright__browser_snapshot'), call('2', 'playwright__browser_snapshot'), call('3', 'playwright__browser_snapshot'),
      call('4', 'playwright__browser_snapshot'), call('5', 'playwright__browser_find'), call('6', 'playwright__browser_take_screenshot'),
      { text: '', stopReason: 'tool_use', toolCalls: [{ id: 'f', name: 'finish_test', arguments: { outcome: 'blocked' } }] },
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
    const mcp = { async listTools() { return []; }, async callTool() { return { content: form, isError: false }; } };
    await new AgentOrchestrator({ cfg, llm, mcp, mcpServers: ['playwright'] } as never).runTestCase(tc);
    const held = notes.filter((note) => /held until you act/.test(note));
    assert.equal(held.length, 3, 'the snapshot, the find and the screenshot after the hold each say why');
    assert.ok(!notes.includes('Refused.'));
  });

  it('does not count a refused call toward the step budget', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'orch-'));
    let n = 0;
    const cfg = {
      LLM_PROVIDER: 'anthropic', AGENT_DRY_RUN: true, AGENT_VERBOSE: false, AGENT_MAX_STEPS: 4,
      REPORT_DIR: dir, D365_BASE_URL: 'https://x', D365_COMPANY: 'USMF',
    } as AppConfig;
    const llm = {
      name: 'fake',
      async complete() {
        n += 1;
        if (n === 1) return { text: '', stopReason: 'tool_use' as const, toolCalls: [{ id: 'q', name: 'd365_odata_query', arguments: { entity: 'Records', company: 'USMF', filter: "Name eq 'A'" } }] };
        if (n < 9) return { text: '', stopReason: 'tool_use' as const, toolCalls: [{ id: `q${n}`, name: 'd365_odata_query', arguments: { entity: 'Records', company: 'USMF', filter: "Name eq 'A'" } }] };
        return { text: '', stopReason: 'tool_use' as const, toolCalls: [{ id: 'f', name: 'finish_test', arguments: { outcome: 'passed' } }] };
      },
    };
    const mcp = { async listTools() { return []; }, async callTool() { return { content: 'page', isError: false }; } };
    const res = await new AgentOrchestrator({ cfg, llm, mcp, mcpServers: ['playwright'] } as never).runTestCase(tc);
    assert.equal(res.outcome, 'skipped');
    assert.equal(n, 9);
  });
});

describe('turn budget', () => {
  it('scales with the number of steps but never goes below AGENT_MAX_STEPS', () => {
    assert.equal(turnBudget(40, 2), 40);
    assert.equal(turnBudget(40, 20), 280);
    assert.equal(tokenBudget(undefined, 1), 200_000);
    assert.equal(tokenBudget(undefined, 9), 1_080_000);
    assert.equal(tokenBudget(1000, 9), 1000);
    assert.equal(timeBudget(undefined, 2), 240_000);
    assert.equal(timeBudget(undefined, 9), 810_000);
    assert.equal(timeBudget(240_000, 9), 240_000);
    assert.equal(timeBudget(0, 9), 0);
  });

  it('says the test ran out of model turns instead of "ended without a reason"', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'orch-'));
    const called: string[] = [];
    let n = 0;
    const res = await build(dir, { AGENT_MAX_REPEATED_CALLS: 0, AGENT_MAX_STEPS: 3 }, () => nav(String(n++)), called).runTestCase(tc);
    assert.equal(res.outcome, 'blocked');
    assert.equal(called.length, 14);
    assert.match(res.errorMessage ?? '', /used all 14 model turns \(AGENT_MAX_STEPS\).*step 1 was not reported/);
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

describe('unrelated dialog', () => {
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
      LLM_PROVIDER: 'anthropic', AGENT_DRY_RUN: false, AGENT_RECORD_TESTS: false, AGENT_VERBOSE: false, AGENT_MAX_STEPS: 20,
      REPORT_DIR: dir, D365_BASE_URL: 'https://x', D365_COMPANY: 'USMF',
    } as AppConfig;
    const turns: LlmCompleteResponse[] = [
      { text: '', stopReason: 'tool_use', toolCalls: [{ id: 's', name: 'playwright__browser_snapshot', arguments: {} }] },
      { text: '', stopReason: 'tool_use', toolCalls: [
        { id: 'r', name: 'report_step', arguments: { index: 1, status: 'passed', observed: 'Open record' } },
        { id: 'f', name: 'finish_test', arguments: { outcome: 'passed' } },
      ] },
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

describe('what a browser call tells the model', () => {
  const snapshot = (...lines: string[]) => ['### Page', '- Page URL: https://x/?cmp=USMF&mi=Form', '- Page Title: Open record -- App', '### Snapshot', '```yaml', ...lines, '```'].join('\n');
  /** Runs the calls one per turn against a fake browser; returns what the model was sent, what the browser was asked, and the result. */
  async function run(calls: Array<[string, Record<string, unknown>]>, answer: (tool: string, args: Record<string, unknown>) => { content: string; isError: boolean } | undefined, over: Partial<AppConfig> = {}, action = 'Check the balance', odata?: unknown) {
    const dir = await mkdtemp(join(tmpdir(), 'orch-'));
    const asked: Array<{ tool: string; args: Record<string, unknown> }> = [];
    const turns: LlmCompleteResponse[] = [
      ...calls.map(([name, args], i) => ({ text: '', stopReason: 'tool_use' as const, toolCalls: [{ id: `c${i}`, name, arguments: args }] })),
      { text: '', stopReason: 'tool_use', toolCalls: [{ id: 'f', name: 'finish_test', arguments: { outcome: 'passed' } }] },
    ];
    let seen: string[] = [];
    const cfg = { LLM_PROVIDER: 'anthropic', AGENT_DRY_RUN: false, AGENT_VERBOSE: false, AGENT_MAX_STEPS: 20, REPORT_DIR: dir, D365_BASE_URL: 'https://x', D365_COMPANY: 'USMF', AGENT_RECORD_TESTS: false, AGENT_FNO_AUTO_WAIT: false, PW_TRACE: 'off', ...over } as AppConfig;
    const llm = { name: 'fake', async complete(req: { messages: LlmMessage[] }) { seen = req.messages.filter((m) => m.role === 'tool').map((m) => m.content); return turns.shift()!; } };
    const mcp = {
      async listTools() { return []; },
      async callTool(_s: string, tool: string, args: Record<string, unknown> = {}) { asked.push({ tool, args }); return answer(tool, args) ?? { content: 'ok', isError: false }; },
    };
    const step: TestCase = { id: 'T1', source: 'local', title: 'A case', steps: [{ index: 1, action }] };
    const res = await new AgentOrchestrator({ cfg, llm, mcp, mcpServers: ['playwright'], odata } as never).runTestCase(step);
    return { seen, asked, res };
  }
  const main = snapshot('- main [ref=e1]:', '  - button "Show" [ref=e2]');
  const dialog = snapshot('- dialog "Other title" [ref=e3]:', '  - button "Close" [ref=e4]');
  const closing = (asked: Array<{ tool: string; args: Record<string, unknown> }>) => asked.filter((c) => c.args.target === 'e4' || c.args.key === 'Escape');

  it('leaves open a dialog that came up after the agent pressed something, also on later reads', async () => {
    let open = false;
    const { asked, seen } = await run([['playwright__browser_snapshot', {}], ['playwright__browser_click', { target: 'e2', element: 'Show' }], ['playwright__browser_find', { text: 'balance' }]], (tool) => {
      if (tool === 'browser_click') open = true;
      return { content: open ? dialog : main, isError: false };
    });
    assert.deepEqual(closing(asked), []);
    assert.doesNotMatch(seen.join('\n'), /words of this step/);
  });

  it('leaves open a dialog whose title the result does not show', async () => {
    const { asked } = await run([['playwright__browser_snapshot', {}]], () => ({ content: snapshot('- dialog [ref=e3]:', '  - text: Balance'), isError: false }));
    assert.deepEqual(closing(asked), []);
  });

  it('closes a dialog that comes with a newly opened page, and says so when it stays open', async () => {
    const { asked, seen } = await run([['playwright__browser_click', { target: 'e2', element: 'Show' }], ['playwright__browser_navigate', { url: 'https://x/?cmp=USMF&mi=Form' }]], (tool) => ({ content: tool === 'browser_click' ? main : dialog, isError: false }));
    assert.equal(closing(asked).length, 1);
    assert.match(seen.join('\n'), /is still open/);
  });

  it('gives the browser error for a target it cannot read, as a failed call and not as a policy refusal', async () => {
    const { asked, seen, res } = await run([['playwright__browser_click', { target: 'role=button[exact=true]', element: 'Show' }]], (tool, args) => (tool === 'browser_snapshot' && args.target ? { content: 'Error: Unknown attribute "exact"', isError: true } : { content: main, isError: false }));
    assert.equal(asked.some((c) => c.tool === 'browser_click'), false);
    assert.match(seen[0], /Nothing was done[\s\S]*Unknown attribute/);
    assert.doesNotMatch(seen[0], /destructive actions are off|Blocked by policy/);
    assert.deepEqual(res.policyBlocks ?? [], []);
  });

  it('does not compare the value of a hidden control', async () => {
    const target = 'input[aria-label="Amount"] >> nth=1';
    const verify = (shown: string) => run([['playwright__browser_verify_value', { type: 'textbox', element: 'Amount', target, value: '1' }]], (tool, args) => (tool === 'browser_snapshot' && args.target ? { content: shown, isError: false } : { content: main, isError: false }));
    const hidden = await verify(snapshot(''));
    assert.equal(hidden.asked.some((c) => c.tool === 'browser_verify_value'), false);
    assert.match(hidden.seen[0], /not visible/);
    const visible = await verify(snapshot('- textbox "Amount" [ref=e7]: "1"'));
    assert.equal(visible.asked.some((c) => c.tool === 'browser_verify_value'), true);
  });

  it('passes on what F&O said in the dialog it opened instead of the page', async () => {
    let page = main;
    const { seen } = await run([['d365_open_menu_item', { menuItem: 'SomeForm' }]], (tool) => {
      if (tool === 'browser_navigate') page = snapshot('- dialog "Errors" [ref=e3]:', '  - text: The form does not exist.', '  - button "Close" [ref=e4]').replace('Open record -- App', '-- Finance and Operations');
      if (tool === 'browser_click') page = snapshot('- main [ref=e1]').replace('Open record -- App', '-- Finance and Operations');
      return { content: page, isError: false };
    });
    assert.match(seen[0], /F&O said: "Errors The form does not exist\."/);
  });

  it('says once that waiting does not approve a document, on a page that can reassign it', async () => {
    const page = (button: string) => () => ({ content: snapshot(`- button "${button}`), isError: false });
    const reads: Array<[string, Record<string, unknown>]> = [['playwright__browser_snapshot', {}], ['playwright__browser_wait_for', { time: 1 }]];
    const notes = async (button: string, over: Partial<AppConfig>) => (await run(reads, page(button), over)).seen.join('\n').split('can reassign work').length - 1;
    assert.equal(await notes('Reassign" [ref=e5]', { AGENT_REASSIGN_APPROVALS: true }), 1);
    assert.equal(await notes('Reassign" [disabled] [ref=e5]', { AGENT_REASSIGN_APPROVALS: true }), 0);
    assert.equal(await notes('Assign" [ref=e5]', { AGENT_REASSIGN_APPROVALS: true }), 0);
    assert.equal(await notes('Reassign" [ref=e5]', {}), 0);
  });

  it('names the signed-in user with that note, looked up once, and goes on without when it is unknown', async () => {
    let looks = 0;
    const reads: Array<[string, Record<string, unknown>]> = [['playwright__browser_snapshot', {}]];
    const seen = async (signedInUser: () => Promise<string | undefined>, AGENT_ODATA = true) => (await run(reads, () => ({ content: snapshot('- button "Reassign" [ref=e5]'), isError: false }), { AGENT_REASSIGN_APPROVALS: true, AGENT_ODATA }, undefined, { signedInUser })).seen.join('\n');
    assert.match(await seen(async () => { looks++; return 'Jo.1'; }), /can reassign work[\s\S]*user ID Jo\.1;/);
    assert.equal(looks, 1);
    for (const text of [await seen(async () => undefined), await seen(async () => { throw new Error('down'); }), await seen(async () => 'Jo.1', false)]) {
      assert.match(text, /can reassign work/);
      assert.doesNotMatch(text, /has the user ID/);
    }
  });

  it('warns before a repeated call ends the case, and names the step left without a verdict', async () => {
    const wait: [string, Record<string, unknown>] = ['playwright__browser_wait_for', { time: 30 }];
    const { asked, seen, res } = await run([['playwright__browser_click', { target: 'e2' }], ...Array(5).fill(wait)], () => ({ content: main, isError: false }), { AGENT_MAX_REPEATED_CALLS: 3 });
    assert.equal(asked.filter((c) => c.tool === 'browser_wait_for' && c.args.time === 30).length, 3, JSON.stringify(asked));
    assert.match(seen.at(-1) ?? '', /once more ends the test/);
    assert.equal(res.outcome, 'blocked');
    assert.match(res.errorMessage ?? '', /5 times in a row[\s\S]*Step 1 was in progress and has no verdict/);
    const recovered = await run([...Array(4).fill(wait), ['report_step', { index: 1, status: 'blocked', observed: 'Waiting', errorMessage: 'Pending', cause: 'other' }]], () => ({ content: main, isError: false }), { AGENT_MAX_REPEATED_CALLS: 3 });
    assert.doesNotMatch(recovered.res.errorMessage ?? '', /in a row/);
    assert.equal(recovered.res.steps[0]?.status, 'blocked');
  });

  it('waits for the navigation search to list the page, past the list of an earlier search', async () => {
    const search = (option = '') => snapshot('- search [ref=e1]:', '  - textbox "Search for a page" [ref=e2]', ...(option ? ['- listbox "Search for a page" [ref=e3]:', `  - option "${option}" [ref=e4]`] : []));
    const step = 'Navigate to: Sales > Orders > Orders prepared by me.';
    const open = async (lists: string[]) => {
      let typed = false;
      let looks = 0;
      return run([['d365_open_menu_item', { page: 'Orders prepared by me' }]], (tool, args) => {
        if (tool === 'browser_type') typed = true;
        if (tool === 'browser_click') return { content: args.target === 'e4' ? 'clicked' : 'wrong', isError: false };
        return { content: tool === 'browser_snapshot' && typed ? search(lists[Math.min(looks++, lists.length - 1)]) : search(), isError: false };
      }, {}, step);
    };
    const late = await open(['Vendors Purchase > Vendors', '', 'Orders prepared by me Sales > Orders']);
    assert.match(late.seen[0], /^Opened "Orders prepared by me/);
    const never = await open(['Vendors Purchase > Vendors']);
    assert.match(never.seen[0], /No exact caption match/);
  });

  it('asks once about a passed step that was done on another page than the one it names', async () => {
    const titled = (title: string) => () => ({ content: main.replace('Open record -- App', `${title} -- App`), isError: false });
    const report: [string, Record<string, unknown>] = ['report_step', { index: 1, status: 'passed' }];
    const step = 'Navigate to: Sales > Orders > Orders prepared by me. Check the list.';
    const other = await run([['playwright__browser_snapshot', {}], report, report], titled('Orders'), {}, step);
    assert.match(other.seen[1], /names the page \\"Orders prepared by me\\"[\s\S]*titled \\"Orders\\"/);
    assert.equal(other.res.steps[0].status, 'passed');
    const right = await run([['playwright__browser_snapshot', {}], report], titled('Orders prepared by me'), {}, step);
    assert.doesNotMatch(right.seen[1], /names the page/);
  });

  it('reassigns work to another user only when the run or the step asks for it', async () => {
    const sent = async (call: [string, Record<string, unknown>], over: Partial<AppConfig> = {}, action?: string, caption = 'Reassign') => {
      const button = `- button "${caption}" [active] [ref=e5]`;
      const { asked, seen } = await run([call], () => ({ content: snapshot(button), isError: false }), over, action);
      if (!asked.some((c) => c.tool === call[0].slice(12))) assert.match(seen[0], /AGENT_REASSIGN_APPROVALS/);
      return asked.some((c) => c.tool === call[0].slice(12));
    };
    const click: [string, Record<string, unknown>] = ['playwright__browser_click', { target: 'e5' }];
    assert.equal(await sent(click), false, 'a ref the agent has not been shown');
    assert.equal(await sent(['playwright__browser_click', { target: 'getByRole("button").nth(0)' }]), false, 'a locator without the caption');
    assert.equal(await sent(['playwright__browser_press_key', { key: 'Enter' }]), false, 'the focused button');
    assert.equal(await sent(click, {}, undefined, 'Neu zuweisen'), false, 'another language');
    assert.equal(await sent(click, { AGENT_ALLOW_DESTRUCTIVE: true }), false);
    assert.equal(await sent(click, {}, 'Approve the request. Do not reassign it.'), false);
    assert.equal(await sent(click, { AGENT_REASSIGN_APPROVALS: true }), true);
    assert.equal(await sent(click, {}, 'Reassign the work item to a colleague'), true);
    assert.equal(await sent(click, {}, undefined, 'Assigned to'), true);
    const taking = { AGENT_REASSIGN_APPROVALS: true };
    for (const call of [
      ['playwright__browser_click', { target: 'e5', element: 'Reassign' }],
      ['playwright__browser_click', { target: 'getByRole("button").nth(0)', element: 'Reassign' }],
    ] as Array<[string, Record<string, unknown>]>) {
      const { asked, seen } = await run([call], () => ({ content: snapshot('- button "Delete" [ref=e5]'), isError: false }), taking);
      assert.equal(asked.some((c) => c.tool === 'browser_click'), false, 'what the AI calls a control does not allow deleting');
      assert.match(seen[0], /AGENT_ALLOW_DESTRUCTIVE/);
    }
    const both = await run([['playwright__browser_click', { target: 'e4' }]], () => ({ content: snapshot('- toolbar [ref=e4]:', '  - button "Reassign" [ref=e5]', '  - button "Delete" [ref=e6]'), isError: false }), taking);
    assert.equal(both.asked.some((c) => c.tool === 'browser_click'), false, 'a wrapper that holds both buttons');
  });

  it('finds a control again when its ref came with an opened page', async () => {
    let opened = false;
    let gone = false;
    const clicked: unknown[] = [];
    const { seen } = await run([['d365_open_menu_item', { menuItem: 'SomeForm' }], ['playwright__browser_click', { target: 'e2', element: 'Show' }]], (tool, args) => {
      if (tool === 'browser_navigate') { opened = true; return { content: 'ok', isError: false }; }
      if (tool === 'browser_click') {
        clicked.push(args.target);
        if (args.target !== 'e9') { gone = true; return { content: 'Error: Ref e2 not found in the current page snapshot.', isError: true }; }
      }
      return { content: !opened ? snapshot('- main [ref=e1]') : gone ? main.replace('e2', 'e9') : main, isError: false };
    });
    assert.deepEqual(clicked, ['e2', 'e9'], seen.join('\n'));
  });
});

describe('screenshots', () => {
  it('count as an observation, like a snapshot or a find', () => {
    assert.equal(isObservation('playwright__browser_take_screenshot'), true);
    assert.equal(isObservation('playwright__browser_snapshot'), true);
    assert.equal(isObservation('playwright__browser_click'), false);
  });

  it('tell the model it cannot see the image', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'orch-'));
    const sent: LlmMessage[][] = [];
    const turns: LlmCompleteResponse[] = [
      { text: '', stopReason: 'tool_use', toolCalls: [{ id: 's', name: 'playwright__browser_take_screenshot', arguments: {} }] },
      { text: '', stopReason: 'tool_use', toolCalls: [{ id: 'f', name: 'finish_test', arguments: { outcome: 'passed' } }] },
    ];
    const cfg = { LLM_PROVIDER: 'anthropic', AGENT_DRY_RUN: true, AGENT_VERBOSE: false, AGENT_MAX_STEPS: 20, REPORT_DIR: dir, D365_BASE_URL: 'https://x', D365_COMPANY: 'USMF' } as AppConfig;
    const llm = { name: 'fake', async complete(req: { messages: LlmMessage[] }) { sent.push(structuredClone(req.messages)); return turns.shift()!; } };
    const mcp = { async listTools() { return []; }, async callTool() { return { content: 'saved', isError: false }; } };
    await new AgentOrchestrator({ cfg, llm, mcp, mcpServers: ['playwright'] } as never).runTestCase(tc);
    assert.ok(JSON.stringify(sent.at(-1)).includes(SCREENSHOT_NOTE.slice(0, 60)));
  });
});

describe('reading the page again', () => {
  const call = (id: string, name: string, args: Record<string, unknown> = {}): LlmCompleteResponse => ({ text: '', stopReason: 'tool_use', toolCalls: [{ id, name: `playwright__${name}`, arguments: args }] });
  const finish: LlmCompleteResponse = { text: '', stopReason: 'tool_use', toolCalls: [{ id: 'f', name: 'finish_test', arguments: { outcome: 'passed' } }] };
  const run = async (turns: LlmCompleteResponse[], failFirst = false) => {
    const dir = await mkdtemp(join(tmpdir(), 'orch-'));
    const called: string[] = [];
    const cfg = { LLM_PROVIDER: 'anthropic', AGENT_DRY_RUN: false, AGENT_VERBOSE: false, AGENT_MAX_STEPS: 20, REPORT_DIR: dir, D365_BASE_URL: 'https://x', D365_COMPANY: 'USMF', AGENT_RECORD_TESTS: false, PW_TRACE: 'off' } as AppConfig;
    const llm = { name: 'fake', async complete() { return turns.shift() ?? finish; } };
    let n = 0;
    const mcp = {
      async listTools() { return []; },
      async callTool(_s: string, tool: string) { called.push(tool); n += 1; return { content: 'page', isError: failFirst && n === 1 }; },
    };
    await new AgentOrchestrator({ cfg, llm, mcp, mcpServers: ['playwright'] } as never).runTestCase(tc);
    return called.filter((t) => t !== 'browser_start_tracing' && t !== 'browser_stop_tracing');
  };

  it('runs the same snapshot again after a click changed the page', async () => {
    const called = await run([call('1', 'browser_snapshot'), call('2', 'browser_snapshot'), call('3', 'browser_press_key', { key: 'Alt+N' }), call('4', 'browser_snapshot'), finish]);
    assert.deepEqual(called.filter((t) => t === 'browser_snapshot').length, 2);
    assert.ok(called.includes('browser_press_key'));
  });

  it('holds only an exact retry of a query F&O rejected as malformed', () => {
    const args = { entity: 'PurchaseOrderHeadersV2', company: 'USMF', select: 'PurchaseOrderNumber,CreatedDateTime' };
    const bad = { content: '{"error":"F&O answered 400: Could not find a property named \'CreatedDateTime\'"}', errored: true };
    assert.equal(malformedQuery(bad), true);
    assert.equal(malformedQuery({ content: '{"error":"Reading F&O data over OData is off."}', errored: true }), false);
    let state = nextDataLookups({ step: 1, seen: [] }, 'd365_odata_query', args, 1).state;
    state = forgetLast(state, 'd365_odata_query', args);
    assert.equal(nextDataLookups(state, 'd365_odata_query', args, 1).hold, 'same');
    assert.equal(nextDataLookups(state, 'd365_odata_query', { ...args, select: 'PurchaseOrderNumber' }, 1).hold, false);
  });
});

describe('refused calls in a row', () => {
  it('end the case instead of running until the timeout', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'orch-'));
    const called: string[] = [];
    let n = 0;
    const snap = (): LlmCompleteResponse => ({ text: '', stopReason: 'tool_use', toolCalls: [{ id: String(n++), name: 'playwright__browser_snapshot', arguments: {} }] });
    const res = await build(dir, { AGENT_MAX_STEPS: 100 }, snap, called).runTestCase(tc);
    assert.equal(res.outcome, 'blocked');
    assert.equal(called.filter((t) => t === 'browser_snapshot').length, 1);
    assert.equal(n, MAX_REFUSALS_IN_A_ROW + 1);
    assert.match(res.errorMessage ?? '', /in a row were refused/);
  });
});

describe('finding a US caption in a UK environment', () => {
  it('looks for the UK caption in the same call when the US one is not on the page', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'orch-'));
    const finds: string[] = [];
    const sent: string[] = [];
    const turns: LlmCompleteResponse[] = [
      { text: '', stopReason: 'tool_use', toolCalls: [{ id: '1', name: 'playwright__browser_find', arguments: { text: 'Vendor account' } }] },
      { text: '', stopReason: 'tool_use', toolCalls: [{ id: 'f', name: 'finish_test', arguments: { outcome: 'passed' } }] },
    ];
    const cfg = { LLM_PROVIDER: 'anthropic', AGENT_DRY_RUN: false, AGENT_VERBOSE: false, AGENT_MAX_STEPS: 20, REPORT_DIR: dir, D365_BASE_URL: 'https://x', D365_COMPANY: 'USMF', AGENT_RECORD_TESTS: false, PW_TRACE: 'off' } as AppConfig;
    const llm = { name: 'fake', async complete(req: { messages: LlmMessage[] }) { sent.push(...req.messages.filter((m) => m.role === 'tool').map((m) => m.content)); return turns.shift()!; } };
    const mcp = {
      async listTools() { return []; },
      async callTool(_s: string, tool: string, args: Record<string, unknown>) {
        if (tool !== 'browser_find') return { content: '', isError: false };
        finds.push(String(args.text));
        return { content: args.text === 'Supplier account' ? '### Result\nFound 1 match: - combobox "Supplier account" [ref=e7]' : '### Result\nNo matches found for "Vendor account".', isError: false };
      },
    };
    await new AgentOrchestrator({ cfg, llm, mcp, mcpServers: ['playwright'] } as never).runTestCase(tc);
    assert.deepEqual(finds, ['Vendor account', 'Supplier account']);
    assert.match(sent.join('\n'), /This environment says "Supplier account"[\s\S]*ref=e7/);
  });
});

describe('a ref F&O re-rendered', () => {
  it('does the action on the same control under its fresh ref', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'orch-'));
    const typed: string[] = [];
    const sent: string[] = [];
    const turns: LlmCompleteResponse[] = [
      { text: '', stopReason: 'tool_use', toolCalls: [{ id: '1', name: 'playwright__browser_snapshot', arguments: {} }] },
      { text: '', stopReason: 'tool_use', toolCalls: [{ id: '2', name: 'playwright__browser_type', arguments: { target: 'f4e6666', text: '1001' } }] },
      { text: '', stopReason: 'tool_use', toolCalls: [{ id: 'f', name: 'finish_test', arguments: { outcome: 'passed' } }] },
    ];
    const cfg = { LLM_PROVIDER: 'anthropic', AGENT_DRY_RUN: false, AGENT_VERBOSE: false, AGENT_MAX_STEPS: 20, REPORT_DIR: dir, D365_BASE_URL: 'https://x', D365_COMPANY: 'USMF', AGENT_RECORD_TESTS: false, AGENT_FNO_AUTO_WAIT: false, PW_TRACE: 'off' } as AppConfig;
    const llm = { name: 'fake', async complete(req: { messages: LlmMessage[] }) { sent.push(...req.messages.filter((m) => m.role === 'tool').map((m) => m.content)); return turns.shift()!; } };
    let snapshots = 0;
    const mcp = {
      async listTools() { return []; },
      async callTool(_s: string, tool: string, args: Record<string, unknown>) {
        if (tool === 'browser_snapshot') {
          snapshots += 1;
          const ref = snapshots === 1 ? 'f4e6666' : 'f6e6666';
          return { content: `- dialog [ref=d1]:\n  - combobox "Supplier account" [active] [ref=${ref}]`, isError: false };
        }
        if (tool === 'browser_type') {
          typed.push(String(args.target));
          return args.target === 'f6e6666' ? { content: 'typed', isError: false } : { content: '### Error\nError: Ref f4e6666 not found in the current page snapshot. Try capturing new snapshot.', isError: true };
        }
        return { content: '', isError: false };
      },
    };
    await new AgentOrchestrator({ cfg, llm, mcp, mcpServers: ['playwright'] } as never).runTestCase(tc);
    assert.deepEqual(typed, ['f4e6666', 'f6e6666']);
    assert.match(sent.join('\n'), /did this on f6e6666, the same combobox "Supplier account"/);
  });
});

describe('model-assigned budget', () => {
  it('asks the model to size the case before the first step and logs the result', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'orch-'));
    const seen: string[] = [];
    const turns: LlmCompleteResponse[] = [
      { text: '', stopReason: 'tool_use', toolCalls: [{ id: 'b', name: 'set_budget', arguments: { turns: 30, seconds: 100, tokens: 90_000, reason: 'one page' } }] },
      { text: '', stopReason: 'tool_use', toolCalls: [{ id: 'r', name: 'report_step', arguments: { index: 1, status: 'passed' } }] },
      { text: '', stopReason: 'tool_use', toolCalls: [{ id: 'f', name: 'finish_test', arguments: { outcome: 'passed' } }] },
    ];
    const cfg = { LLM_PROVIDER: 'anthropic', AGENT_DRY_RUN: false, AGENT_AUTO_BUDGET: true, AGENT_VERBOSE: false, AGENT_MAX_STEPS: 5, REPORT_DIR: dir, D365_BASE_URL: 'https://x', D365_COMPANY: 'USMF', AGENT_RECORD_TESTS: false, PW_TRACE: 'off', AGENT_PREFLIGHT: 'off' } as AppConfig;
    const llm = { name: 'fake', async complete(req: { tools?: Array<{ name: string }> }) { seen.push((req.tools ?? []).map((t) => t.name).join(',')); return turns.shift()!; } };
    const mcp = { async listTools() { return []; }, async callTool() { return { content: '', isError: false }; } };
    const res = await new AgentOrchestrator({ cfg, llm, mcp, mcpServers: ['playwright'] } as never).runTestCase(tc);
    assert.equal(res.outcome, 'passed');
    assert.equal(seen[0], 'set_budget');
  });
});
