import assert from 'node:assert/strict';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { AgentOrchestrator } from './orchestrator.js';
import { withTargets } from './orchestrator.fakes.js';
import { baseSystemPrompt } from './prompts.js';
import type { AppConfig } from '../config/index.js';
import { CREDENTIAL_TOOL_NAME, browserTypeArgs } from '../d365fo/login.js';
import type { LlmCompleteRequest, LlmCompleteResponse } from '../llm/types.js';
import type { TestCase } from '../testing/types.js';

const SECRET_USER = 'tester@contoso.example';
const SECRET_PASS = 'S3cr3t-Pa55!';
const tc: TestCase = { id: 'T1', source: 'local', title: 'login', steps: [{ index: 1, action: 'Sign in' }] };
const call = (name: string, args: Record<string, unknown>): LlmCompleteResponse => ({ text: '', stopReason: 'tool_use', toolCalls: [{ id: name, name, arguments: args }] });
const config = (dir = '.'): AppConfig => ({
  D365_BASE_URL: 'https://x.sandbox.operations.dynamics.com', D365_USERNAME: SECRET_USER, D365_PASSWORD: SECRET_PASS,
  D365_COMPANY: 'USMF', LLM_PROVIDER: 'anthropic', ANTHROPIC_API_KEY: 'k', AGENT_DRY_RUN: false,
  AGENT_VERBOSE: false, AGENT_MAX_STEPS: 5, AGENT_LEARN_PAGES: false, AGENT_FNO_AUTO_WAIT: false, REPORT_DIR: dir,
}) as AppConfig;
const trustedTool = { server: 'playwright', name: 'browser_run_code_unsafe', description: '', inputSchema: { properties: { code: {} } } };

describe('D365 login credentials', () => {
  it('keeps credentials out of the prompt and exposes only the limited credential request to the model', () => {
    const prompt = baseSystemPrompt(config());
    assert.ok(!prompt.includes(SECRET_PASS) && !prompt.includes(SECRET_USER));
    assert.ok(prompt.includes(CREDENTIAL_TOOL_NAME));
  });

  it('uses trusted atomic entry, ignores model locators and never returns raw credentials or code to the model', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'orch-'));
    const typed: Array<Record<string, unknown>> = [];
    const sent: string[] = [];
    let toolsSeen: string[] = [];
    const turns = [
      call(CREDENTIAL_TOOL_NAME, { field: 'username', ref: 'attacker-ref', element: 'Password', submit: true }),
      call(CREDENTIAL_TOOL_NAME, { field: 'password', target: 'getByRole("textbox", {name:"Search"})' }),
      call('report_step', { index: 1, status: 'passed' }), call('finish_test', { outcome: 'passed' }),
    ];
    const llm = { name: 'fake', async complete(req: LlmCompleteRequest) {
      toolsSeen = (req.tools ?? []).map((t) => t.name);
      sent.push(...req.messages.filter((m) => m.role === 'tool').map((m) => m.content));
      return turns.shift()!;
    } };
    const mcp = { async listTools() { return [trustedTool]; }, async callTool(server: string, tool: string, args: Record<string, unknown>) {
      assert.equal(server, 'playwright'); assert.equal(tool, 'browser_run_code_unsafe');
      if (readsForms(args)) return { content: '### Result\n[]', isError: false };
      typed.push(args);
      return { content: 'untrusted tool echo ' + SECRET_PASS, isError: false };
    } };
    const res = await new AgentOrchestrator({ cfg: config(dir), llm, mcp: withTargets(mcp), mcpServers: ['playwright'] } as never).runTestCase(tc);
    assert.equal(res.outcome, 'passed');
    assert.ok(toolsSeen.includes(CREDENTIAL_TOOL_NAME));
    assert.ok(!toolsSeen.includes('playwright__browser_run_code_unsafe'));
    assert.ok(!toolsSeen.includes('playwright__browser_run_code'));
    assert.equal(typed.length, 2);
    assert.ok(String(typed[0].code).includes(SECRET_USER));
    assert.ok(String(typed[1].code).includes(SECRET_PASS));
    assert.ok(!JSON.stringify(typed).includes('attacker-ref'));
    assert.ok(!JSON.stringify(typed).includes('getByRole'));
    assert.ok(!sent.join('\n').includes(SECRET_PASS) && !sent.join('\n').includes(SECRET_USER));
    assert.ok(!sent.join('\n').includes('page.evaluate'));
  });

  it('fails closed when the trusted operation is unavailable, and never falls back to browser_type', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'orch-'));
    const turns = [call(CREDENTIAL_TOOL_NAME, { field: 'password', ref: 'e1' }), call('finish_test', { outcome: 'blocked' })];
    const sent: string[] = [];
    let reached = false;
    const llm = { name: 'fake', async complete(req: LlmCompleteRequest) { sent.push(...req.messages.filter((m) => m.role === 'tool').map((m) => m.content)); return turns.shift()!; } };
    const mcp = { async listTools() { return []; }, async callTool() { reached = true; return { content: '', isError: false }; } };
    await new AgentOrchestrator({ cfg: config(dir), llm, mcp: withTargets(mcp), mcpServers: ['playwright'] } as never).runTestCase(tc);
    assert.equal(reached, false);
    assert.match(sent.join('\n'), /Credential entry refused.*trusted authentication checks/);
  });

  it('redacts errors from the trusted operation', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'orch-'));
    const turns = [call(CREDENTIAL_TOOL_NAME, { field: 'password' }), call('finish_test', { outcome: 'blocked' })];
    const sent: string[] = [];
    const llm = { name: 'fake', async complete(req: LlmCompleteRequest) { sent.push(...req.messages.filter((m) => m.role === 'tool').map((m) => m.content)); return turns.shift()!; } };
    const mcp = { async listTools() { return [trustedTool]; }, async callTool() { return { content: `Credential entry refused: ${SECRET_PASS} text-from-the-browser`, isError: true }; } };
    await new AgentOrchestrator({ cfg: config(dir), llm, mcp: withTargets(mcp), mcpServers: ['playwright'] } as never).runTestCase(tc);
    assert.match(sent.join('\n'), /typing it failed/);
    assert.ok(!sent.join('\n').includes('text-from-the-browser'), 'the raw error is not passed on');
    assert.ok(!sent.join('\n').includes(SECRET_PASS));
  });

  it('retains browser_type argument compatibility for non-credential callers', () => {
    assert.deepEqual(browserTypeArgs({ properties: { ref: {}, text: {}, submit: {} } }, { ref: 'e1', text: 'test' }), { ref: 'e1', text: 'test', submit: false });
  });
});

/** The app's own read of the open forms' names. It uses the same tool as the credential entry. */
function readsForms(args: Record<string, unknown>): boolean {
  return String(args.code).includes('data-dyn-form-name');
}

describe('automatic sign-in', () => {
  const loginPage = '### Page\n- Page URL: https://login.microsoftonline.com/t/oauth2/authorize?x=1\n- Page Title: Sign in to your account\n';
  const fnoPage = '### Page\n- Page URL: https://x.sandbox.operations.dynamics.com/?cmp=USMF&mi=DefaultDashboard\n- Page Title: Dashboard -- Finance and Operations\n';

  it('signs in with the configured account when a page lands on the Microsoft sign-in, without a model turn', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'orch-'));
    const codes: string[] = [];
    const sent: string[] = [];
    let signedIn = false;
    const turns = [call('playwright__browser_navigate', { url: 'https://x.sandbox.operations.dynamics.com' }), call('report_step', { index: 1, status: 'passed' }), call('finish_test', { outcome: 'passed' })];
    const llm = { name: 'fake', async complete(req: LlmCompleteRequest) { sent.push(...req.messages.filter((m) => m.role === 'tool').map((m) => m.content)); return turns.shift()!; } };
    const mcp = {
      async listTools() { return [trustedTool]; },
      async callTool(_s: string, tool: string, args: Record<string, unknown>) {
        if (tool === 'browser_run_code_unsafe') {
          if (readsForms(args)) return { content: '### Result\n[]', isError: false };
          const code = String(args.code);
          codes.push(code);
          // The live page asks for the password only (the username is remembered).
          if (code.includes("field: 'password'") || code.includes('"field":"password"')) { signedIn = true; return { content: 'ok ' + SECRET_PASS, isError: false }; }
          return { content: 'refused', isError: true };
        }
        if (tool === 'browser_navigate') return { content: "### Ran Playwright code\n```js\nawait page.goto('https://x.sandbox.operations.dynamics.com/?cmp=USMF&mi=PurchTableListPage');\n```\n" + loginPage, isError: false };
        if (tool === 'browser_snapshot') return { content: signedIn ? fnoPage : loginPage, isError: false };
        return { content: '', isError: false };
      },
    };
    const res = await new AgentOrchestrator({ cfg: config(dir), llm, mcp: withTargets(mcp), mcpServers: ['playwright'] } as never).runTestCase(tc);
    assert.equal(res.outcome, 'passed');
    // The navigation is still recorded although the sign-in replaced its result: replay needs it.
    assert.match(await readFile(res.specFile!, 'utf8'), /await page\.goto\('\.\/\?cmp=USMF&mi=PurchTableListPage'\);/);
    assert.equal(codes.length, 1);
    assert.ok(codes[0].includes(SECRET_PASS));
    const toModel = sent.join('\n');
    assert.match(toModel, /Signed in with the configured test account/);
    assert.match(toModel, /DefaultDashboard/);
    assert.ok(!toModel.includes(SECRET_PASS) && !toModel.includes(SECRET_USER));
  });

  const landsOn = async (landed: string, over: Partial<AppConfig> = {}) => {
    const dir = await mkdtemp(join(tmpdir(), 'orch-'));
    const typed: string[] = [];
    const turns = [call('playwright__browser_click', { target: 'Link' }), call(CREDENTIAL_TOOL_NAME, { field: 'password', submit: true }), call('finish_test', { outcome: 'blocked' })];
    const llm = { name: 'fake', async complete() { return turns.shift()!; } };
    const mcp = {
      async listTools() { return [trustedTool]; },
      async callTool(_s: string, tool: string, args: Record<string, unknown>) {
        if (tool === 'browser_run_code_unsafe' && String(args.code).includes(SECRET_PASS)) typed.push(String(args.code));
        return { content: landed, isError: false };
      },
    };
    const res = await new AgentOrchestrator({ cfg: { ...config(dir), ...over }, llm, mcp: withTargets(mcp), mcpServers: ['playwright'] } as never).runTestCase(tc);
    return { res, typed };
  };

  it('does not sign in on a Microsoft page a link led to', async () => {
    for (const url of ['https://login.microsoftonline.com/common/oauth2/authorize?client_id=1&redirect_uri=https%3A%2F%2Fother.example%2F', 'https://login.microsoftonline.com/common/login']) {
      const { res, typed } = await landsOn(`### Page\n- Page URL: ${url}\n- Page Title: Sign in to your account\n`);
      assert.deepEqual(typed, [], url);
      assert.match(res.policyBlocks!.join(), /login\.microsoftonline\.com/);
    }
  });

  it('says the session must be renewed when F&O itself sends the browser to a sign-in it may not use', async () => {
    const signIn = '### Page\n- Page URL: https://login.microsoftonline.com/common/oauth2/authorize?client_id=1&redirect_uri=https%3A%2F%2Fgateway.example%2F\n- Page Title: Sign in to your account\n';
    const run = async (turn: (n: number) => LlmCompleteResponse) => {
      const typed: string[] = [];
      const sent: string[] = [];
      const turns = Array.from({ length: 7 }, (_, n) => turn(n));
      const llm = { name: 'fake', async complete(req: LlmCompleteRequest) { sent.push(...req.messages.filter((m) => m.role === 'tool').map((m) => m.content)); return turns.shift()!; } };
      const mcp = {
        async listTools() { return [trustedTool, ...['browser_navigate', 'browser_click', 'browser_snapshot'].map((name) => ({ ...trustedTool, name }))]; },
        async callTool(_s: string, _t: string, args: Record<string, unknown>) {
          if (String(args.code).includes(SECRET_PASS)) typed.push(String(args.code));
          return { content: signIn, isError: false };
        },
      };
      const cfg = { ...config(await mkdtemp(join(tmpdir(), 'orch-'))), AGENT_MAX_STEPS: 10 };
      const res = await new AgentOrchestrator({ cfg, llm, mcp: withTargets(mcp), mcpServers: ['playwright'] } as never).runTestCase(tc);
      assert.equal(res.outcome, 'blocked');
      assert.deepEqual(typed, []);
      return { res, sent: sent.join('\n') };
    };
    const opened = await run((n) => call('playwright__browser_navigate', { url: `https://x.sandbox.operations.dynamics.com/?mi=A${n}` }));
    assert.match(opened.res.errorMessage ?? '', /session-login/);
    assert.equal(opened.res.failureCategory, 'sign_in');
    assert.match(opened.sent, /must be renewed/);

    const led = await run((n) => call('playwright__browser_click', { target: `Link ${n}` }));
    assert.match(led.res.errorMessage ?? '', /refused by the guardrails/);
    assert.equal(led.res.failureCategory, 'guardrail');
  });

  it('stops when the sign-in asks to grant an application access', async () => {
    const { res, typed } = await landsOn('### Page\n- Page URL: https://login.microsoftonline.com/common/oauth2/authorize?client_id=1&redirect_uri=https%3A%2F%2Fx.sandbox.operations.dynamics.com%2F\n- Page Title: Sign in\n- heading "Permissions requested"', { AGENT_STOP_ON_AUTH_FAILURE: false });
    assert.equal(res.outcome, 'blocked');
    assert.match(res.errorMessage ?? '', /grant an application access/);
    assert.deepEqual(typed, []);
  });

  it('does nothing on an F&O page', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'orch-'));
    let trusted = 0;
    const turns = [call('playwright__browser_navigate', { url: 'https://x.sandbox.operations.dynamics.com' }), call('finish_test', { outcome: 'passed' })];
    const llm = { name: 'fake', async complete() { return turns.shift()!; } };
    const mcp = {
      async listTools() { return [trustedTool]; },
      async callTool(_s: string, tool: string, args: Record<string, unknown>) { if (tool === 'browser_run_code_unsafe' && !readsForms(args)) trusted += 1; return { content: fnoPage, isError: false }; },
    };
    await new AgentOrchestrator({ cfg: config(dir), llm, mcp: withTargets(mcp), mcpServers: ['playwright'] } as never).runTestCase(tc);
    assert.equal(trusted, 0);
  });
});
