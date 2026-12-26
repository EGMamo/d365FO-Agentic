import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it, test } from 'node:test';
import { writeReports } from './reporters.js';
import { checkResults } from './results-file.js';
import type { TestResult } from '../testing/types.js';

const base: TestResult = { testCaseId: '1', title: 't', outcome: 'failed', runState: 'failed', startedAt: '', finishedAt: '', durationMs: 0, steps: [], artifacts: [], errorMessage: 'Total was 10' };

test('reports show the failure category and its hint', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'rep-'));
  const paths = await writeReports(dir, [{ ...base, failureCategory: 'assertion' }]);
  assert.match(await readFile(paths.junit, 'utf8'), /<failure [^>]*type="assertion"/);
  assert.match(await readFile(paths.html, 'utf8'), /<span class="cat" title="Possible product defect[^"]*">assertion<\/span>/);
});

test('a category this version does not know is escaped instead of breaking the report', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'rep-'));
  const foreign = { ...base, failureCategory: '"><script>x</script>' } as unknown as TestResult;
  const paths = await writeReports(dir, [foreign]);
  const html = await readFile(paths.html, 'utf8');
  const junit = await readFile(paths.junit, 'utf8');
  assert.doesNotMatch(html, /<script>x/);
  assert.doesNotMatch(junit, /<script>x/);
  assert.match(junit, /type="&quot;&gt;&lt;script&gt;/);
});

test('JUnit reports a blocked case as an error and an interrupted one as skipped', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'rep-'));
  const blocked: TestResult = { ...base, testCaseId: '2', title: 'blocked case', outcome: 'blocked', runState: 'blocked', failureCategory: 'sign_in', errorMessage: 'Sign-in asked for MFA' };
  const stopped: TestResult = { ...base, testCaseId: '3', title: 'stopped case', outcome: 'blocked', runState: 'blocked', failureCategory: 'infrastructure', interrupted: true, errorMessage: 'Run interrupted' };
  const junit = await readFile((await writeReports(dir, [{ ...base, failureCategory: 'assertion' }, blocked, stopped, { ...base, outcome: 'passed', runState: 'completed' }])).junit, 'utf8');
  assert.match(junit, /tests="4" failures="1" errors="1" skipped="1"/);
  assert.match(junit, /name="blocked case"[^>]*><error message="blocked: Sign-in asked for MFA" type="sign_in">/);
  assert.match(junit, /name="stopped case"[^>]*><skipped /);
});

test('reports say when a case was replayed without the AI, and where a failed replay stopped', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'rep-'));
  const replayed: TestResult = { ...base, testCaseId: '4', outcome: 'passed', runState: 'completed', errorMessage: undefined, replay: { outcome: 'passed' } };
  const fellBack: TestResult = { ...base, testCaseId: '5', replay: { outcome: 'failed', step: 2, error: 'locator.click: <Timeout>' } };
  const paths = await writeReports(dir, [replayed, fellBack]);
  const html = await readFile(paths.html, 'utf8');
  assert.match(html, /Replayed from the last passing run, without the AI\./);
  assert.match(html, /failed at step 2, so the AI ran it: locator\.click: &lt;Timeout&gt;/);
  assert.match(await readFile(paths.junit, 'utf8'), /replay=failed at step 2/);
});

test('the HTML report shows the estimated cost of each case and of the run', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'rep-'));
  const usage = { turns: 2, inputTokens: 1000, outputTokens: 100, cacheReadTokens: 0, cacheWriteTokens: 0, modelMs: 0 };
  const priced: TestResult = { ...base, testCaseId: '6', usage: { ...usage, costUsd: 1.25, priceSource: 'list' } };
  const unpriced: TestResult = { ...base, testCaseId: '7', usage };
  const html = await readFile((await writeReports(dir, [priced, unpriced])).html, 'utf8');
  assert.match(html, /<th>Duration<\/th><th>Cost<\/th>/);
  assert.match(html, /<td>≈ \$1\.25<\/td>/);
  assert.match(html, /title="Estimated from token usage and list prices; 1 case\(s\) had no price">Model cost: ≈ \$1\.25</);
  const none = await readFile((await writeReports(dir, [base])).html, 'utf8');
  assert.doesNotMatch(none, /Model cost/);
});

test('the HTML report lists the menu items a case opened', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'rep-'));
  const paths = await writeReports(dir, [{ ...base, menuItems: ['PurchTableListPage', '<b>x</b>'] }, { ...base, menuItems: [] }]);
  const html = await readFile(paths.html, 'utf8');
  assert.match(html, /Menu items opened:<br>PurchTableListPage<br>&lt;b&gt;x&lt;\/b&gt;/);
  assert.equal(html.match(/Menu items opened/g)?.length, 1, 'nothing is shown for a case that opened none');
  assert.match((await readFile((await writeReports(dir, [{ ...base, forms: ['PurchTable', 'PurchCreateOrder'] }])).html, 'utf8')), /Forms and dialogs opened:<br>PurchTable<br>PurchCreateOrder/);
  await writeReports(dir, [{ ...base, menuItems: ['PurchTableListPage', '<b>x</b>'] }]);
  assert.deepEqual(JSON.parse(await readFile(paths.json, 'utf8'))[0].menuItems, ['PurchTableListPage', '<b>x</b>']);
});

it('escapes every value of a results file, numbers included', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'reports-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const bad = '"><script>x</script>' as never;
  const row = { ...base, outcome: bad, attemptCount: bad, iteration: { row: bad, count: 2 }, replay: { outcome: 'failed' as const, step: bad },
    steps: [{ index: bad, status: 'passed' as const, verified: false, durationMs: 1 }] };
  assert.doesNotMatch(await readFile((await writeReports(dir, [row])).html, 'utf8'), /<script>/);
});

describe('checkResults', () => {
  const row = { testCaseId: '1', title: 'Case', outcome: 'passed', startedAt: 'x', finishedAt: 'x', durationMs: 1, runState: 'completed', steps: [{ index: 1, status: 'passed', durationMs: 1 }], artifacts: [] };
  it('accepts what a run writes', () => {
    assert.deepEqual(checkResults([row, { ...row, attemptCount: 2, iteration: { row: 1, count: 2 }, replay: { outcome: 'passed' }, data: { id: '1' }, menuItems: ['A'] }]).length, 2);
    assert.deepEqual(checkResults([]), []);
  });
  it('names the row and the field that is not what a run writes', () => {
    for (const [change, field] of [
      [{ outcome: '<b>' }, 'outcome'], [{ steps: {} }, 'steps'], [{ steps: [{ index: '1', status: 'passed' }] }, 'steps'], [{ steps: [{ index: 1, status: 'x' }] }, 'steps'],
      [{ artifacts: [1] }, 'artifacts'], [{ durationMs: '1' }, 'durationMs'], [{ title: {} }, 'title'], [{ attemptCount: '<b>' }, 'attemptCount'],
      [{ iteration: { row: '<b>', count: 1 } }, 'iteration'], [{ replay: { outcome: 'failed', step: '<b>' } }, 'replay'], [{ policyBlocks: 'x' }, 'policyBlocks'],
      [{ data: { a: {} } }, 'data'], [{ runId: 3 }, 'runId'], [{ usage: 'x' }, 'usage'],
    ] as const) assert.throws(() => checkResults([row, { ...row, ...change }]), new RegExp(`result 2.*${field}`), field);
    assert.throws(() => checkResults({}), /array/);
    assert.throws(() => checkResults([null]), /result 1/);
  });
});
