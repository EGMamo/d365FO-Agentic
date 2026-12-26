import assert from 'node:assert/strict';
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it } from 'node:test';
import type { TestResult } from '../testing/types.js';
import { RunArchive } from './archive.js';
import { removeOldTraces } from './old-traces.js';
import { readSavedResults } from './saved.js';

const there = (path: string): Promise<boolean> => access(path).then(() => true, () => false);

it('deletes the browser recordings of earlier versions once, and leaves the rest of each run', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'old-traces-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const home = join(dir, 'home');
  const reports = join(dir, 'reports');
  const output = join(reports, 'playwright-output', 'traces');
  await mkdir(join(output, 'resources'), { recursive: true });
  for (const name of ['trace-1.trace', 'trace-1.network', join('resources', 'body.json')]) await writeFile(join(output, name), 'password');
  await writeFile(join(reports, 'other.trace'), 'not ours');
  const image = join(dir, 'step.png');
  await writeFile(image, 'image');

  const startedAt = new Date().toISOString();
  const run = await RunArchive.start(reports, startedAt);
  const row: TestResult = { testCaseId: '1', runState: 'completed', executionMode: 'live', title: 'Case', outcome: 'passed', startedAt, finishedAt: startedAt, durationMs: 1,
    steps: [{ index: 1, status: 'passed', durationMs: 1 }], artifacts: [join(output, 'trace-1.trace'), join(output, 'trace-1.network'), image] };
  await run.capture(row);
  await run.finish([row], { startedAt, args: [], status: 'passed', mode: 'live' });
  const [trace, network, shot] = row.artifacts;

  assert.deepEqual(await removeOldTraces(home, [reports, reports, join(dir, 'missing')]), { removed: 5, problems: [] });
  for (const path of [trace, network, join(output, 'trace-1.trace'), join(output, 'resources', 'body.json')]) assert.equal(await there(path), false, path);
  assert.equal(await readFile(shot, 'utf8'), 'image');
  assert.equal(await there(join(reports, 'other.trace')), true);

  // The run can still be uploaded, with the evidence that is left.
  assert.deepEqual((await readSavedResults(join(run.dir, 'results.json'))).results[0].artifacts, [shot]);
  await rm(shot);
  await assert.rejects(readSavedResults(join(run.dir, 'results.json')), /Evidence/);

  // Recordings made from now on are the user's: a second start does not touch them.
  await writeFile(join(output, 'trace-2.trace'), 'new');
  assert.deepEqual(await removeOldTraces(home, [reports]), { removed: 0, problems: [] });
  assert.equal(await there(join(output, 'trace-2.trace')), true);
});
