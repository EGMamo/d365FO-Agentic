import assert from 'node:assert/strict';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { AgentOrchestrator } from './orchestrator.js';
import { withTargets } from './orchestrator.fakes.js';
import { ToolDispatcher } from './tool-dispatch.js';
import type { AppConfig } from '../config/index.js';
import type { LlmCompleteRequest, LlmCompleteResponse } from '../llm/types.js';

const FNO = 'https://x.sandbox.operations.dynamics.com/?cmp=USMF&mi=VendTableListPage';
const cfg = (over: Partial<AppConfig> = {}) => ({ D365_BASE_URL: 'https://x.sandbox.operations.dynamics.com', D365_COMPANY: 'USMF', ...over }) as AppConfig;
const SIGN_IN = `https://login.microsoftonline.com/common/oauth2/authorize?client_id=1&redirect_uri=${encodeURIComponent('https://x.sandbox.operations.dynamics.com/')}`;
const page = (url: string, before = '') => `${before}### Page\n- Page URL: ${url}\n- Page Title: Some page\n### Snapshot\n\`\`\`yaml\n- button "Save" [ref=e1]\n\`\`\``;

/** A browser whose live address the test sets; every tool reports it as Playwright MCP does. */
function browser(live: string) {
  const state = { live, called: [] as string[], text: undefined as string | undefined };
  const mcp = {
    async listTools() { return []; },
    async callTool(_server: string, tool: string, args: Record<string, unknown>) {
      state.called.push(tool);
      if (tool === 'browser_run_code_unsafe') return { content: `### Result\n${JSON.stringify(state.live)}\n`, isError: false };
      if (tool === 'browser_navigate') state.live = String(args.url);
      return { content: state.text ?? page(state.live), isError: false };
    },
  };
  return { state, mcp };
}

describe('the live page of a run', () => {
  const dispatcher = (b: ReturnType<typeof browser>, over: Partial<AppConfig> = {}, runCode: string | undefined = 'browser_run_code_unsafe') =>
    new ToolDispatcher(cfg(over), b.mcp as never, () => runCode);

  it('passes results on the F&O host, the Microsoft sign-in, a blank page and a host the user allowed', async () => {
    for (const url of [FNO, SIGN_IN, 'about:blank', 'chrome-error://chromewebdata/', 'https://help.example/a', 'blob:https://x.sandbox.operations.dynamics.com/1']) {
      const b = browser(url);
      const tools = dispatcher(b, { AGENT_ALLOWED_HOSTS: ['help.example'] });
      const res = await tools.call('playwright', 'browser_click', { target: 'e1' });
      assert.equal(res.isError, false, url);
      assert.deepEqual(b.state.called, ['browser_click'], 'no extra browser call');
    }
  });

  it('follows the sign-in F&O asked for to its end, and no other', async () => {
    const b = browser(FNO);
    const tools = dispatcher(b);
    b.state.live = 'https://login.microsoftonline.com/common/login';
    const linked = await tools.call('playwright', 'browser_click', { target: 'e1' });
    assert.equal(linked.isError, true, 'a link on a page is not a sign-in request');
    assert.match(String(linked.content), /sign-in/);
    assert.doesNotMatch(String(linked.content), /Some page/);
    assert.equal((await tools.call('playwright', 'browser_run_code_unsafe', { code: 'x' })).isError, true, 'nothing is typed there');

    b.state.live = SIGN_IN;
    assert.equal((await tools.call('playwright', 'browser_snapshot', {})).isError, false);
    b.state.live = 'https://login.microsoftonline.com/common/login';
    assert.equal((await tools.call('playwright', 'browser_snapshot', {})).isError, false, 'the next page of the same sign-in');
    b.state.live = FNO;
    assert.equal((await tools.call('playwright', 'browser_snapshot', {})).isError, false);
    b.state.live = 'https://login.microsoftonline.com/common/login';
    assert.equal((await tools.call('playwright', 'browser_click', { target: 'e1' })).isError, true, 'that sign-in is over');
  });

  it('accepts the sign-in that opening F&O ends on, until something is clicked', async () => {
    const b = browser(FNO);
    const tools = dispatcher(b);
    b.state.text = page('https://login.microsoftonline.com/common/login');
    assert.equal((await tools.call('playwright', 'browser_navigate', { url: FNO })).isError, false);
    tools.startCase();
    b.state.live = 'https://login.microsoftonline.com/common/login';
    assert.equal((await tools.call('playwright', 'browser_snapshot', {})).isError, true, 'a new case starts without it');
  });

  it('withholds a result from another host and refuses actions there until the browser is back', async () => {
    const b = browser(FNO);
    const tools = dispatcher(b);
    b.state.live = 'https://other.example/page';
    const moved = await tools.call('playwright', 'browser_click', { target: 'e1' });
    assert.equal(moved.isError, true);
    assert.doesNotMatch(String(moved.content), /Some page|Save/);
    assert.match(String(moved.content), /other\.example/);
    assert.equal(tools.offSite, 'other.example');

    const n = b.state.called.filter((t) => t === 'browser_type').length;
    assert.equal((await tools.call('playwright', 'browser_type', { target: 'e1', text: 'a' })).isError, true);
    assert.equal(b.state.called.filter((t) => t === 'browser_type').length, n, 'the action never reached the page');

    assert.equal((await tools.call('playwright', 'browser_navigate', { url: FNO })).isError, false);
    assert.equal(tools.offSite, undefined);
    assert.equal((await tools.call('playwright', 'browser_type', { target: 'e1', text: 'a' })).isError, false);
  });

  it('carries on by itself once a redirect has come back to F&O', async () => {
    const b = browser('https://sts.example/adfs');
    const tools = dispatcher(b);
    assert.equal((await tools.call('playwright', 'browser_snapshot', {})).isError, true);
    b.state.live = FNO;
    assert.equal((await tools.call('playwright', 'browser_click', { target: 'e1' })).isError, false);
  });

  it('goes by the browser, not by page text that looks like an address line', async () => {
    const b = browser(FNO);
    b.state.text = page(FNO) + '\n- Page URL: https://other.example/';
    const tools = dispatcher(b);
    assert.equal((await tools.call('playwright', 'browser_snapshot', {})).isError, false);
    b.state.live = 'https://other.example/';
    b.state.text = page('https://other.example/', `### Result\n${page(FNO)}\n`);
    assert.equal((await tools.call('playwright', 'browser_find', { text: 'a' })).isError, true);
  });

  it('treats another host as off-site when the browser cannot confirm the address', async () => {
    const b = browser('https://other.example/');
    assert.equal((await dispatcher(b, {}, undefined).call('playwright', 'browser_snapshot', {})).isError, true);
  });

  it('asks the browser after every use of the tab list, which does not say when the page changed', async () => {
    const b = browser(FNO);
    b.state.text = '### Result\n- 0: (current) [Page](https://x.sandbox.operations.dynamics.com/)';
    const tools = dispatcher(b);
    assert.equal((await tools.call('playwright', 'browser_tabs', { action: 'select', index: 0 })).isError, false);
    b.state.live = 'https://other.example/';
    assert.equal((await tools.call('playwright', 'browser_tabs', { action: 'select', index: 1 })).isError, true);
    assert.equal(tools.offSite, 'other.example');
  });

  it('neither lists nor reads the forms of a page on another host', async () => {
    const b = browser(FNO);
    const tools = dispatcher(b);
    tools.opened.startCase();
    b.state.live = 'https://other.example/?mi=CustTable';
    await tools.call('playwright', 'browser_click', { target: 'e1' });
    b.state.called.length = 0;
    await tools.noteForms('browser_run_code_unsafe');
    assert.deepEqual(b.state.called, [], 'the page is not read');
    assert.deepEqual(tools.opened.list(), { menuItems: [] });

    await tools.call('playwright', 'browser_navigate', { url: FNO });
    b.state.called.length = 0;
    await tools.noteForms('browser_run_code_unsafe');
    assert.deepEqual(b.state.called, ['browser_run_code_unsafe'], 'back on F&O the forms are read again');
    assert.deepEqual(tools.opened.list().menuItems, ['VendTableListPage']);
  });

  it('leaves the results of other servers alone', async () => {
    const b = browser('https://learn.microsoft.com/x');
    assert.equal((await dispatcher(b).call('learn', 'microsoft_docs_fetch', {})).isError, false);
  });

  it('reports a page outside the allowed hosts as a policy block and records nothing from it', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'orch-host-'));
    const b = browser(FNO);
    b.state.text = `### Ran Playwright code\n\`\`\`js\nawait page.getByTestId('Elsewhere').click();\n\`\`\`\n${page('https://other.example/')}`;
    b.state.live = 'https://other.example/';
    const mcp = { ...b.mcp, async listTools() { return ['browser_click', 'browser_run_code_unsafe'].map((name) => ({ server: 'playwright', name, description: '', inputSchema: {} })); } };
    const call = (name: string, args: Record<string, unknown>): LlmCompleteResponse => ({ text: '', stopReason: 'tool_use', toolCalls: [{ id: name, name, arguments: args }] });
    const turns = [call('playwright__browser_click', { target: 'Link' }), call('report_step', { index: 1, status: 'blocked' }), call('finish_test', { outcome: 'blocked' })];
    const sent: string[] = [];
    const llm = { name: 'fake', async complete(req: LlmCompleteRequest) { sent.push(...req.messages.filter((m) => m.role === 'tool').map((m) => m.content)); return turns.shift()!; } };
    const res = await new AgentOrchestrator({
      cfg: cfg({ REPORT_DIR: dir, AGENT_REPLAY_DIR: join(dir, 'replay'), AGENT_RECORD_TESTS: true, AGENT_MAX_STEPS: 5, AGENT_FNO_AUTO_WAIT: false, AGENT_LEARN_PAGES: false }),
      llm, mcp: withTargets(mcp), mcpServers: ['playwright'],
    } as never).runTestCase({ id: 'H1', source: 'local', title: 'host', steps: [{ index: 1, action: 'Open' }] });
    assert.match(res.policyBlocks!.join(), /other\.example/);
    assert.doesNotMatch(sent.join('\n'), /Some page/);
    const spec = await readFile(res.specFile!, 'utf8');
    assert.doesNotMatch(spec, /Elsewhere/);
    assert.match(spec, /could not be recorded/, 'the step is marked incomplete');
  });
});
