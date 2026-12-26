import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import type { AppConfig } from '../config/index.js';
import { AgentOrchestrator } from '../agent/orchestrator.js';
import type { LlmCompleteResponse } from '../llm/types.js';
import { buildDefaultManager } from './registry.js';
import { discardTrace, finishTrace, isTraceFile, snapshotFiles, traceLaunchArgs, traceOutputDir } from './playwright-trace.js';

const exists = (p: string) => stat(p).then(() => true, () => false);

async function outDir() {
  const dir = await mkdtemp(join(tmpdir(), 'trace-'));
  const out = traceOutputDir({ REPORT_DIR: dir });
  await mkdir(join(out, 'traces', 'screencast'), { recursive: true });
  return { dir, out };
}

describe('trace launch args', () => {
  it('enables the devtools tools and an output dir only when tracing is on', () => {
    assert.deepEqual(traceLaunchArgs({ PW_TRACE: 'off', REPORT_DIR: 'r' }), []);
    assert.deepEqual(traceLaunchArgs({ PW_TRACE: 'on-failure', REPORT_DIR: 'r' }), ['--caps', 'devtools', '--output-dir', traceOutputDir({ REPORT_DIR: 'r' })]);
    assert.deepEqual(traceLaunchArgs({ PW_TRACE: 'on', REPORT_DIR: 'r' }).slice(0, 2), ['--caps', 'devtools']);
  });
  it('is wired into the Playwright server arguments, and never uses a --save-trace flag (it does not exist)', () => {
    const cfg = { PW_TRACE: 'on-failure', REPORT_DIR: 'r', PW_HEADLESS: true, PW_BROWSER: 'chromium', LEARN_MCP_URL: 'u' } as AppConfig;
    const args = (buildDefaultManager(cfg) as unknown as { specs: Map<string, { args: string[] }> }).specs.get('playwright')!.args;
    assert.ok(args[args.indexOf('--caps') + 1].split(',').includes('devtools') && args.includes('--output-dir'));
    assert.equal(args.filter((a) => a === '--caps').length, 1, 'Playwright MCP reads one --caps list');
    assert.ok(!args.includes('--save-trace'));
  });
});

describe('finishTrace', () => {
  it('deletes the files a passed attempt produced when PW_TRACE=on-failure, leaving older files alone', async () => {
    const { dir, out } = await outDir();
    const old = join(out, 'traces', 'trace-1.trace');
    await writeFile(old, 'x');
    const before = await snapshotFiles(out);
    const fresh = join(out, 'traces', 'trace-2.trace');
    await writeFile(fresh, 'x');
    await writeFile(join(out, 'traces', 'screencast', 'f.jpeg'), 'x');
    assert.deepEqual(await finishTrace({ PW_TRACE: 'on-failure', REPORT_DIR: dir }, before, 'passed'), []);
    assert.equal(await exists(fresh), false);
    assert.equal(await exists(join(out, 'traces', 'screencast', 'f.jpeg')), false);
    assert.equal(await exists(old), true);
  });
  it('returns only the new .trace and .network files for a failed attempt', async () => {
    const { dir, out } = await outDir();
    const before = await snapshotFiles(out);
    for (const f of ['trace-9.trace', 'trace-9.network']) await writeFile(join(out, 'traces', f), 'x');
    await writeFile(join(out, 'traces', 'screencast', 'f.jpeg'), 'x');
    const got = await finishTrace({ PW_TRACE: 'on-failure', REPORT_DIR: dir }, before, 'failed');
    assert.deepEqual(got.sort(), [join(out, 'traces', 'trace-9.network'), join(out, 'traces', 'trace-9.trace')]);
    assert.equal(await exists(join(out, 'traces', 'screencast', 'f.jpeg')), true);
  });
  it('keeps a passed attempt when PW_TRACE=on', async () => {
    const { dir, out } = await outDir();
    const before = await snapshotFiles(out);
    await writeFile(join(out, 'traces', 't.trace'), 'x');
    assert.equal((await finishTrace({ PW_TRACE: 'on', REPORT_DIR: dir }, before, 'passed')).length, 1);
  });
  it('tolerates a missing folder', async () => {
    assert.deepEqual(await finishTrace({ PW_TRACE: 'on-failure', REPORT_DIR: '/nonexistent-xyz' }, new Set(), 'failed'), []);
  });
});

describe('orchestrator tracing', () => {
  const turn = (name: string, args: Record<string, unknown>, id: string): LlmCompleteResponse => ({ text: '', stopReason: 'tool_use', toolCalls: [{ id, name, arguments: args }] });
  async function run(outcome: 'passed' | 'failed', failStart = false) {
    const dir = await mkdtemp(join(tmpdir(), 'orch-'));
    const out = traceOutputDir({ REPORT_DIR: dir });
    const called: string[] = [];
    const cfg = {
      LLM_PROVIDER: 'anthropic', AGENT_DRY_RUN: true, AGENT_VERBOSE: false, AGENT_MAX_STEPS: 5, REPORT_DIR: dir, D365_BASE_URL: 'https://x', D365_COMPANY: 'USMF', PW_TRACE: 'on-failure', AGENT_TOOL_TIMEOUT_MS: 5000,
    } as unknown as AppConfig;
    const turns = [turn('finish_test', { outcome }, 'f')];
    const mcp = {
      async listTools() { return []; },
      async callTool(_s: string, tool: string) {
        called.push(tool);
        if (tool === 'browser_start_tracing' && failStart) throw new Error('no devtools');
        if (tool === 'browser_start_tracing') { await mkdir(join(out, 'traces'), { recursive: true }); await writeFile(join(out, 'traces', 'trace-1.trace'), 'x'); }
        return { content: 'ok', isError: false };
      },
    };
    const orch = new AgentOrchestrator({ cfg, llm: { name: 'f', async complete() { return turns.shift()!; } }, mcp, kb: { retrieve: () => [], recipeFor: () => undefined, upsert() {}, async save() {} }, mcpServers: ['playwright', 'learn'] } as never);
    const result = await orch.runTestCase({ id: 'T', source: 'local', title: 't', steps: [{ index: 1, action: 'a' }] });
    return { result, called };
  }
  it('traces each attempt, attaches the trace to a failed one and drops it for a passed one', async () => {
    const failed = await run('failed');
    assert.deepEqual(failed.called, ['browser_start_tracing', 'browser_stop_tracing']);
    assert.equal(failed.result.artifacts.filter((a) => a.endsWith('.trace')).length, 1);
    const passed = await run('passed');
    assert.deepEqual(passed.result.artifacts, []);
  });
  it('carries on without a trace when tracing cannot start', async () => {
    const { result, called } = await run('failed', true);
    // The failed start may still have begun, so it is stopped at the end.
    assert.deepEqual(called, ['browser_start_tracing', 'browser_stop_tracing']);
    assert.equal(result.outcome, 'failed');
  });
});

describe('tracing and sign-in', () => {
  const call = (name: string, args: Record<string, unknown>): LlmCompleteResponse => ({ text: '', stopReason: 'tool_use', toolCalls: [{ id: name, name, arguments: args }] });
  const PASSWORD = 'S3cr3t-Pa55!';
  const runCode = { server: 'playwright', name: 'browser_run_code_unsafe', description: '', inputSchema: { properties: { code: {} } } };
  const snapshot = { server: 'playwright', name: 'browser_snapshot', description: '', inputSchema: { properties: {} } };

  /** A fake browser whose trace file holds every call made while tracing, as a real trace does. */
  async function signIn(opts: { failStop?: boolean | 'result' | 'always'; pageAfter?: string; modelFails?: boolean; start?: 'late' | 'refused' } = {}) {
    const dir = await mkdtemp(join(tmpdir(), 'orch-'));
    const out = join(traceOutputDir({ REPORT_DIR: dir }), 'traces');
    await mkdir(out, { recursive: true });
    const called: string[] = [];
    let tracing: string | undefined;
    let n = 0;
    const cfg = {
      LLM_PROVIDER: 'anthropic', AGENT_DRY_RUN: false, AGENT_VERBOSE: false, AGENT_MAX_STEPS: 6, REPORT_DIR: dir, D365_COMPANY: 'USMF',
      D365_BASE_URL: 'https://x.sandbox.operations.dynamics.com', D365_USERNAME: 'tester@contoso.example', D365_PASSWORD: PASSWORD,
      PW_TRACE: 'on-failure', AGENT_TOOL_TIMEOUT_MS: 5000, AGENT_LEARN_PAGES: false, AGENT_FNO_AUTO_WAIT: false, AGENT_RECORD_TESTS: false, AGENT_PREFLIGHT: 'off', AGENT_AUTO_BUDGET: false,
    } as unknown as AppConfig;
    const turns = [
      call('d365_enter_credential', { field: 'password', submit: true }),
      call('playwright__browser_snapshot', {}),
      call('finish_test', { outcome: 'failed' }),
    ];
    if (opts.modelFails) turns.length = 1;
    const mcp = {
      async listTools() { return [runCode, snapshot]; },
      async callTool(_s: string, tool: string, args: Record<string, unknown>) {
        // The app also reads the open forms' names with this tool; only the other calls matter here.
        if (String(args.code).includes('data-dyn-form-name')) return { content: '### Result\n[]', isError: false };
        called.push(tool);
        if (tool === 'browser_start_tracing' && opts.start === 'late') { setTimeout(() => { tracing = join(out, 'late.trace'); }, 0); throw new Error('Request timed out'); }
        if (tool === 'browser_start_tracing' && opts.start === 'refused') return { content: 'Error: no devtools', isError: true };
        if (tool === 'browser_stop_tracing' && !tracing) return { content: '### Error\nError: Tracing is not started', isError: true };
        if (tool === 'browser_start_tracing') { tracing = join(out, `trace-${++n}.trace`); await writeFile(tracing, ''); await writeFile(tracing.replace(/\.trace$/, '.network'), ''); return { content: 'ok', isError: false }; }
        if (tool === 'browser_stop_tracing') { if (opts.failStop === 'always') throw new Error('stop failed');
          if (opts.failStop && n === 1 && called.filter((t) => t === tool).length === 1) { if (opts.failStop === 'result') return { content: 'Error: stop failed', isError: true }; throw new Error('stop failed'); }
          tracing = undefined; return { content: 'ok', isError: false }; }
        if (tracing) await writeFile(tracing, JSON.stringify(args) + '\n', { flag: 'a' });
        if (tool === 'browser_snapshot') return { content: `### Page\n- Page URL: ${opts.pageAfter ?? 'https://x.sandbox.operations.dynamics.com/?mi=DefaultDashboard'}\n- Page Title: Dashboard`, isError: false };
        return { content: 'ok', isError: false };
      },
    };
    const orch = new AgentOrchestrator({ cfg, llm: { name: 'f', async complete() { const next = turns.shift(); if (!next) throw Object.assign(new Error('rate limited'), { status: 429 }); return next; } }, mcp, mcpServers: ['playwright'] } as never);
    const result = await orch.runTestCase({ id: 'T', source: 'local', title: 't', steps: [{ index: 1, action: 'Sign in' }] }).catch((e: Error) => ({ artifacts: [] as string[], thrown: e }));
    const kept = [...(await snapshotFiles(traceOutputDir({ REPORT_DIR: dir })))];
    const text = (await Promise.all(kept.map((f) => readFile(f, 'utf8')))).join('\n');
    return { result, called, kept, text };
  }

  it('stops and deletes the trace before the password is typed, and traces again once signed in', async () => {
    const { result, called, kept, text } = await signIn();
    assert.deepEqual(called, ['browser_start_tracing', 'browser_stop_tracing', 'browser_run_code_unsafe', 'browser_snapshot', 'browser_start_tracing', 'browser_stop_tracing']);
    assert.ok(!text.includes(PASSWORD));
    assert.deepEqual(kept.map((f) => f.split(/[\\/]/).pop()).sort(), ['trace-2.network', 'trace-2.trace']);
    assert.equal(result.artifacts.filter(isTraceFile).length, 2);
  });

  it('does not trace again while the browser is still on the sign-in page', async () => {
    const { called, kept } = await signIn({ pageAfter: 'https://login.microsoftonline.com/common/login' });
    assert.equal(called.filter((t) => t === 'browser_start_tracing').length, 1);
    assert.deepEqual(kept, []);
  });

  it('does not type the password when a start without an answer cannot be ruled out', async () => {
    const { called, kept, text } = await signIn({ start: 'late', failStop: 'always' });
    assert.ok(!called.includes('browser_run_code_unsafe'));
    assert.ok(!text.includes(PASSWORD));
    assert.deepEqual(kept, []);
  });

  it('types the password when the browser said that no trace was started', async () => {
    const { called, kept } = await signIn({ start: 'refused' });
    assert.ok(called.includes('browser_run_code_unsafe'));
    assert.deepEqual(kept, []);
  });

  it('does not type the password when the trace could not be stopped, and deletes the trace', async () => {
    const { result, called, kept, text } = await signIn({ failStop: true });
    assert.ok(!called.includes('browser_run_code_unsafe'));
    assert.ok(!text.includes(PASSWORD));
    assert.deepEqual(kept, []);
    assert.deepEqual(result.artifacts.filter(isTraceFile), []);
  });

  it('treats an error result from stopping the trace as not stopped', async () => {
    const { result, called, kept, text } = await signIn({ failStop: 'result' });
    assert.ok(!text.includes(PASSWORD));
    assert.deepEqual(kept, []);
    assert.deepEqual(result.artifacts.filter(isTraceFile), []);
    // Still tracing as far as the app knows, so it does not start a second trace and stops this one at the end.
    assert.equal(called.filter((t) => t === 'browser_start_tracing').length, 1);
    assert.equal(called.at(-1), 'browser_stop_tracing');
  });

  it('deletes the trace even when it never stops', async () => {
    const { result, kept, text } = await signIn({ failStop: 'always' });
    assert.ok(!text.includes(PASSWORD));
    assert.deepEqual(kept, []);
    assert.deepEqual(result.artifacts.filter(isTraceFile), []);
  });

  it('deletes the trace when the model fails with tracing still on', async () => {
    const { result, kept, text } = await signIn({ failStop: 'always', modelFails: true });
    assert.ok('thrown' in result, 'the attempt ends with the model error');
    assert.ok(!text.includes(PASSWORD));
    assert.deepEqual(kept, []);
  });

  it('discards only what tracing wrote since the attempt started', async () => {
    const { dir, out } = await outDir();
    await writeFile(join(out, 'traces', 'old.trace'), 'x');
    const before = await snapshotFiles(out);
    await writeFile(join(out, 'traces', 'new.trace'), 'x');
    await writeFile(join(out, 'traces', 'screencast', 'f.jpeg'), 'x');
    await discardTrace({ REPORT_DIR: dir }, before);
    assert.deepEqual([...(await snapshotFiles(out))], [join(out, 'traces', 'old.trace')]);
  });
});
