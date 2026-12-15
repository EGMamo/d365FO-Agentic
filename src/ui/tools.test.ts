import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { TestResult } from '../testing/types.js';
import { compareResults, MAX_WAIT_SECONDS, nextStep, rerunSelection, runProgress, savedRunSource, summarizeResults } from './tools.js';
import { runCases } from '../core/runner.js';

describe('saved run sources', () => {
  it('supports legacy CLI flags without guessing the old defaults for reruns', () => {
    const source = { source: 'devops', plan: '42', suite: '5' } as const;
    assert.deepEqual(savedRunSource({ source, args: ['run', '--case', '7'] }), { resolved: source, devops: true });
    assert.deepEqual(savedRunSource({ args: ['run', '--plan=42', '--suite=5'] }), { resolved: source, devops: true });
    assert.deepEqual(savedRunSource({ args: ['run', '--case', '7'] }), { resolved: undefined, devops: true });
    assert.deepEqual(savedRunSource({ args: ['run', '--local=cases', '--plan', '42'] }), {
      resolved: { source: 'local', local: 'cases' }, devops: false,
    });
    assert.equal(savedRunSource({ args: [] }).devops, false);
  });
});

describe('runProgress', () => {
  it('counts actual runner iterations rather than cases when estimating time left', async () => {
    const lines: string[] = [];
    const run = await runCases({
      async runTestCase(tc) {
        return { testCaseId: tc.id, title: tc.title, outcome: 'passed', runState: 'completed', startedAt: '', finishedAt: '', steps: [], artifacts: [], durationMs: 1200 };
      },
    }, [{ id: '10', source: 'devops', title: 'Two rows', steps: [], parameterData: [{ names: [], rows: [{}, {}] }] }],
    (line) => lines.push(line), undefined, { allIterations: true });
    const progress = runProgress(lines.slice(0, -1));
    assert.equal(progress.total, 2);
    assert.equal(progress.finished, 1);
    assert.equal(progress.current, '10 Two rows (row 2/2)');
    assert.equal(progress.remainingSeconds, 1);
    assert.match(nextStep({ kind: 'run', status: 'running' }, progress), /1 of 2 iteration/);
    assert.equal(runProgress(lines).finished, run.results.length);
  });

  it('follows each case of a run from its log, with the time left', () => {
    const lines = ['$ d365fo-agent run --local cases', 'Running 3 test case(s), 4 iteration(s).', '', '▶ Running [TC-1] Create vendor', '[agent] → browser_click {}', '  → passed (1 attempt) in 12.0s', '', '▶ Running [TC-2] Post invoice'];
    assert.deepEqual(runProgress(lines), {
      finished: 1,
      total: 4,
      current: 'TC-2 Post invoice',
      remainingSeconds: 36,
      cases: [{ id: 'TC-1', title: 'Create vendor', outcome: 'passed' }, { id: 'TC-2', title: 'Post invoice' }],
    });
    assert.deepEqual(runProgress([]), { finished: 0, cases: [] });
  });

  it('counts outcomes after display-log lines have been discarded', () => {
    const progressLines = [
      'Running 1 test case(s), 1 iteration(s).',
      '▶ Running [TC-1] Create vendor',
      '  → passed (1 attempt) in 1.0s',
    ];
    assert.deepEqual(runProgress(progressLines), {
      finished: 1,
      total: 1,
      remainingSeconds: 0,
      cases: [{ id: 'TC-1', title: 'Create vendor', outcome: 'passed' }],
    });
  });
});

describe('nextStep', () => {
  it('asks for another wait while a job runs, and says what to report once it has ended', () => {
    const running = nextStep({ kind: 'run', status: 'running' }, { finished: 1, total: 3, remainingSeconds: 300, cases: [] });
    assert.match(running, /1 of 3 iteration\(s\) finished, about 5 min left/);
    assert.match(running, new RegExp(`call get_run again with waitSeconds ${MAX_WAIT_SECONDS}`));
    assert.match(nextStep({ kind: 'run', status: 'failed' }, undefined, true), /results are included/);
    assert.match(nextStep({ kind: 'run', status: 'failed' }), /without results.*check_setup/);
    assert.match(nextStep({ kind: 'upload', status: 'passed' }), /Azure DevOps link/);
    assert.match(nextStep(null), /start_run/);
  });
});

describe('summarizeResults', () => {
  it('gives each case that did not pass its triage category and what to do, and counts them', () => {
    const r = (id: string, outcome: TestResult['outcome'], failureCategory?: TestResult['failureCategory']): TestResult =>
      ({ testCaseId: id, title: id, outcome, runState: 'completed', startedAt: '', finishedAt: '', durationMs: 1, steps: [], artifacts: [], ...(failureCategory ? { failureCategory } : {}) }) as TestResult;
    const out = summarizeResults([r('A', 'passed'), r('B', 'blocked', 'sign_in'), r('C', 'failed', 'assertion'), r('D', 'blocked', 'sign_in')]) as any;
    assert.deepEqual(out.triage.map((t: any) => [t.category, t.cases]), [['sign_in', 2], ['assertion', 1]]);
    assert.match(out.triage[0].hint, /sign-in/);
    assert.equal(out.cases[0].category, undefined);
    assert.equal(out.cases[2].category, 'assertion');
    assert.equal((summarizeResults([r('A', 'passed')]) as any).triage, undefined);
  });
});

describe('compareResults', () => {
  const result = (id: string, outcome: TestResult['outcome'], interrupted = false): TestResult => ({
    testCaseId: id, title: id, outcome, interrupted, runState: 'completed',
    startedAt: '', finishedAt: '', durationMs: 1, steps: [], artifacts: [],
  });

  it('distinguishes fixes, regressions, continuing failures and new cases', () => {
    assert.deepEqual(compareResults(
      [result('fixed', 'passed'), result('regressed', 'blocked'), result('failing', 'failed'), result('same', 'passed'), result('new', 'passed')],
      [result('fixed', 'failed'), result('regressed', 'passed'), result('failing', 'blocked'), result('same', 'passed')],
      'before',
    ), { previous: 'before', fixed: ['fixed'], regressed: ['regressed'], stillFailing: ['failing'], added: ['new'], unchanged: 1 });
  });

  it('matches by case and data row, even if row order changes or a rerun includes just one row', () => {
    const row = (n: number, outcome: TestResult['outcome']) => ({ ...result('10', outcome), iteration: { row: n, count: 3 } });
    const previous = [row(1, 'failed'), row(2, 'passed')];
    const current = [row(2, 'failed'), row(1, 'passed'), row(3, 'blocked')];
    assert.deepEqual(compareResults(current, previous, 'before'), {
      previous: 'before', fixed: ['10 (row 1)'], regressed: ['10 (row 2)'], stillFailing: [], added: ['10 (row 3)'], unchanged: 0,
    });
    assert.deepEqual(rerunSelection(current), { cases: ['10'], caseRows: ['10:2', '10:3'] });
    assert.deepEqual(compareResults([row(1, 'passed')], previous, 'before').fixed, ['10 (row 1)']);
  });

  it('never calls skipped or interrupted cases fixed or regressed', () => {
    assert.deepEqual(compareResults(
      [result('failed', 'skipped'), result('passed', 'skipped'), result('stopped', 'passed', true), result('unverified', 'passed'), result('unfinished', 'failed')],
      [result('failed', 'failed'), result('passed', 'passed'), result('stopped', 'failed'), result('unverified', 'skipped'), result('unfinished', 'blocked', true)],
      'before',
    ), { previous: 'before', fixed: [], regressed: [], stillFailing: [], added: ['unverified', 'unfinished'], unchanged: 0 });
  });
});
