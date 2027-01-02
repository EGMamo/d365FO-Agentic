import assert from 'node:assert/strict';
import { mkdir, mkdtemp, open, readFile, readdir, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { approvalDigest, discoverTestCases, executeTestRun, resolveRunSource, runCases, selectCases, unknownCaseIds } from './runner.js';
import { RunArchive } from '../reporting/archive.js';
import { REPORT_FILES } from '../ui/history.js';
import { parseConfig } from '../config/index.js';
import type { TestCase, TestResult } from '../testing/types.js';

const waitFor = async (read: () => Promise<string | undefined>): Promise<string> => {
  const deadline = Date.now() + 5_000;
  for (;;) {
    const found = await read();
    if (found !== undefined) return found;
    if (Date.now() >= deadline) throw new Error('Timed out waiting for the empty archive.');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
};

const tc = (id: string, over: Partial<TestCase> = {}): TestCase => ({ id, source: 'local', title: id, steps: [], ...over });
const cases = [
  tc('1', { priority: 3, tags: ['Smoke'], module: 'Accounts payable' }),
  tc('2', { priority: 1, tags: ['regression'], module: 'General ledger' }),
  tc('3', { tags: ['smoke'], area: 'Procurement and sourcing' }),
  tc('4', { priority: 1, module: 'Accounts payable' }),
];

describe('selectCases', () => {
  it('keeps the discovered order by default', () => {
    assert.deepEqual(selectCases(cases, {}).map((c) => c.id), ['1', '2', '3', '4']);
  });

  it('orders by priority on request, keeping the original order for ties and unprioritised cases last', () => {
    assert.deepEqual(selectCases(cases, { sortByPriority: true }).map((c) => c.id), ['2', '4', '1', '3']);
    assert.deepEqual(selectCases(cases, { sortByPriority: true, caseId: '3,1' }).map((c) => c.id), ['3', '1']);
  });

  it('filters by tag, module or area, and priority', () => {
    assert.deepEqual(selectCases(cases, { tags: ['SMOKE'] }).map((c) => c.id), ['1', '3']);
    assert.deepEqual(selectCases(cases, { modules: ['payable,procurement'] }).map((c) => c.id), ['1', '3', '4']);
    assert.deepEqual(selectCases(cases, { maxPriority: 1 }).map((c) => c.id), ['2', '3', '4']);
    assert.deepEqual(selectCases(cases, { tags: ['smoke'], modules: ['payable'] }).map((c) => c.id), ['1']);
  });

  it('runs listed ids in the order given', () => {
    assert.deepEqual(selectCases(cases, { caseId: '3, 1,9' }).map((c) => c.id), ['3', '1']);
  });

  it('never treats an explicit empty case list as permission to run the whole suite', () => {
    for (const caseId of ['', '  ', ', ,']) assert.throws(() => selectCases(cases, { caseId }), /at least one case ID/);
  });

  it('runs an id listed twice once, and reports ids that match nothing', () => {
    assert.deepEqual(selectCases(cases, { caseId: '1,1,3' }).map((c) => c.id), ['1', '3']);
    assert.deepEqual(unknownCaseIds(cases, '3, 9,9,TC-X'), ['9', 'TC-X']);
    assert.deepEqual(unknownCaseIds(cases, undefined), []);
  });
});

describe('runCases', () => {
  it('resolves each Azure default independently and keeps local runs local', () => {
    const cfg = parseConfig({ AZDO_TEST_PLAN_ID: '100', AZDO_TEST_SUITE_ID: '200' });
    assert.deepEqual(resolveRunSource(cfg, {}), { source: 'devops', plan: '100', suite: '200' });
    assert.deepEqual(resolveRunSource(cfg, { suite: '300' }), { source: 'devops', plan: '100', suite: '300' });
    assert.deepEqual(resolveRunSource(cfg, { local: '.' }), { source: 'local', local: process.cwd() });
  });

  it('checks the reviewed cases, environment and mode before provider setup or report writes', async (t) => {
    const local = await mkdtemp(join(tmpdir(), 'reviewed-cases-'));
    const previous = process.env.D365FO_APPROVED_CASES;
    t.after(async () => {
      if (previous === undefined) delete process.env.D365FO_APPROVED_CASES;
      else process.env.D365FO_APPROVED_CASES = previous;
      await rm(local, { recursive: true, force: true });
    });
    const cfg = parseConfig({ D365_BASE_URL: 'https://demo.sandbox.operations.dynamics.com', D365_COMPANY: 'USMF',
      REPORT_DIR: join(local, 'reports'), AGENT_REPLAY_FIRST: 'true' });
    const write = (action: string) => writeFile(join(local, 'one.json'), JSON.stringify({ id: 'A', title: 'One', steps: [{ action }] }));
    await write('Read');
    const selection = await discoverTestCases(cfg, { local });
    const digest = approvalDigest(cfg, selection, false);
    process.env.D365FO_APPROVED_CASES = digest;
    // An unchanged selection reaches normal provider validation.
    await assert.rejects(executeTestRun(cfg, { local }), /API key or token/);
    await assert.rejects(executeTestRun(cfg, { local, dryRun: true }), /changed after approval/);
    await assert.rejects(executeTestRun({ ...cfg, D365_COMPANY: 'GBSI' }, { local }), /changed after approval/);
    await assert.rejects(executeTestRun({ ...cfg, PROFILE_ID: 'changed01' }, { local }), /changed after approval/);
    await assert.rejects(executeTestRun({ ...cfg, ANTHROPIC_BASE_URL: 'https://changed.example' }, { local }), /changed after approval/);
    await assert.rejects(executeTestRun({ ...cfg, LLM_API_FORMAT: 'openai' }, { local }), /changed after approval/);
    const withData = selection.map(tc => ({ ...tc, parameterData: [{ names: ['Account'], rows: [{ Account: 'One' }] }] }));
    process.env.D365FO_APPROVED_CASES = approvalDigest(cfg, withData, false);
    await assert.rejects(executeTestRun(cfg, { local }), /changed after approval/);
    process.env.D365FO_APPROVED_CASES = digest;
    await write('Edit');
    await assert.rejects(executeTestRun(cfg, { local }), /changed after approval/);
    assert.ok(!(await readdir(local)).includes('reports'));
  });

  it('refuses incomplete directory or explicit selections before provider setup or report writes', async (t) => {
    const local = await mkdtemp(join(tmpdir(), 'case-selection-'));
    t.after(() => rm(local, { recursive: true, force: true }));
    const cfg = parseConfig({ D365_BASE_URL: 'https://demo.sandbox.operations.dynamics.com', REPORT_DIR: join(local, 'reports') });
    const file = (id: string) => JSON.stringify({ id, title: id, steps: [{ action: 'Read' }] });
    await writeFile(join(local, 'one.json'), file('A'));
    await writeFile(join(local, 'two.json'), '{"id":"B",');
    await assert.rejects(executeTestRun(cfg, { local, caseId: 'A,B' }), /Unavailable case IDs: B/);
    await assert.rejects(executeTestRun(cfg, { local }), /two.json.*valid JSON/);
    await writeFile(join(local, 'two.json'), file('B'));
    await writeFile(join(local, 'copy.json'), file('B'));
    await assert.rejects(executeTestRun(cfg, { local, caseId: 'A,B' }), /Unavailable case IDs: B/);
    await assert.rejects(executeTestRun(cfg, { local }), /duplicate case ID B/);
    await assert.rejects(executeTestRun(cfg, { local, caseId: 'A' }), /API key or token/);
    assert.ok(!(await readdir(local)).includes('reports'));
  });

  it('archives a run that matches no cases so latest reports replace the previous run', async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'empty-selection-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const local = join(root, 'cases');
    const reports = join(root, 'reports');
    await mkdir(local, { recursive: true });
    await writeFile(join(local, 'one.json'), JSON.stringify({ id: 'A', title: 'Alpha', steps: [{ action: 'Read' }] }));
    const cfg = parseConfig({ D365_BASE_URL: 'https://demo.sandbox.operations.dynamics.com', REPORT_DIR: reports });
    const prior = await RunArchive.start(reports, '2024-01-01T00:00:00.000Z');
    const startedAt = '2024-01-01T00:00:00.000Z';
    await prior.finish([{
      testCaseId: 'OLD', title: 'PRIOR-ONLY', outcome: 'passed', runState: 'completed', executionMode: 'live',
      startedAt, finishedAt: startedAt, durationMs: 1, steps: [], artifacts: [],
    }], { startedAt, args: [], status: 'passed', mode: 'live' });

    // Unknown ids and an explicit empty --case fail before any archive or compatibility write.
    await assert.rejects(executeTestRun(cfg, { local, caseId: 'NOPE' }), /Unavailable case IDs: NOPE/);
    await assert.rejects(executeTestRun(cfg, { local, caseId: '' }), /at least one case ID/);
    assert.equal(JSON.parse(await readFile(join(reports, 'latest.json'), 'utf8')).id, prior.id);
    assert.deepEqual(await readdir(join(reports, 'history')), [prior.id]);

    // Hold the shared export lock so publication cannot update latest until the empty archive is ready.
    const lockPath = join(reports, 'latest.lock');
    const lock = await open(lockPath, 'wx');
    let saved: string | undefined;
    let emptyId = '';
    const pending = executeTestRun(cfg, { local, tags: ['missing-tag'], upload: true, onSaved: (id) => { saved = id; } });
    try {
      emptyId = await waitFor(async () => {
        for (const id of await readdir(join(reports, 'history'))) {
          if (id === prior.id) continue;
          try {
            if ((await readFile(join(reports, 'history', id, 'results.json'), 'utf8')).trim() === '[]') return id;
          } catch { /* finish has not written the archive yet */ }
        }
        return undefined;
      });
      assert.equal(JSON.parse(await readFile(join(reports, 'latest.json'), 'utf8')).id, prior.id);
    } finally {
      await lock.close();
      await unlink(lockPath).catch(() => {});
    }
    const execution = await pending;
    assert.equal(execution.cases.length, 0);
    assert.deepEqual(execution.results, []);
    assert.equal(execution.upload, undefined);
    // createLlmProvider rejects a selected run that has no API key before any browser install.
    assert.equal(cfg.ANTHROPIC_API_KEY, undefined);
    assert.equal(cfg.AGENT_DRY_RUN, false);
    const latest = JSON.parse(await readFile(join(reports, 'latest.json'), 'utf8')) as { id: string };
    assert.equal(latest.id, saved);
    assert.equal(latest.id, emptyId);
    // Nothing ran, so history must not show this run as passing.
    assert.equal(JSON.parse(await readFile(join(reports, 'history', latest.id, 'meta.json'), 'utf8')).status, 'empty');
    assert.notEqual(latest.id, prior.id);
    assert.ok(!(await readdir(reports)).includes('latest.lock'));
    for (const name of REPORT_FILES) {
      const archived = await readFile(join(reports, 'history', latest.id, name), 'utf8');
      assert.equal(await readFile(join(reports, name), 'utf8'), archived, name);
      assert.equal(archived, await readFile(execution.reportPaths[name === 'results.junit.xml' ? 'junit' : name === 'report.html' ? 'html' : 'json'], 'utf8'));
      assert.doesNotMatch(archived, /PRIOR-ONLY/);
    }
    assert.equal((await readFile(execution.reportPaths.json, 'utf8')).trim(), '[]');
    assert.match(await readFile(execution.reportPaths.junit, 'utf8'), /tests="0"/);
    assert.match(await readFile(join(prior.dir, 'results.json'), 'utf8'), /PRIOR-ONLY/);

    const later = await RunArchive.start(reports, '2024-01-03T00:00:00.000Z');
    await later.finish([{
      testCaseId: 'NEW', title: 'LATER-NONEMPTY', outcome: 'passed', runState: 'completed', executionMode: 'live',
      startedAt, finishedAt: startedAt, durationMs: 1, steps: [], artifacts: [],
    }], { startedAt, args: [], status: 'passed', mode: 'live' });
    const replaced = JSON.parse(await readFile(join(reports, 'latest.json'), 'utf8')) as { id: string };
    assert.equal(replaced.id, later.id);
    for (const name of REPORT_FILES) {
      const archived = await readFile(join(later.dir, name), 'utf8');
      assert.equal(await readFile(join(reports, name), 'utf8'), archived, name);
      assert.match(archived, /LATER-NONEMPTY/);
    }
    assert.equal((await readFile(join(reports, 'history', latest.id, 'results.json'), 'utf8')).trim(), '[]');
    assert.match(await readFile(join(prior.dir, 'results.json'), 'utf8'), /PRIOR-ONLY/);
  });

  it('checks row availability before requiring a model or preparing a browser', async () => {
    const cfg = parseConfig({ D365_BASE_URL: 'https://demo.sandbox.operations.dynamics.com' });
    await assert.rejects(executeTestRun(cfg, {
      local: 'examples/testcases', caseId: 'TC-SMOKE-LOGIN', caseRows: ['TC-SMOKE-LOGIN:2'], dryRun: true,
    }), /row 2 is unavailable/);
    assert.equal(cfg.AGENT_DRY_RUN, false);
  });

  const result = (t: TestCase, outcome: TestResult['outcome']): TestResult => ({
    testCaseId: t.id, title: t.title, outcome, runState: outcome === 'passed' ? 'completed' : 'failed', startedAt: '', finishedAt: '', durationMs: 0, steps: [], artifacts: [],
    ...(outcome === 'failed' ? { failureCategory: 'assertion' as const, errorMessage: 'x' } : {}),
  });

  it('stops between cases when interrupted and keeps the finished results', async () => {
    const ctl = new AbortController();
    const lines: string[] = [];
    const orchestrator = { async runTestCase(t: TestCase) { ctl.abort(); return result(t, 'failed'); } };
    const out = await runCases(orchestrator, cases, (l) => lines.push(l), ctl.signal);
    assert.equal(out.results.length, 1);
    assert.equal(out.aborted, 'Run interrupted');
    assert.ok(lines.some((l) => l.includes('3 case(s) were not run')));
    assert.ok(lines.some((l) => l.includes('category: assertion')));
    assert.ok(lines.some((l) => l.includes('Why cases did not pass: assertion 1')));
  });

  it('stops at a case that was interrupted and leaves it out of the triage summary', async () => {
    const ctl = new AbortController();
    const lines: string[] = [];
    const seen: Array<AbortSignal | undefined> = [];
    const orchestrator = {
      async runTestCase(t: TestCase, signal?: AbortSignal) {
        seen.push(signal);
        if (t.id === '1') return result(t, 'passed');
        ctl.abort();
        return { ...result(t, 'blocked'), failureCategory: 'infrastructure' as const, interrupted: true };
      },
    };
    const out = await runCases(orchestrator, cases, (l) => lines.push(l), ctl.signal);
    assert.deepEqual(out.results.map((r) => [r.testCaseId, r.interrupted]), [['1', undefined], ['2', true]]);
    assert.equal(out.aborted, 'Run interrupted');
    assert.equal(seen[0], ctl.signal);
    assert.ok(lines.some((l) => l.includes('2 further case(s) were not run')));
    assert.ok(!lines.some((l) => l.includes('Why cases did not pass')));
  });

  it('runs everything when not interrupted', async () => {
    const out = await runCases({ async runTestCase(t: TestCase) { return result(t, 'passed'); } }, cases, () => {});
    assert.equal(out.results.length, 4);
    assert.equal(out.aborted, undefined);
  });
});
