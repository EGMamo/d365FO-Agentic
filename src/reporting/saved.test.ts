import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { priorValuesFor } from '../core/carry.js';
import type { TestResult } from '../testing/types.js';
import type { RunMeta } from '../ui/history.js';
import { RunArchive } from './archive.js';
import { readEarlierRuns } from './saved.js';

const here = { company: 'USMF', environment: 'x.sandbox.operations.dynamics.com' };
const row = (testCaseId: string, order: string, over: Partial<TestResult> = {}): TestResult => ({
  testCaseId, title: `Case ${testCaseId}`, outcome: 'passed', startedAt: '', finishedAt: '', durationMs: 1, steps: [], data: { Order: order }, ...over,
} as TestResult);

describe('readEarlierRuns', () => {
  let dir: string;
  beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'earlier-')); });
  afterEach(() => rm(dir, { recursive: true, force: true }));

  async function saved(startedAt: string, rows: TestResult[], over: Partial<RunMeta> = {}): Promise<string> {
    const archive = await RunArchive.start(dir, startedAt);
    await archive.finish(rows.map((r) => ({ ...r, runId: archive.id })), { startedAt, args: [], status: 'failed', mode: 'live', ...here, ...over });
    return join(dir, 'history', archive.id, 'results.json');
  }

  it('gives the values of passed cases, the newest run first, without the cases run again', async () => {
    const old = await saved('2026-01-01T00:00:00.000Z', [row('A', 'old'), row('B', 'b1')]);
    const next = await saved('2026-01-02T00:00:00.000Z', [row('A', 'new'), row('C', 'c1', { outcome: 'failed' }), row('D', 'd1')]);
    const results = await readEarlierRuns([next, old], here, new Set(['D']));
    const values = priorValuesFor({ id: 'E', title: 'E', steps: [{ index: 1, action: 'Use the order' }] }, results);
    assert.deepEqual(values.map((v) => v.value), ['new', 'b1']);
    // The copy of the latest results, outside the history folder.
    assert.equal((await readEarlierRuns([join(dir, 'results.json')], here)).length, 2);
  });

  it('refuses a run it cannot use', async () => {
    const at = '2026-01-01T00:00:00.000Z';
    await assert.rejects(readEarlierRuns([await saved(at, [row('A', '1')], { mode: 'dry-run' })], here), /not from a live run/);
    await assert.rejects(readEarlierRuns([await saved(at, [row('A', '1')], { company: 'DEMF' })], here), /company DEMF, not USMF/);
    await assert.rejects(readEarlierRuns([await saved(at, [row('A', '1')], { environment: 'y.sandbox.operations.dynamics.com' })], here), /environment y\./);
    const loose = join(dir, 'loose.json');
    await rm(join(dir, 'meta.json'), { force: true });
    await writeFile(loose, JSON.stringify([row('A', '1')]));
    await assert.rejects(readEarlierRuns([loose], here), /meta\.json is missing/);
  });
});
