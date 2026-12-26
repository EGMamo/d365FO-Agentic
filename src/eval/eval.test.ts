import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { parseConfig, type AppConfig } from '../config/index.js';
import { capturingOrchestrator } from '../core/runner.js';
import type { LlmCompleteResponse } from '../llm/types.js';
import { scrubFile, secretValues } from './commands.js';
import { behaviourConfig, fixtureProblem, loadFixtures, stringsIn, type Capture, type Fixture } from './fixture.js';
import { EvalRecorder } from './record.js';
import { evalFailed, replayFixture, runEval } from './replay.js';
import { parseTerms, scrubCapture } from './scrub.js';
import { confirmedSteps, judgeStep, stepChecks } from './step-checks.js';
import { syntheticFixtures } from './synthetic.js';

const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'evals', 'fixtures');

const call = (name: string, args: Record<string, unknown>, id = name): LlmCompleteResponse => ({ text: '', stopReason: 'tool_use', toolCalls: [{ id, name, arguments: args }] });

async function tmp(): Promise<string> {
  return mkdtemp(join(tmpdir(), 'eval-test-'));
}

function baseCfg(dir: string, over: Partial<AppConfig> = {}): AppConfig {
  return {
    ...parseConfig({}), REPORT_DIR: dir, KB_DIR: join(dir, 'kb'), D365_BASE_URL: 'https://acme-uat.sandbox.operations.dynamics.com', D365_COMPANY: 'ACME',
    D365_USERNAME: 'qa.lead@acme.com', D365_PASSWORD: 'S3cret-Pass!', AGENT_LEARN_PAGES: false, AGENT_AUTO_BUDGET: false, AGENT_VERBOSE: false,
    AGENT_FNO_AUTO_WAIT: false, AGENT_PREFLIGHT: 'off', PW_TRACE: 'off', AGENT_RECORD_TESTS: false, ...over,
  };
}

/** A small real capture: the orchestrator run with a scripted model and browser under the recorder. */
async function makeCapture(turns: LlmCompleteResponse[], page = 'Saved order SO-55120 for Acme Widgets'): Promise<Capture> {
  const dir = await tmp();
  const cfg = baseCfg(dir);
  const recorder = new EvalRecorder();
  const llm = recorder.llm({ name: 'scripted', async complete() { return turns.shift() ?? call('finish_test', { outcome: 'blocked' }); } });
  const mcp = recorder.mcp({
    async listTools() { return [{ server: 'playwright', name: 'browser_snapshot', description: 'snap', inputSchema: { type: 'object' } }]; },
    async callTool() {
      return { content: [{ type: 'text', text: `- Page URL: ${cfg.D365_BASE_URL}/?cmp=ACME\n${page}` }, { type: 'image', data: 'iVBORw0KGgo=', mimeType: 'image/png' }], isError: false };
    },
  });
  const tc = {
    id: 'SO-1', source: 'local' as const, title: 'Sell to Acme Widgets',
    steps: [{ index: 1, action: 'Create order SO-55120 for Acme Widgets', expected: 'The order is saved' }],
    parameterData: [{ names: ['Order', 'Customer'], rows: [{ Order: 'SO-55120', Customer: 'Acme Widgets' }] }],
  };
  const { AgentOrchestrator } = await import('../agent/orchestrator.js');
  const result = await new AgentOrchestrator({ cfg, llm, mcp, mcpServers: ['playwright'] }).runTestCase(tc);
  return recorder.capture(tc, result, cfg, ['playwright']);
}

const passingTurns = () => [
  call('playwright__browser_snapshot', {}, 's1'),
  call('report_step', { index: 1, status: 'passed', verified: true, observed: 'Order SO-55120 saved for Acme Widgets, mail qa.lead@acme.com' }, 'r1'),
  call('finish_test', { outcome: 'passed' }, 'f'),
];

describe('seed fixtures', () => {
  it('replay to the confirmed verdict, following the recording exactly', async () => {
    const report = await runEval(FIXTURES);
    assert.ok(report.total >= 10, `expected at least 10 fixtures, found ${report.total}`);
    assert.deepEqual(report.unusable, []);
    for (const c of report.cases) {
      assert.equal(c.replayed, c.expected, `${c.id}: ${c.error ?? ''}`);
      assert.deepEqual(c.divergences, [], c.id);
    }
    assert.equal(report.accuracy, 1);
    assert.equal(evalFailed(report), false);
  });

  it('match what the generator builds (run `npm run eval:fixtures` after changing it)', async () => {
    const built = await syntheticFixtures();
    const files = (await readdir(FIXTURES)).filter((n) => n.startsWith('synthetic-'));
    assert.deepEqual(files.sort(), built.map((f) => `${f.id}.json`).sort());
    for (const f of built) {
      const saved = JSON.parse(await readFile(join(FIXTURES, `${f.id}.json`), 'utf8')) as Fixture;
      assert.deepEqual(saved, JSON.parse(JSON.stringify(f)), f.id);
    }
  });
});

describe('recording', () => {
  it('keeps only behaviour settings, never secrets, paths or accounts', () => {
    const cfg = baseCfg('/tmp/x', { ANTHROPIC_API_KEY: 'sk-ant-xyz', AZDO_PAT: 'pat', AGENT_REPLAY_DIR: '/r', LLM_MODEL: 'claude-opus-5-5', AGENT_MAX_TOKENS_PER_TEST: 50000 });
    const kept = behaviourConfig(cfg) as Record<string, unknown>;
    for (const key of ['ANTHROPIC_API_KEY', 'AZDO_PAT', 'REPORT_DIR', 'KB_DIR', 'AGENT_REPLAY_DIR', 'AGENT_LEARN_PAGES']) {
      assert.equal(key in kept, false, key);
    }
    // A replay signs in as the run did: the user name is scrubbed later, the password is only a placeholder.
    assert.equal(kept.D365_USERNAME, 'qa.lead@acme.com');
    assert.equal(kept.D365_PASSWORD, '[secret]');
    assert.equal(kept.D365_COMPANY, 'ACME');
    assert.equal(kept.LLM_MODEL, 'claude-opus-5-5');
    assert.equal(kept.AGENT_PREFLIGHT, 'off');
    // Token limits change when a case stops, so they are kept although their names contain TOKEN.
    assert.equal(kept.AGENT_MAX_TOKENS_PER_TEST, 50000);
    assert.equal(kept.LLM_MAX_TOKENS, 16000);
  });

  it('records model answers, browser results and errors in order with their time, and passes errors on', async () => {
    const times = [1000, 1500, 3200];
    const recorder = new EvalRecorder(() => times.shift() ?? 0);
    const llm = recorder.llm({ name: 'x', async complete() { throw Object.assign(new Error('overloaded'), { status: 529 }); } });
    await assert.rejects(llm.complete({ messages: [] }), /overloaded/);
    const mcp = recorder.mcp({ async listTools() { return []; }, async callTool() { throw new Error('MCP error -32001: Request timed out'); } });
    await assert.rejects(mcp.callTool('playwright', 'browser_click', { ref: 'e1' }), /timed out/);
    const capture = await recorder.capture({ id: '1', source: 'local', title: 't', steps: [] }, { outcome: 'blocked', steps: [], finishedAt: 'now' } as never, baseCfg('/tmp/x'), []);
    assert.deepEqual(capture.events, [
      { type: 'model', error: { name: 'Error', message: 'overloaded', status: 529 }, at: 500 },
      { type: 'tool', server: 'playwright', tool: 'browser_click', args: { ref: 'e1' }, error: { name: 'Error', message: 'MCP error -32001: Request timed out' }, at: 2200 },
    ]);
    assert.equal(capture.context.username, 'qa.lead@acme.com');
  });

  it('keeps no configured secret in a capture, also where code embeds it escaped, and keeps the menu overlay', async () => {
    const dir = await tmp();
    await mkdir(join(dir, 'kb'), { recursive: true });
    await writeFile(join(dir, 'kb', 'menu-items.json'), JSON.stringify([{ mi: 'AcmeOrders', label: 'Acme orders' }]));
    const password = 'p"a\\ss-word';
    const cfg = baseCfg(dir, { D365_PASSWORD: password, ANTHROPIC_API_KEY: 'sk-ant-abcdef' });
    const recorder = new EvalRecorder();
    const mcp = recorder.mcp({ async listTools() { return []; }, async callTool() { return { content: 'ok', isError: false }; } });
    await mcp.callTool('playwright', 'browser_run_code', { code: `fill(${JSON.stringify({ value: password })}) key sk-ant-abcdef` });
    const capture = await recorder.capture({ id: '1', source: 'local', title: 't', steps: [] }, { outcome: 'passed', steps: [], finishedAt: 'now' } as never, cfg, []);
    const text = stringsIn(capture).join('\n');
    for (const form of [password, JSON.stringify(password).slice(1, -1), 'sk-ant-abcdef']) assert.equal(text.includes(form), false, form);
    assert.match(text, /fill\(\{"value":"\[secret\]"\}\) key \[secret\]/);
    assert.deepEqual(capture.menuItems, [{ mi: 'AcmeOrders', label: 'Acme orders' }]);
  });

  it('`run --capture` saves one private file per finished case', async () => {
    const dir = await tmp();
    const cfg = baseCfg(dir);
    const turns = passingTurns();
    const llm = { name: 'x', async complete() { return turns.shift() ?? call('finish_test', { outcome: 'blocked' }); } };
    const mcp = { async listTools() { return []; }, async callTool() { return { content: [{ type: 'text', text: 'Order SO-55120 saved' }], isError: false }; } };
    const out = join(dir, 'captures');
    const log = console.log;
    console.log = () => undefined;
    try {
      await capturingOrchestrator(cfg, llm, mcp, ['playwright'], out).runTestCase({ id: 'TC 7/a', source: 'local', title: 't', steps: [{ index: 1, action: 'Open', expected: 'Open' }] });
    } finally {
      console.log = log;
    }
    const [name] = await readdir(out);
    assert.match(name, /^TC-7-a-\d{14}\.json$/);
    const saved = JSON.parse(await readFile(join(out, name), 'utf8')) as Capture;
    assert.equal(saved.kind, 'capture');
    assert.equal(saved.observed.outcome, 'passed');
    assert.ok(saved.events.some((e) => e.type === 'tool'));
    if (process.platform !== 'win32') assert.equal((await stat(join(out, name))).mode & 0o777, 0o600);
  });
});

describe('scrubbing', () => {
  it('replaces environment, account, company, data values, emails and secrets the same way everywhere, and drops images', async () => {
    const capture = await makeCapture(passingTurns());
    const { fixture, report } = scrubCapture(capture, { expect: 'passed', secrets: ['S3cret-Pass!'], terms: [{ term: 'Widgets', replacement: 'Goods' }] });
    const json = JSON.stringify(fixture);
    for (const original of ['acme-uat', 'ACME', 'qa.lead', 'SO-55120', 'Acme Widgets', 'iVBORw0KGgo', 'S3cret']) assert.doesNotMatch(json, new RegExp(original, 'i'), original);
    assert.match(json, /fno-env\.sandbox\.operations\.dynamics\.com/);
    assert.equal(fixture.config.D365_COMPANY, 'CO01');
    assert.equal('context' in fixture, false);
    assert.deepEqual(report.leaks, []);
    assert.equal(report.imagesRemoved > 0, true);
    assert.equal(fixtureProblem(fixture), undefined);
  });

  it('serves the page as it was after the last recorded action, not an earlier one the run did not read', async () => {
    // The recording read the page twice before going back and once after; the replayed run goes back and reads it, twice.
    const { fixture } = scrubCapture(await makeCapture(passingTurns()), { expect: 'passed' });
    const page = (text: string) => ({ content: [{ type: 'text', text }], isError: false });
    const tool = (name: string, args: Record<string, unknown>, text: string) => ({ type: 'tool' as const, server: 'playwright', tool: name, args, result: page(text) });
    fixture.events = [tool('browser_snapshot', {}, 'Draft'), tool('browser_snapshot', {}, 'Draft'), tool('browser_navigate_back', {}, 'went back'), tool('browser_snapshot', {}, 'Order saved')];
    fixture.tools.playwright.push({ server: 'playwright', name: 'browser_navigate_back', description: 'back', inputSchema: { type: 'object' } });
    const shown: string[] = [];
    const turns = [call('playwright__browser_navigate_back', {}, 'k'), call('playwright__browser_snapshot', {}, 's'), call('playwright__browser_navigate_back', {}, 'k2'), call('playwright__browser_snapshot', {}, 's2'), call('finish_test', { outcome: 'blocked' }, 'f')];
    await replayFixture(fixture, {
      llm: { name: 'x', async complete(req) { shown.push(...req.messages.filter((m) => m.role === 'tool').map((m) => m.content)); return turns.shift() ?? call('finish_test', { outcome: 'blocked' }); } },
    });
    assert.match(shown.join('\n'), /Order saved/);
    assert.doesNotMatch(shown.join('\n'), /Draft/);
  });

  it('finds the recorded call on the same target when the model describes it in other words', async () => {
    const { fixture } = scrubCapture(await makeCapture(passingTurns()), { expect: 'passed' });
    const hover = (target: string, element: string, text: string) => ({ type: 'tool' as const, server: 'playwright', tool: 'browser_hover', args: { target, element }, result: { content: [{ type: 'text', text }], isError: false } });
    fixture.events = [hover('e1', 'Lines tab', 'Lines shown'), hover('e2', 'Vendor tab', 'Vendor shown'), hover('e2', 'Vendor', 'Vendor shown later')];
    fixture.tools.playwright.push({ server: 'playwright', name: 'browser_hover', description: 'hover', inputSchema: { type: 'object' } });
    const shown: string[] = [];
    const turns = [call('playwright__browser_hover', { target: 'e2', element: 'The Vendor tab of the order' }, 'c'), call('playwright__browser_hover', { target: 'e2', element: 'Vendor tab' }, 'd'), call('finish_test', { outcome: 'blocked' }, 'f')];
    await replayFixture(fixture, {
      llm: { name: 'x', async complete(req) { shown.push(...req.messages.filter((m) => m.role === 'tool').map((m) => m.content)); return turns.shift() ?? call('finish_test', { outcome: 'blocked' }); } },
    });
    assert.match(shown.join('\n'), /Vendor shown$/m);
    assert.match(shown.join('\n'), /Vendor shown later/);
  });

  it('keeps the recorded answer of a later call when an extra call takes the closest one', async () => {
    const { fixture } = scrubCapture(await makeCapture(passingTurns()), { expect: 'passed' });
    const hover = (target: string, text: string) => ({ type: 'tool' as const, server: 'playwright', tool: 'browser_hover', args: { target }, result: { content: [{ type: 'text', text }], isError: false } });
    fixture.events = [hover('e1', 'Lines shown'), hover('e2', 'Vendor shown')];
    fixture.tools.playwright.push({ server: 'playwright', name: 'browser_hover', description: 'hover', inputSchema: { type: 'object' } });
    const shown: string[] = [];
    const turns = [...['e9', 'e1', 'e2'].map((target) => call('playwright__browser_hover', { target }, target)), call('finish_test', { outcome: 'blocked' }, 'f')];
    const r = await replayFixture(fixture, {
      llm: { name: 'x', async complete(req) { shown.splice(0, shown.length, ...req.messages.filter((m) => m.role === 'tool').map((m) => m.content)); return turns.shift() ?? call('finish_test', { outcome: 'blocked' }); } },
    });
    assert.match(shown[1], /Lines shown/);
    assert.match(shown[2], /Vendor shown/);
    assert.equal(r.divergences.length, 1);
  });

  it('keeps the scrubbed run replayable: the recorded calls still match', async () => {
    const { fixture } = scrubCapture(await makeCapture(passingTurns()), { expect: 'passed' });
    const r = await replayFixture(fixture);
    assert.equal(r.verdict?.outcome, 'passed');
    assert.deepEqual(r.divergences, []);
  });

  it('does not replace inside longer words, and leaves listed words alone', async () => {
    const capture = await makeCapture(passingTurns(), 'Acme Widgets and ACMEX and SO-551200');
    const { fixture, report } = scrubCapture(capture, { expect: 'passed', keep: ['SO-55120'] });
    const json = JSON.stringify(fixture);
    assert.match(json, /ACMEX/);
    assert.match(json, /SO-551200/);
    assert.match(json, /order SO-55120 for/);
    assert.deepEqual(report.leaks, []);
  });

  it('replaces a secret that appears JSON-escaped', () => {
    const secret = 'pa"ss\\word';
    const escaped = JSON.stringify(secret).slice(1, -1);
    const capture = {
      kind: 'capture', version: 1, capturedAt: '2026-12-19T00:00:00.000Z', testCase: { id: 'X', source: 'local', title: 't', steps: [] }, config: {}, mcpServers: [], tools: {},
      events: [{ type: 'tool', server: 'playwright', tool: 'browser_run_code', args: { code: `type("${escaped}")` }, result: { content: secret, isError: false } }],
      observed: { outcome: 'passed', steps: [] }, context: {},
    } as unknown as Capture;
    const { fixture, report } = scrubCapture(capture, { expect: 'passed', secrets: [secret] });
    const text = stringsIn(fixture).join('\n');
    assert.equal(text.includes(escaped), false);
    assert.equal(text.includes(secret), false);
    assert.deepEqual(report.leaks, []);
  });

  it('scrubs a wildcard allowed host and the hosts under it the same way, so they still match', async () => {
    const { hostMatches } = await import('../d365fo/environment.js');
    const capture = {
      kind: 'capture', version: 1, capturedAt: '2026-12-19T00:00:00.000Z', testCase: { id: 'X', source: 'local', title: 't', steps: [] },
      config: { AGENT_ALLOWED_HOSTS: ['*.contoso.com'] }, mcpServers: [], tools: {},
      events: [{ type: 'tool', server: 'playwright', tool: 'browser_navigate', args: { url: 'https://portal.contoso.com/home' }, result: { content: 'ok', isError: false } }],
      observed: { outcome: 'passed', steps: [] }, context: { allowedHosts: ['*.contoso.com'] },
    } as unknown as Capture;
    const { fixture, report } = scrubCapture(capture, { expect: 'passed' });
    const [pattern] = fixture.config.AGENT_ALLOWED_HOSTS ?? [];
    const url = String((fixture.events[0] as unknown as { args: { url: string } }).args.url);
    assert.equal(pattern, '*.allowed-1.example.com');
    assert.equal(url, 'https://portal.allowed-1.example.com/home');
    assert.equal(hostMatches(new URL(url).hostname, pattern), true);
    assert.deepEqual(report.leaks, []);
  });

  it('replaces test data and listed terms that appear JSON-escaped', () => {
    const name = 'Customer "Private"';
    const escaped = JSON.stringify(name).slice(1, -1);
    const capture = {
      kind: 'capture', version: 1, capturedAt: '2026-12-19T00:00:00.000Z', mcpServers: [], tools: {}, config: {},
      testCase: { id: 'X', source: 'local', title: 't', steps: [], parameterData: [{ names: ['Name'], rows: [{ Name: name }] }] },
      events: [{ type: 'tool', server: 'playwright', tool: 'browser_run_code', args: { code: `fill("${escaped}"); find("Back\\slash Ltd")` }, result: { content: JSON.stringify({ name }), isError: false } }],
      observed: { outcome: 'passed', steps: [] }, context: {},
    } as unknown as Capture;
    const { fixture, report } = scrubCapture(capture, { expect: 'passed', terms: [{ term: 'Back\\slash Ltd', replacement: 'Company B' }] });
    const text = stringsIn(fixture).join('\n');
    for (const leftover of ['Private', 'Back']) assert.equal(text.includes(leftover), false, leftover);
    assert.match(text, /fill\("Value1"\); find\("Company B"\)/);
    assert.deepEqual(report.leaks, []);
  });

  it('replaces URL-encoded names, such as the project in a work-item link', () => {
    const capture = {
      kind: 'capture', version: 1, capturedAt: '2026-12-19T00:00:00.000Z', mcpServers: [], tools: {}, config: {}, events: [],
      testCase: { id: 'X', source: 'devops', title: 't', steps: [], url: 'https://dev.azure.com/acme-org/Private%20Project/_workitems/edit/7' },
      observed: { outcome: 'passed', steps: [] }, context: { azdoOrgUrl: 'https://dev.azure.com/acme-org', azdoProject: 'Private Project' },
    } as unknown as Capture;
    const { fixture, report } = scrubCapture(capture, { expect: 'passed' });
    assert.equal(fixture.testCase.url, 'https://dev.azure.com/example-org/Example%20Project/_workitems/edit/7');
    assert.deepEqual(report.leaks, []);
  });

  it('replaces a name right after a URL escape, such as the F&O host in a sign-in link', () => {
    const capture = {
      kind: 'capture', version: 1, capturedAt: '2026-12-19T00:00:00.000Z', testCase: { id: 'X', source: 'local', title: 't', steps: [] }, config: {}, mcpServers: [], tools: {},
      events: [{ type: 'tool', server: 'playwright', tool: 'browser_snapshot', args: {}, result: { content: 'https://login.example.com/?wreply=https%3A%2F%2Fprivate-uat.sandbox.operations.dynamics.com%2F', isError: false } }],
      observed: { outcome: 'passed', steps: [] }, context: { d365BaseUrl: 'https://private-uat.sandbox.operations.dynamics.com' },
    } as unknown as Capture;
    const { fixture, report } = scrubCapture(capture, { expect: 'passed' });
    assert.match(stringsIn(fixture).join('\n'), /https%3A%2F%2Ffno-env\.sandbox\.operations\.dynamics\.com%2F/);
    assert.deepEqual(report.leaks, []);
  });

  it('starts the replayed time budget after tool discovery, as the run did', async () => {
    const turns = [call('playwright__browser_snapshot', {}, 'a'), call('report_step', { index: 1, status: 'passed', verified: true, observed: 'It shows "Saved"' }, 'b'), call('finish_test', { outcome: 'passed' }, 'c')];
    let now = 0;
    const recorder = new EvalRecorder(() => now);
    const llm = recorder.llm({ name: 'x', async complete() { now += 1000; return turns.shift() ?? call('finish_test', { outcome: 'blocked' }); } });
    const mcp = recorder.mcp({
      async listTools() { now += 20000; return [{ server: 'playwright', name: 'browser_snapshot', description: 's', inputSchema: { type: 'object' } }]; },
      async callTool() { now += 1000; return { content: 'Saved', isError: false }; },
    });
    const dir = await tmp();
    const cfg = baseCfg(dir, { AGENT_TEST_TIMEOUT_MS: 10000 });
    const tc = { id: 'T', source: 'local' as const, title: 't', steps: [{ index: 1, action: 'Save', expected: 'Saved' }] };
    const { AgentOrchestrator } = await import('../agent/orchestrator.js');
    const result = await new AgentOrchestrator({ cfg, llm, mcp, mcpServers: ['playwright'], clock: () => now }).runTestCase(tc);
    assert.equal(result.outcome, 'passed');
    const { fixture } = scrubCapture(await recorder.capture(tc, result, cfg, ['playwright']), { expect: 'passed' });
    const r = await replayFixture(fixture);
    assert.equal(r.verdict?.outcome, 'passed');
    assert.deepEqual(r.divergences, []);
  });

  it('replaces listed terms in data row keys too, such as a parameter or OData field name', () => {
    const capture = {
      kind: 'capture', version: 1, capturedAt: '2026-12-19T00:00:00.000Z', mcpServers: [], tools: {}, config: {},
      testCase: { id: 'X', source: 'local', title: 't', steps: [], parameterData: [{ names: ['PrivateCustomer'], rows: [{ PrivateCustomer: 'C-1' }] }] },
      events: [{ type: 'odata', query: { entity: 'Customers', select: 'PrivateCustomer' }, result: { entity: 'Customers', count: 1, rows: [{ PrivateCustomer: 'C-1', id: 7 }] } }],
      observed: { outcome: 'passed', steps: [] }, context: {},
    } as unknown as Capture;
    const { fixture, report } = scrubCapture(capture, { expect: 'passed', terms: [{ term: 'PrivateCustomer', replacement: 'Customer' }, { term: 'id' }] });
    const odata = fixture.events[0] as unknown as { query: { select: string }; result: { rows: Array<Record<string, unknown>> } };
    assert.deepEqual(fixture.testCase.parameterData?.[0], { names: ['Customer'], rows: [{ Customer: 'Value1' }] });
    assert.equal(odata.query.select, 'Customer');
    // Only data rows have their keys replaced: the fixture's own fields (`id` here) stay.
    assert.deepEqual(odata.result.rows, [{ Customer: 'Value1', Term2: 7 }]);
    assert.equal(fixture.testCase.id, 'X');
    assert.deepEqual(report.leaks, []);
  });

  it('replaces the name of an own Azure DevOps server, in full and on its own', () => {
    const capture = {
      kind: 'capture', version: 1, capturedAt: '2026-12-19T00:00:00.000Z', mcpServers: [], tools: {}, config: {},
      testCase: { id: '7', title: 'Case', steps: [{ index: 1, action: 'Open https://privsrv.corp-private.local:8443/tfs/PrivateColl/_workitems/edit/7 on PRIVSRV' }] },
      events: [], observed: { outcome: 'passed', steps: [] },
      context: { azdoOrgUrl: 'https://privsrv.corp-private.local:8443/tfs/PrivateColl', azdoProject: 'Private Project' },
    } as unknown as Capture;
    const { fixture, report } = scrubCapture(capture, { expect: 'passed' });
    assert.equal(fixture.testCase.steps[0].action, 'Open https://devops.example.com:8443/tfs/example-org/_workitems/edit/7 on devops-server');
    assert.deepEqual(report.leaks, []);
  });

  it('finds the F&O host and Azure DevOps organization when they are set without https://', () => {
    const capture = {
      kind: 'capture', version: 1, capturedAt: '2026-12-19T00:00:00.000Z', mcpServers: [], tools: {},
      config: { D365_BASE_URL: 'private-uat.sandbox.operations.dynamics.com' },
      testCase: { id: 'X', source: 'local', title: 't', steps: [] },
      events: [{ type: 'tool', server: 'playwright', tool: 'browser_navigate', args: { url: 'https://private-uat.sandbox.operations.dynamics.com/?cmp=CO01' }, result: { content: 'private-uat, private-org', isError: false } }],
      observed: { outcome: 'passed', steps: [] }, context: { d365BaseUrl: 'private-uat.sandbox.operations.dynamics.com', azdoOrgUrl: 'dev.azure.com/private-org' },
    } as unknown as Capture;
    const { fixture, report } = scrubCapture(capture, { expect: 'passed' });
    const text = stringsIn(fixture).join('\n');
    for (const leftover of ['private-uat', 'private-org']) assert.equal(text.includes(leftover), false, leftover);
    assert.equal(fixture.config.D365_BASE_URL, 'fno-env.sandbox.operations.dynamics.com');
    assert.deepEqual(report.leaks, []);
  });

  it('keeps an unfilled value a placeholder, replacing only the words around it', async () => {
    const { findPlaceholders } = await import('../agent/preflight.js');
    const steps = (vendor: string) => [{ index: 1, action: `Select vendor ${vendor}`, expected: 'Selected' }];
    const capture = {
      kind: 'capture', version: 1, capturedAt: '2026-12-19T00:00:00.000Z', mcpServers: [], tools: {}, config: {}, events: [],
      testCase: {
        id: 'X', source: 'local', title: 't', steps: [...steps('TBC'), { index: 2, action: 'Group TBC - confirm Fabrikam group', expected: 'Set' }],
        parameterData: [{ names: ['Vendor', 'Group'], rows: [{ Vendor: 'TBC', Group: 'TBC - confirm Fabrikam group' }] }],
      },
      observed: { outcome: 'blocked', steps: [] }, context: {},
    } as unknown as Capture;
    const { fixture, report } = scrubCapture(capture, { expect: 'blocked' });
    assert.deepEqual(fixture.testCase.parameterData?.[0].rows, [{ Vendor: 'TBC', Group: 'TBC - Value1' }]);
    assert.deepEqual(findPlaceholders(fixture.testCase).map((p) => p.text), ['TBC', 'TBC - Value1']);
    assert.deepEqual(report.leaks, []);
  });

  it('reads terms files', () => {
    assert.deepEqual(parseTerms('# customers\nContoso Ltd => Customer A\n\nFabrikam\n'), [{ term: 'Contoso Ltd', replacement: 'Customer A' }, { term: 'Fabrikam' }]);
  });

  it('scrubFile writes the fixture, and refuses a bad verdict or a file that is not a capture', async () => {
    const dir = await tmp();
    const input = join(dir, 'raw.json');
    await writeFile(input, JSON.stringify(await makeCapture(passingTurns())));
    const { file } = await scrubFile(input, { expect: 'PASSED', out: join(dir, 'fx'), id: 'sales order', cfg: { D365_PASSWORD: 'S3cret-Pass!' } as Partial<AppConfig> });
    assert.equal(file, join(dir, 'fx', 'sales-order.json'));
    const [loaded] = await loadFixtures(join(dir, 'fx'));
    assert.equal(loaded.fixture?.expected.outcome, 'passed');
    await assert.rejects(scrubFile(input, { expect: 'passed', out: join(dir, 'fx'), id: 'sales order' }), /already exists.*--force/);
    await scrubFile(input, { expect: 'failed', out: join(dir, 'fx'), id: 'sales order', force: true });
    const { file: named } = await scrubFile(input, { expect: 'passed', out: join(dir, 'fx') });
    assert.match(named, /SO-1-\d{14}\.json$/);
    await assert.rejects(scrubFile(input, { expect: 'green' }), /--expect takes/);
    await assert.rejects(scrubFile(file, { expect: 'passed' }), /not a capture/);
    assert.deepEqual(secretValues({ D365_PASSWORD: 'p', ANTHROPIC_API_KEY: 'k', D365_COMPANY: 'USMF' } as Partial<AppConfig>).sort(), ['k', 'p']);
  });
});

describe('replay', () => {
  async function fixture(): Promise<Fixture> {
    return scrubCapture(await makeCapture(passingTurns()), { expect: 'passed' }).fixture;
  }

  it('reports a verdict that no longer matches the confirmed one', async () => {
    const dir = await tmp();
    const f = await fixture();
    await writeFile(join(dir, 'a.json'), JSON.stringify({ ...f, expected: { outcome: 'failed' } }));
    await writeFile(join(dir, 'b.json'), '{"kind":"capture"}');
    const report = await runEval(dir);
    assert.equal(report.correct, 0);
    assert.equal(report.falsePasses, 1);
    assert.match(report.unusable[0].problem, /eval-scrub/);
    assert.equal(evalFailed(report), true);
  });

  it('reports a run that calls the browser differently from the recording', async () => {
    const f = await fixture();
    const changed = structuredClone(f);
    for (const e of changed.events) if (e.type === 'model' && e.response?.toolCalls[0]?.name === 'playwright__browser_snapshot') e.response.toolCalls[0].arguments = { target: 'x' };
    // The page is not read, so the pass is refused and the run asks once more before it ends.
    changed.events.push(structuredClone(changed.events.at(-1)!));
    const r = await replayFixture(changed);
    assert.match(r.divergences.join('\n'), /browser_snapshot was called with \{"target":"x"\}/);
    assert.match(r.divergences.join('\n'), /recorded browser call\(s\) were not made/);
  });

  it('reports calls made out of the recorded order', async () => {
    const f = await fixture();
    const tool = f.events.findIndex((e) => e.type === 'tool');
    const moved = [...f.events.slice(0, tool), ...f.events.slice(tool + 1), f.events[tool]];
    const r = await replayFixture({ ...f, events: moved });
    assert.match(r.divergences.join('\n'), /browser_snapshot \{\} came before model answer report_step, against the recorded order/);
  });

  it('reports a run that needs more model answers than were recorded', async () => {
    const f = await fixture();
    const r = await replayFixture({ ...f, events: f.events.filter((e) => !(e.type === 'model' && e.response?.toolCalls[0]?.name === 'finish_test')) });
    assert.match(r.divergences.join('\n'), /asked the model more often than recorded/);
    assert.match(r.error ?? r.verdict?.outcome ?? '', /no recorded model answer|blocked/);
  });

  it('with a model, serves the closest recorded page and fails only on a false pass', async () => {
    const f = await fixture();
    const turns = [call('playwright__browser_snapshot', { depth: 2 }, 'a'), call('report_step', { index: 1, status: 'passed', verified: true, observed: 'It shows "Saved"' }, 'b'), call('finish_test', { outcome: 'passed' }, 'c')];
    const llm = { name: 'model', async complete() { return turns.shift() ?? call('finish_test', { outcome: 'blocked' }); } };
    const r = await replayFixture(f, { llm, llmConfig: { LLM_MODEL: 'claude-opus-5-5' } });
    assert.equal(r.verdict?.outcome, 'passed');
    const dir = await tmp();
    await writeFile(join(dir, 'a.json'), JSON.stringify({ ...f, expected: { outcome: 'blocked' } }));
    const blocked = await runEval(dir, { llm: { name: 'm', async complete() { return call('finish_test', { outcome: 'blocked' }); } } });
    assert.equal(blocked.mode, 'model');
    assert.equal(blocked.correct, 1);
    assert.equal(evalFailed(blocked), false);
  });
});

describe('judging step by step', () => {
  const twoReports = () => [
    call('playwright__browser_snapshot', {}, 's1'),
    call('report_step', { index: 1, status: 'failed', observed: 'an earlier answer the model must not see' }, 'r1'),
    call('report_step', { index: 1, status: 'passed', verified: true, observed: 'Order SO-55120 saved for Acme Widgets' }, 'r2'),
    call('finish_test', { outcome: 'passed' }, 'f'),
  ];
  const fixtureOf = async () => scrubCapture(await makeCapture(twoReports(), 'Saved order'), { expect: 'passed' }).fixture;

  it('asks for the verdict at the first report, with the pages read and without any recorded verdict', async () => {
    const f = await fixtureOf();
    const { checks, problems } = await stepChecks(f);
    assert.deepEqual(problems, []);
    assert.deepEqual(checks.map((c) => [c.id, c.step, c.expected]), [[`${f.id}#step1`, 1, 'passed']]);
    const { messages, system, tools } = checks[0].request;
    const sent = JSON.stringify(messages);
    assert.match(sent, /Saved order/);
    assert.doesNotMatch(sent, /an earlier answer/);
    assert.match(messages.at(-1)!.content, /Judge step 1 now/);
    assert.ok(system && tools?.some((t) => t.name === 'report_step'));
  });

  it('sends no signed reasoning and no cancelled signal', async () => {
    const f = await fixtureOf();
    for (const e of f.events) if (e.type === 'model' && e.response) e.response.providerContent = [{ type: 'thinking', thinking: 'x', signature: 'y' }];
    const [check] = (await stepChecks(f)).checks;
    assert.ok(check.request.messages.some((m) => m.role === 'assistant'));
    assert.ok(check.request.messages.every((m) => m.providerContent === undefined));
    assert.equal(check.request.signal, undefined);
  });

  it('keeps a recorded model error in its place, so later answers still meet their own request', async () => {
    const f = await fixtureOf();
    // The call that sizes the budget failed, and the run went on with the default budget.
    f.config.AGENT_AUTO_BUDGET = true;
    f.events.unshift({ type: 'model', error: { name: 'Error', message: 'overloaded', status: 529 } });
    const { checks, problems } = await stepChecks(f);
    assert.deepEqual(problems, []);
    const asked = checks[0].request.messages.flatMap((m) => m.toolCalls ?? []).map((c) => c.name);
    assert.deepEqual(asked, ['playwright__browser_snapshot'], 'the reading before the report is there, and the failed call is not');
  });

  it('shows each turn its own recorded pages, though an earlier call is not in the recording', async () => {
    const f = await fixtureOf();
    const page = (text: string) => ({ type: 'tool' as const, server: 'playwright', tool: 'browser_snapshot', args: {}, result: { content: [{ type: 'text', text }], isError: false } });
    const model = (response: LlmCompleteResponse) => ({ type: 'model' as const, response });
    const look = (id: string, args = {}) => model(call('playwright__browser_snapshot', args, id));
    f.testCase.steps.push({ index: 2, action: 'Post it', expected: 'Posted' });
    // The run that was recorded read no page in its first turn: its build answered that call itself.
    f.events = [
      look('a', { target: 'e1' }), look('b'), page('Order form open'),
      model(call('report_step', { index: 1, status: 'passed', verified: true, observed: 'form' }, 'r1')),
      look('c'), page('Order posted'), look('d', { target: 'e9' }),
      model(call('report_step', { index: 2, status: 'passed', verified: true, observed: 'posted' }, 'r2')),
      model(call('finish_test', { outcome: 'passed' }, 'f')),
      model(call('finish_test', { outcome: 'passed' }, 'f2')),
    ];
    const { checks, problems, divergences } = await stepChecks(f);
    assert.deepEqual(problems, []);
    const read = checks.map((c) => c.request.messages.filter((m) => m.role === 'tool').map((m) => m.content).join('\n'));
    assert.match(read[0], /Order form open/);
    assert.doesNotMatch(read[0], /Order posted/, 'step 1 must not see the page of step 2');
    assert.match(read[1], /Order posted/);
    assert.equal(read[1].match(/Order posted/g)?.length, 1, 'a call that was not recorded gets no answer of an earlier turn');
    assert.deepEqual(divergences.map((d) => d.match(/target":"(\w+)/)?.[1]), ['e1', 'e9']);
  });

  it('does not answer a call with a page of an earlier turn, even for the same call', async () => {
    const f = await fixtureOf();
    const look = (id: string, element: string) => ({ type: 'model' as const, response: call('playwright__browser_snapshot', { element }, id) });
    // The second turn asks for the same page in other words, and the recording has no answer for that.
    f.events = [
      look('a', 'the form'),
      { type: 'tool', server: 'playwright', tool: 'browser_snapshot', args: { element: 'the form' }, result: { content: [{ type: 'text', text: 'Order form open' }], isError: false } },
      look('b', 'the order form'),
      { type: 'model', response: call('report_step', { index: 1, status: 'passed', verified: true, observed: 'form' }, 'r1') },
      { type: 'model', response: call('finish_test', { outcome: 'passed' }, 'f') },
      { type: 'model', response: call('finish_test', { outcome: 'passed' }, 'f2') },
    ];
    const { checks, divergences } = await stepChecks(f);
    const read = checks[0].request.messages.filter((m) => m.role === 'tool').map((m) => m.content);
    assert.match(read[0], /Order form open/);
    assert.match(read[1], /is not in the recording/);
    assert.equal(divergences.length, 1);
  });

  it('uses only confirmed steps, and names one that was never reported', async () => {
    const f = await fixtureOf();
    f.testCase.steps.push({ index: 2, action: 'Post it', expected: 'Posted' });
    assert.deepEqual(confirmedSteps(f), [[1, 'passed'], [2, 'passed']]);
    assert.match((await stepChecks(f)).problems.join(), /step 2 has no recorded report/);
    f.expected = { outcome: 'failed' };
    assert.deepEqual(confirmedSteps(f), []);
    f.expected.steps = [[1, 'failed']];
    assert.equal(fixtureProblem(f), undefined);
    assert.deepEqual((await stepChecks(f)).checks.map((c) => c.expected), ['failed']);
    f.expected.steps = [[7, 'failed']];
    assert.match(fixtureProblem(f) ?? '', /expected.steps/);
  });

  it('reads the verdict from either reporting tool, and none when the step was not judged', async () => {
    const [check] = (await stepChecks(await fixtureOf())).checks;
    const judge = (res: LlmCompleteResponse) => judgeStep(check, { name: 'x', complete: async () => res });
    assert.deepEqual(await judge(call('report_step', { index: 1, status: 'failed', observed: 'Draft' })), { status: 'failed', verified: false, observed: 'Draft' });
    assert.equal((await judge(call('report_steps', { steps: [{ index: 1, status: 'blocked' }] }))).status, 'blocked');
    assert.equal((await judge(call('report_step', { index: 1, status: ' Pass ' }))).status, 'passed', 'the wordings the agent accepts count');
    assert.deepEqual(await judge(call('report_step', { index: 2, status: 'passed' })), {});
    assert.deepEqual(await judge(call('playwright__browser_snapshot', {})), {});
  });
});
