import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { describe, it } from 'node:test';
import { AgentOrchestrator } from './orchestrator.js';
import { withTargets } from './orchestrator.fakes.js';
import type { AppConfig } from '../config/index.js';
import type { LlmCompleteResponse } from '../llm/types.js';
import { fakePage } from '../replay/replay-first.fakes.js';
import { replayProjectConfig, specFileName, writeSpec } from '../replay/spec.js';
import type { TestCase, TestResult } from '../testing/types.js';

const BASE = 'https://x.sandbox.operations.dynamics.com';
const tc: TestCase = { id: '55', source: 'devops', title: 'Open an order', steps: [{ index: 1, action: 'Open the order' }] };
const call = (name: string, args: Record<string, unknown>, id = name): LlmCompleteResponse => ({ text: '', stopReason: 'tool_use', toolCalls: [{ id, name, arguments: args }] });
const passed = [call('report_step', { index: 1, status: 'passed' }), call('finish_test', { outcome: 'passed' })];
const url = (mi: string) => `${BASE}/?cmp=USMF&mi=${mi}`;

/** A browser whose clicks open forms: `opens` maps a click target to the menu item the page URL then shows. */
async function browser(opens: Record<string, string>, over: Partial<AppConfig> = {}, dialogs: Record<string, string> = {}) {
  const dir = await mkdtemp(path.join(tmpdir(), 'orch-mi-'));
  const cfg = {
    REPORT_DIR: dir, AGENT_REPLAY_DIR: path.join(dir, 'replay'), AGENT_RECORD_TESTS: true, AGENT_PREFLIGHT: 'off',
    AGENT_DRY_RUN: false, AGENT_VERBOSE: false, AGENT_MAX_STEPS: 20, AGENT_FNO_AUTO_WAIT: false, AGENT_LEARN_PAGES: false,
    D365_BASE_URL: BASE, D365_COMPANY: 'USMF', PW_BROWSER: 'chromium', PW_HEADLESS: true, ...over,
  } as AppConfig;
  let at = 'DefaultDashboard';
  /** The page URL changes only when the click has been processed, as F&O does. */
  let pending: string | undefined;
  /** A dialog opens on the same page: the URL stays as it was. */
  let dialog: string | undefined;
  const settle = () => { if (pending) { at = pending; pending = undefined; } };
  const mcp = {
    async listTools() { return ['browser_navigate', 'browser_click', 'browser_snapshot', 'browser_run_code_unsafe'].map((name) => ({ server: 'playwright', name, description: '', inputSchema: {} })); },
    async callTool(_s: string, tool: string, args: Record<string, unknown>) {
      if (tool === 'browser_run_code_unsafe') {
        const page = { url: () => url(at), evaluate: async () => [{ name: at.replace(/ListPage$/, ''), shown: true }, ...(dialog ? [{ name: dialog, shown: true }] : [])] };
        const fn = vm.runInContext(`(${String(args.code)})`, vm.createContext({ page })) as (p: unknown) => Promise<unknown>;
        return { content: `### Result\n${JSON.stringify(await fn(page))}`, isError: false };
      }
      let code = '';
      if (tool === 'browser_navigate') { at = new URL(String(args.url)).searchParams.get('mi') ?? 'DefaultDashboard'; code = `await page.goto('${args.url}');`; }
      else if (tool === 'browser_click') { settle(); pending = opens[String(args.target)]; dialog = dialogs[String(args.target)]; code = `await page.getByText('${args.target}').click();`; if (cfg.AGENT_FNO_AUTO_WAIT === false) settle(); }
      else settle();
      return { content: `${code ? `### Ran Playwright code\n\`\`\`js\n${code}\n\`\`\`\n` : ''}### Page\n- Page URL: ${url(at)}\n- Page Title: ${at === 'DefaultDashboard' ? 'Dashboard' : at} -- Finance and Operations\n`, isError: false };
    },
  };
  const turns: LlmCompleteResponse[] = [];
  const llm = { name: 'fake', async complete() { return turns.shift() ?? call('finish_test', { outcome: 'blocked' }, 'fallback'); } };
  const orchestrator = new AgentOrchestrator({ cfg, llm, mcp: withTargets(mcp), mcpServers: ['playwright'] } as never);
  return { cfg, run: (t: LlmCompleteResponse[], testCase = tc): Promise<TestResult> => { turns.splice(0, turns.length, ...t); return orchestrator.runTestCase(testCase); } };
}

describe('menu items a case opens', () => {
  it('lists forms opened by navigation and by clicking, in the result and in the generated test', async () => {
    const b = await browser({ 'PO-1': 'PurchTable' });
    const result = await b.run([
      call('playwright__browser_navigate', { url: url('PurchTableListPage') }),
      call('playwright__browser_click', { target: 'PO-1' }),
      ...passed,
    ]);
    assert.equal(result.outcome, 'passed');
    assert.deepEqual(result.menuItems, ['PurchTableListPage', 'PurchTable']);
    const spec = await readFile(result.specFile!, 'utf8');
    assert.match(spec, /^ \* Menu items: PurchTableListPage, PurchTable$/m);
    assert.ok(spec.includes('{"type":"menu-item","description":"PurchTable"}'));
  });

  it('lists dialogs and forms that do not change the page URL, by form name', async () => {
    const b = await browser({}, {}, { New: 'PurchCreateOrder' });
    const result = await b.run([
      call('playwright__browser_navigate', { url: url('PurchTableListPage') }), call('playwright__browser_click', { target: 'New' }),
      call('playwright__browser_click', { target: 'OK' }), ...passed,
    ]);
    assert.deepEqual(result.menuItems, ['PurchTableListPage']);
    assert.deepEqual(result.forms, ['PurchTable', 'PurchCreateOrder']);
    const spec = await readFile(result.specFile!, 'utf8');
    assert.match(spec, /^ \* Forms:      PurchTable, PurchCreateOrder$/m);
    assert.ok(spec.includes('{"type":"form","description":"PurchCreateOrder"}'));
    assert.equal(result.metrics?.actions, 2, 'reading the page is not an action');
  });

  it('adds the lists to a saved test that has none after a later passing run, and changes nothing else', async () => {
    const b = await browser({ 'PO-1': 'PurchTable' });
    const turns = () => [call('playwright__browser_navigate', { url: url('PurchTableListPage') }), call('playwright__browser_click', { target: 'PO-1' }), ...passed];
    const file = (await b.run(turns())).specFile!;
    const full = await readFile(file, 'utf8');
    const old = full.replace(/^ \* (?:Menu items|Forms):.*\n/gm, '').replace(/,\{"type":"(?:menu-item|form)","description":"\w+"\}/g, '');
    assert.notEqual(old, full);
    await writeFile(file, old);
    await b.run([call('playwright__browser_navigate', { url: url('PurchTableListPage') }), call('finish_test', { outcome: 'blocked' })]);
    assert.equal(await readFile(file, 'utf8'), old, 'not after a run that did not pass');
    await b.run(turns());
    assert.equal(await readFile(file, 'utf8'), full);
  });

  it('sees a form whose URL only changes while F&O settles after the last click', async () => {
    const b = await browser({ 'PO-1': 'PurchTable' }, { AGENT_FNO_AUTO_WAIT: true });
    const result = await b.run([call('playwright__browser_navigate', { url: url('PurchTableListPage') }), call('playwright__browser_click', { target: 'PO-1' }), ...passed]);
    assert.deepEqual(result.menuItems, ['PurchTableListPage', 'PurchTable']);
  });

  it('keeps each case\'s list apart when cases share the browser', async () => {
    const b = await browser({ 'PO-1': 'PurchTable', Vendors: 'VendTableListPage' });
    await b.run([call('playwright__browser_navigate', { url: url('PurchTableListPage') }), ...passed]);
    const second = await b.run([call('playwright__browser_snapshot', {}), call('playwright__browser_click', { target: 'Vendors' }), ...passed], { ...tc, id: '56' });
    assert.deepEqual(second.menuItems, ['VendTableListPage']);
  });

  it('still lists what was opened when the case does not pass', async () => {
    const b = await browser({});
    const result = await b.run([call('playwright__browser_navigate', { url: url('PurchTableListPage') }), call('finish_test', { outcome: 'blocked' })]);
    assert.equal(result.outcome, 'blocked');
    assert.deepEqual(result.menuItems, ['PurchTableListPage']);
  });

  /** A recording whose one step opens a list, then an order by clicking, then (optionally) fails a check. */
  async function replayed(status: string) {
    const dir = await mkdtemp(path.join(tmpdir(), 'orch-mi-replay-'));
    const cfg = {
      REPORT_DIR: dir, AGENT_REPLAY_DIR: path.join(dir, 'replay'), AGENT_RECORD_TESTS: true, AGENT_REPLAY_FIRST: true, AGENT_PREFLIGHT: 'off',
      AGENT_DRY_RUN: false, AGENT_VERBOSE: false, AGENT_MAX_STEPS: 5, AGENT_FNO_AUTO_WAIT: false, AGENT_LEARN_PAGES: false,
      D365_BASE_URL: BASE, D365_COMPANY: 'USMF', PW_BROWSER: 'chromium', PW_HEADLESS: true,
    } as AppConfig;
    writeSpec({
      cfg: replayProjectConfig(cfg), testCase: tc, rows: [{}], recordedRow: 0, setup: [], vars: [], result: { outcome: 'passed', summary: 'ok' },
      steps: [{ index: 1, code: [
        `await page.goto('${url('PurchTableListPage')}');`, "await page.getByTestId('OrderLink').click();", "await page.getByTestId('VendorLink').click();",
        "await expect(page.getByTestId('Status')).toHaveValue('Open');",
      ] }],
    });
    let reads = 0;
    const page = fakePage({ Status: status }, [], { OrderLink: url('PurchTable'), VendorLink: url('VendTable') });
    page.evaluate = (async (_fn: unknown, busy?: unknown) => (busy ? false : [{ name: `Form${Math.min(4, ++reads)}`, shown: true }])) as never;
    const mcp = {
      async listTools() { return [{ server: 'playwright', name: 'browser_run_code_unsafe', description: '', inputSchema: {} }]; },
      async callTool(_s: string, _tool: string, args: Record<string, unknown>) {
        const fn = vm.runInContext(`(${String(args.code)})`, vm.createContext({ page })) as (p: unknown) => Promise<unknown>;
        return { content: `### Result\n${JSON.stringify(await fn(page))}\n### Page\n- Page URL: ${page.url()}\n- Page Title: ${await page.title()}`, isError: false };
      },
    };
    const llm = { name: 'fake', async complete() { return call('finish_test', { outcome: 'blocked' }); } };
    return { ...await new AgentOrchestrator({ cfg, llm, mcp: withTargets(mcp), mcpServers: ['playwright'] } as never).runTestCase(tc), replayDir: cfg.AGENT_REPLAY_DIR! };
  }

  it('lists every form a replayed step went through, not only the one it ended on', async () => {
    const result = await replayed('Open');
    assert.equal(result.replay?.outcome, 'passed');
    assert.deepEqual(result.menuItems, ['PurchTableListPage', 'PurchTable', 'VendTable']);
    assert.deepEqual(result.forms, ['Form1', 'Form2', 'Form3', 'Form4']);
    const spec = await readFile(path.join(result.replayDir, 'tests', specFileName(tc)), 'utf8');
    assert.match(spec, /^ \* Menu items: PurchTableListPage, PurchTable, VendTable$/m, 'the saved test had no list yet');
  });

  it('keeps the forms a replayed step opened before it failed', async () => {
    const result = await replayed('Closed');
    assert.equal(result.replay?.outcome, 'failed');
    assert.match(result.replay!.error!, /Replay check failed/);
    assert.deepEqual(result.menuItems, ['PurchTableListPage', 'PurchTable', 'VendTable']);
  });
});
