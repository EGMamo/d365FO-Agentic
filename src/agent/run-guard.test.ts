import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { AgentOrchestrator } from './orchestrator.js';
import { AttemptGuard, destructiveClick, consentAsked, detectAuthProblem, detectUnreachable, nextBrowserFinds, nextBrowserSnapshots, nextDataLookups, normalizeTarget, type DataLookupState } from './run-guard.js';
import type { AppConfig } from '../config/index.js';
import type { LlmCompleteResponse } from '../llm/types.js';
import type { TestCase } from '../testing/types.js';

describe('consentAsked', () => {
  const on = (url: string, text: string) => `### Page\n- Page URL: ${url}\n- Page Title: Sign in\n- heading "${text}"`;
  it('recognises a permission request on a Microsoft sign-in page only', () => {
    for (const text of ['Permissions requested', 'Need admin approval', 'Contoso App wants to access your account', 'This app would like to:']) {
      assert.equal(consentAsked(on('https://login.microsoftonline.com/common/login', text))?.kind, 'consent', text);
    }
    assert.equal(consentAsked(on('https://x.sandbox.operations.dynamics.com/', 'Permissions requested')), undefined);
    assert.equal(consentAsked(on('https://login.microsoftonline.com/common/login', 'Enter password')), undefined);
  });
});

describe('detection helpers', () => {
  it('spots MFA and refused credentials, not ordinary pages', () => {
    assert.equal(detectAuthProblem('Approve sign in request\nOpen your Authenticator app')?.kind, 'mfa');
    assert.equal(detectAuthProblem('AADSTS50126: Error validating credentials')?.kind, 'credentials');
    assert.equal(detectAuthProblem('Your account or password is incorrect.')?.kind, 'credentials');
    assert.equal(detectAuthProblem('### Page state\n- heading "Vendors"'), undefined);
  });

  it('spots a navigation to a missing page', () => {
    assert.ok(detectUnreachable('HTTP ERROR 404', false));
    assert.ok(detectUnreachable('net::ERR_NAME_NOT_RESOLVED', false));
    assert.ok(detectUnreachable('anything', true));
    assert.ok(!detectUnreachable('### Page state - heading "All vendors"', false));
  });

  it('treats a hash or trailing slash as the same target', () => {
    assert.equal(normalizeTarget('https://X.example/a/?mi=1#top'), normalizeTarget('https://x.example/a?mi=1'));
    assert.notEqual(normalizeTarget('https://x.example/?mi=1'), normalizeTarget('https://x.example/?mi=2'));
  });

  it('flags only destructive clicks', () => {
    assert.ok(destructiveClick('browser_click', { element: 'Delete line' }));
    assert.equal(destructiveClick('browser_click', { element: 'New' }), undefined);
    assert.equal(destructiveClick('browser_type', { element: 'Delete' }), undefined);
  });
});

describe('AttemptGuard', () => {
  it('stops on the time budget', () => {
    let t = 0;
    const g = new AttemptGuard({ AGENT_TEST_TIMEOUT_MS: 1000 }, () => t);
    assert.equal(g.checkBudgets(), undefined);
    t = 1500;
    assert.equal(g.checkBudgets()?.reason, 'timeout');
  });

  it('holds the same row query in a step, and a different question or a new step still runs', () => {
    let state: DataLookupState = { step: undefined, seen: [] };
    const same = { entity: 'VendorsV2', company: 'USMF', filter: "Name eq 'A' and Group eq '10'", select: 'B,A', top: 5, orderby: 'Name' };
    const reordered = { entity: 'VendorsV2', company: 'usmf', filter: "Group eq '10' AND Name eq 'A'", select: 'A,B', top: 25 };
    for (const name of ['d365__data_find_entity_type', 'd365__data_get_entity_metadata']) {
      const step = nextDataLookups(state, name, {}, 1);
      state = step.state;
      assert.equal(step.hold, false);
    }
    const first = nextDataLookups(state, 'd365_odata_query', same, 1);
    state = first.state;
    assert.equal(first.hold, false);
    const again = nextDataLookups(state, 'd365_odata_query', reordered, 1);
    assert.equal(again.hold, 'same');
    const snapshot = nextDataLookups(state, 'playwright__browser_snapshot', {}, 1);
    assert.equal(snapshot.hold, false);
    assert.equal(snapshot.state.seen.length, 1, 'a snapshot does not clear the query');
    const other = nextDataLookups(state, 'd365_odata_query', { entity: 'VendorsV2', company: 'USMF', filter: "Name eq 'B'" }, 1);
    state = other.state;
    assert.equal(other.hold, false);
    const sql = nextDataLookups(state, 'd365__data_find_entities_sql', { sqlExpression: 'SELECT b, a FROM T', companyId: 'USMF' }, 1);
    state = sql.state;
    assert.equal(sql.hold, false);
    const sqlAgain = nextDataLookups(state, 'd365__data_find_entities_sql', { sqlExpression: 'select a, b from T', companyId: 'USMF' }, 1);
    assert.equal(sqlAgain.hold, 'same');
    const nextStep = nextDataLookups(state, 'd365_odata_query', same, 2);
    assert.equal(nextStep.hold, false);
    assert.deepEqual(nextStep.state.seen.length, 1);
    let capped: DataLookupState = { step: 3, seen: [] };
    for (const filter of ['A', 'B', 'C']) {
      const step = nextDataLookups(capped, 'd365_odata_query', { entity: 'E', filter, company: 'C' }, 3);
      capped = step.state;
      assert.equal(step.hold, false);
    }
    const fourth = nextDataLookups(capped, 'd365_odata_query', { entity: 'E', filter: 'D', company: 'C' }, 3);
    assert.equal(fourth.hold, false);
    const otherEntity = nextDataLookups(fourth.state, 'd365_odata_query', { entity: 'Other', company: 'C' }, 3);
    assert.equal(otherEntity.hold, false);
    assert.equal(nextDataLookups(otherEntity.state, 'd365_odata_query', { entity: 'E', filter: 'A', company: 'C' }, 3).hold, 'same');
  });

  it('holds the same browser find in a step, and a different find or a new step still runs', () => {
    let state: DataLookupState = { step: undefined, seen: [] };
    const first = nextBrowserFinds(state, 'playwright__browser_find', { text: 'Open record' }, 1);
    state = first.state;
    assert.equal(first.hold, false);
    const again = nextBrowserFinds(state, 'browser_find', { text: '  open   record ' }, 1);
    assert.equal(again.hold, 'same');
    const other = nextBrowserFinds(state, 'playwright__browser_find', { regex: '/record/i' }, 1);
    state = other.state;
    assert.equal(other.hold, false);
    const snapshot = nextBrowserFinds(state, 'playwright__browser_snapshot', {}, 1);
    assert.equal(snapshot.hold, false);
    assert.equal(snapshot.state.seen.length, 2);
    const nextStep = nextBrowserFinds(state, 'playwright__browser_find', { text: 'Open record' }, 2);
    assert.equal(nextStep.hold, false);
  });

  it('holds the same browser snapshot in a step, and a different snapshot or a new step still runs', () => {
    let state: DataLookupState = { step: undefined, seen: [] };
    const first = nextBrowserSnapshots(state, 'playwright__browser_snapshot', {}, 1);
    state = first.state;
    assert.equal(first.hold, false);
    const click = nextBrowserSnapshots(state, 'playwright__browser_click', { target: 'e1' }, 1);
    state = click.state;
    assert.equal(click.hold, false);
    const again = nextBrowserSnapshots(state, 'browser_snapshot', {}, 1);
    assert.equal(again.hold, 'same');
    const other = nextBrowserSnapshots(state, 'playwright__browser_snapshot', { depth: 2 }, 1);
    state = other.state;
    assert.equal(other.hold, false);
    const nextStep = nextBrowserSnapshots(state, 'playwright__browser_snapshot', {}, 2);
    assert.equal(nextStep.hold, false);
  });

  it('stops on the token budget, and a limit of 0 disables it', () => {
    const g = new AttemptGuard({ AGENT_MAX_TOKENS_PER_TEST: 100 });
    g.recordUsage({ inputTokens: 80, outputTokens: 30 });
    assert.equal(g.checkBudgets()?.reason, 'budget');
    const cached = new AttemptGuard({ AGENT_MAX_TOKENS_PER_TEST: 200 });
    cached.recordUsage({ inputTokens: 5000, outputTokens: 20, cacheReadTokens: 4900 });
    assert.equal(cached.checkBudgets(), undefined, 'a resent prompt is not counted again');
    // Claude format: counted as the baselines were measured, input_tokens minus cache reads, so 500 here.
    const claude = new AttemptGuard({ AGENT_MAX_TOKENS_PER_TEST: 501 });
    claude.recordUsage({ inputTokens: 2000, outputTokens: 500, cacheReadTokens: 80000, cacheWriteTokens: 3000 });
    assert.equal(claude.checkBudgets(), undefined);
    // OpenAI-compatible format: inputTokens is already prompt_tokens minus cached_tokens.
    const gateway = new AttemptGuard({ AGENT_MAX_TOKENS_PER_TEST: 501, LLM_API_FORMAT: 'openai' });
    gateway.recordUsage({ inputTokens: 100, outputTokens: 500, cacheReadTokens: 4900 });
    assert.equal(gateway.checkBudgets()?.reason, 'budget');
    const off = new AttemptGuard({ AGENT_MAX_TOKENS_PER_TEST: 0 });
    off.recordUsage({ inputTokens: 1e9 });
    assert.equal(off.checkBudgets(), undefined);
  });

  it('counts consecutive errors and resets on success', () => {
    const g = new AttemptGuard({ AGENT_MAX_CONSECUTIVE_ERRORS: 3 });
    assert.equal(g.recordToolResult(true), undefined);
    assert.equal(g.recordToolResult(true), undefined);
    assert.equal(g.recordToolResult(false), undefined);
    assert.equal(g.recordToolResult(true), undefined);
    assert.equal(g.recordToolResult(true), undefined);
    assert.equal(g.recordToolResult(true)?.reason, 'errors');
  });

  it('remembers a missing target and stops after enough different ones', () => {
    const g = new AttemptGuard({ AGENT_MAX_UNREACHABLE_TARGETS: 2 });
    assert.equal(g.recordUnreachable('https://x.example/a', '404'), undefined);
    assert.match(g.previouslyFailed('https://x.example/a#h') ?? '', /already tried/);
    assert.equal(g.previouslyFailed('https://x.example/b'), undefined);
    assert.equal(g.recordUnreachable('https://x.example/b', '404')?.retryable, false);
  });

  it('can be told to ignore auth problems', () => {
    const consent = { kind: 'consent' as const, evidence: 'Permissions requested' };
    assert.match(new AttemptGuard({ AGENT_STOP_ON_AUTH_FAILURE: false }).authStop(consent)?.message ?? '', /session-login/, 'granting an application access is never left to the agent');
    assert.equal(new AttemptGuard({}).authStop(consent)?.retryable, false);
    const p = { kind: 'mfa' as const, evidence: 'Enter code' };
    assert.equal(new AttemptGuard({}).authStop(p)?.retryable, false);
    assert.equal(new AttemptGuard({ AGENT_STOP_ON_AUTH_FAILURE: false }).authStop(p), undefined);
  });
});

const BASE = 'https://x.sandbox.operations.dynamics.com';
const tc: TestCase = { id: 'T1', source: 'local', title: 't', steps: [{ index: 1, action: 'Open' }, { index: 2, action: 'Next' }] };
const call = (name: string, args: Record<string, unknown>, id = name): LlmCompleteResponse => ({ text: '', stopReason: 'tool_use', toolCalls: [{ id, name, arguments: args }] });
const finish = (args: Record<string, unknown> = { outcome: 'passed' }) => call('finish_test', args, 'fin');

async function run(turns: LlmCompleteResponse[], pages: string[] = [], over: Partial<AppConfig> = {}) {
  let attempts = 0;
  const reached: Array<Record<string, unknown>> = [];
  const cfg = {
    LLM_PROVIDER: 'anthropic', AGENT_DRY_RUN: false, AGENT_VERBOSE: false, AGENT_MAX_STEPS: 40, D365_BASE_URL: BASE, D365_COMPANY: 'USMF', REPORT_DIR: await mkdtemp(join(tmpdir(), 'rg-')), AGENT_DISCARD_UNSAVED: false, ...over,
  } as AppConfig;
  const llm = { name: 'fake', async complete() { attempts++; return turns.shift() ?? finish({ outcome: 'blocked' }); } };
  const mcp = {
    async listTools() { return []; },
    async callTool(_s: string, _t: string, args: Record<string, unknown>) { reached.push(args); return { content: pages.shift() ?? 'page', isError: false }; },
  };
  const result = await new AgentOrchestrator({ cfg, llm, mcp, mcpServers: ['playwright'] } as never).runTestCase(tc);
  return { result, attempts: () => attempts, reached };
}

describe('orchestrator run limits', () => {
  it('does not retry a missing page and does not navigate to it twice', async () => {
    const url = `${BASE}/?mi=Nope`;
    const { result, reached } = await run(
      [call('playwright__browser_navigate', { url }, 'a'), call('playwright__browser_navigate', { url }, 'b'), call('report_step', { index: 1, status: 'blocked', cause: 'not_found' }), finish({ outcome: 'blocked', errorMessage: 'missing' })],
      ['HTTP ERROR 404 page not found'],
    );
    assert.equal(reached.length, 1, 'second navigation never reached the browser');
    assert.equal(result.attemptCount, 1, 'no reloop');
    assert.equal(result.outcome, 'blocked');
  });

  it('stops at MFA and skips the reloop', async () => {
    const { result, attempts } = await run([call('playwright__browser_navigate', { url: BASE }), finish()], ['Approve sign in request']);
    assert.equal(result.outcome, 'blocked');
    assert.match(result.errorMessage ?? '', /multi-factor/);
    assert.equal(result.attemptCount, 1);
    assert.equal(attempts(), 1);
  });

  it('refuses a destructive click unless allowed', async () => {
    const turns = () => [call('playwright__browser_click', { element: 'Delete', ref: 'e1' }), finish()];
    const blocked = await run(turns());
    assert.equal(blocked.reached.length, 0);
    assert.equal(blocked.result.policyBlocks?.length, 1);
    const allowed = await run(turns(), [], { AGENT_ALLOW_DESTRUCTIVE: true });
    assert.equal(allowed.reached.filter((a) => !('textGone' in a)).length, 1, 'the click reached the browser (the F&O busy wait after it is not counted)');
  });

  it('stops when the token budget is spent', async () => {
    const turn = { ...call('recall_values', {}), usage: { inputTokens: 600, outputTokens: 0 } };
    const { result } = await run([turn, { ...turn }, { ...turn }, finish()], [], { AGENT_MAX_TOKENS_PER_TEST: 1000 });
    assert.match(result.errorMessage ?? '', /token budget|budget of 1000/);
    assert.equal(result.attemptCount, 1);
  });

  it('stops after repeated failing tool calls', async () => {
    const bad = (i: number) => call('nonexistent_tool', { n: i }, `x${i}`);
    const { result } = await run(Array.from({ length: 10 }, (_, i) => bad(i)), [], { AGENT_MAX_CONSECUTIVE_ERRORS: 3 });
    assert.match(result.errorMessage ?? '', /3 tool calls in a row failed/);
  });
});
