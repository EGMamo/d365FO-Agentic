import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it } from 'node:test';
import { publishOnce } from '../devops/publication.js';
import { replayFilters } from '../replay/replay.js';
import type { TestResult } from '../testing/types.js';
import { MAX_KEPT, REPORT_FILES, RunHistory } from '../ui/history.js';
import { RunArchive } from './archive.js';
import { readSavedResults } from './saved.js';

it('keeps evidence independent across simultaneous run IDs and detects tampering', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'evidence-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const startedAt = new Date().toISOString();
  const path = join(dir, 'image.png');
  const runs = await Promise.all([RunArchive.start(dir, startedAt), RunArchive.start(dir, startedAt)]);
  assert.notEqual(runs[0].id, runs[1].id);
  for (const run of runs) {
    await writeFile(path, run.id);
    const row: TestResult = { testCaseId: '1', runState: 'completed', executionMode: 'live', title: 'Case', outcome: 'passed', startedAt,
      finishedAt: startedAt, durationMs: 1, steps: [{ index: 1, status: 'passed', durationMs: 1 }], artifacts: [path] };
    await run.capture(row);
    await run.finish([row], { startedAt, args: [], status: 'passed', mode: 'live' });
  }
  const first = join(runs[0].dir, 'results.json');
  const old = await readSavedResults(first);
  assert.equal((await readSavedResults(join(dir, 'results.json'))).dir, runs[1].dir);
  const saved = old.results[0].artifacts[0];
  assert.equal(await readFile(saved, 'utf8'), runs[0].id);
  await writeFile(saved, 'changed');
  await assert.rejects(readSavedResults(first), /Evidence/);
});

it('reuses receipts and blocks retries after an unconfirmed create', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'journal-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  for (const lost of [true, false]) {
    const run = await RunArchive.start(dir, new Date().toISOString());
    await writeFile(join(run.dir, 'meta.json'), '{}');
    let calls = 0;
    const send = () => publishOnce(run.dir, 'project', async (state, save) => {
      calls++;
      await save('create run');
      if (lost) throw new Error('timeout');
      state.runId = 1;
      await save();
      return { runId: 1, url: 'https://offline.invalid/1', warnings: [] };
    });
    if (lost) {
      await assert.rejects(send(), /timeout/);
      await assert.rejects(send(), /Unconfirmed/);
    } else assert.deepEqual(await send(), await send());
    assert.equal(calls, 1);
  }
});

it('resumes a known failure at the last checkpoint and rejects a changed destination', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'retry-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(join(dir, 'meta.json'), '{}');
  await assert.rejects(publishOnce(dir, 'A', async (state, save) => {
    state.runId = 41;
    state.ids = [71];
    await save('attach screenshot');
    throw new Error('Azure DevOps 403 Forbidden');
  }), /Forbidden/);
  await assert.rejects(publishOnce(dir, 'B', async () => assert.fail()), /destination changed/);
  const receipt = await publishOnce(dir, 'A', async state => {
    assert.equal(state.runId, 41);
    assert.deepEqual(state.ids, [71]);
    return { runId: state.runId, url: 'https://offline.invalid/41', warnings: [] };
  });
  assert.equal(receipt.runId, 41);
});

it('returns validated history directory for legacy history runs without row runId', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'legacy-hist-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const id = '20260101-120000-1';
  const histDir = join(dir, 'history', id);
  await mkdir(histDir, { recursive: true });
  const row: TestResult = { testCaseId: '1', runState: 'completed', executionMode: 'live', title: 'Legacy', outcome: 'passed', startedAt: '', finishedAt: '', durationMs: 1, steps: [], artifacts: [] };
  await writeFile(join(histDir, 'results.json'), JSON.stringify([row]));
  await writeFile(join(histDir, 'meta.json'), JSON.stringify({ id, status: 'passed', args: [], startedAt: '2026-01-01T12:00:00Z', mode: 'live' }));
  const loaded = await readSavedResults(join(histDir, 'results.json'));
  assert.equal(loaded.dir, histDir);

  const standalone = join(dir, 'standalone.json');
  await writeFile(standalone, JSON.stringify([row]));
  assert.equal((await readSavedResults(standalone)).dir, undefined);
});

it('keeps specFile/dataFile runnable in replay project while archiving immutable snapshots', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'replay-paths-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const replayRoot = join(dir, 'replay');
  await mkdir(join(replayRoot, 'tests'), { recursive: true });
  await mkdir(join(replayRoot, 'data'), { recursive: true });
  const specFile = join(replayRoot, 'tests', 'TC-1-case.spec.ts');
  const dataFile = join(replayRoot, 'data', 'TC-1.json');
  await writeFile(specFile, '// spec');
  await writeFile(dataFile, '[]');

  const run = await RunArchive.start(dir, new Date().toISOString());
  const row: TestResult = {
    testCaseId: '1', runState: 'completed', executionMode: 'live', title: 'Case', outcome: 'passed',
    startedAt: '', finishedAt: '', durationMs: 1, steps: [{ index: 1, status: 'passed', durationMs: 1 }],
    artifacts: [specFile, dataFile], specFile, dataFile,
  };
  await run.capture(row);
  assert.equal(row.specFile, specFile);
  assert.equal(row.dataFile, dataFile);
  assert.ok(row.archivedSpecFile?.startsWith(run.dir));
  assert.ok(row.archivedDataFile?.startsWith(run.dir));
  assert.doesNotThrow(() => replayFilters([row.specFile!], { cwd: dir, testsDir: replayRoot, kind: () => 'file' }));
  await run.finish([row], { startedAt: '', args: [], status: 'passed', mode: 'live' });
  const saved = await readSavedResults(join(run.dir, 'results.json'));
  assert.equal(saved.results[0].specFile, specFile);
  assert.ok(saved.results[0].archivedSpecFile?.startsWith(run.dir));
});

it('records error metadata on fail() and serializes concurrent compatibility exports', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'archive-fail-lock-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const startedAt = new Date().toISOString();
  const failedRun = await RunArchive.start(dir, startedAt);
  assert.equal(await failedRun.fail([], { startedAt, finishedAt: startedAt, args: [], status: 'error', mode: 'live' }), true);
  const hist = await new RunHistory(async () => dir).list();
  assert.equal(hist.length, 1);
  assert.equal(hist[0].status, 'error');

  const r1 = await RunArchive.start(dir, '2026-01-01T00:00:01.000Z');
  const r2 = await RunArchive.start(dir, '2026-01-01T00:00:02.000Z');
  const mkRow = (title: string): TestResult => ({
    testCaseId: '1', runState: 'completed', executionMode: 'live', title, outcome: 'passed',
    startedAt, finishedAt: startedAt, durationMs: 1, steps: [], artifacts: [],
  });
  await Promise.all([
    r1.finish([mkRow('RunOneOnly')], { startedAt, args: [], status: 'passed', mode: 'live' }),
    r2.finish([mkRow('RunTwoOnly')], { startedAt, args: [], status: 'passed', mode: 'live' }),
  ]);
  const latest = JSON.parse(await readFile(join(dir, 'latest.json'), 'utf8')) as { id: string };
  const winnerMarker = latest.id === r1.id ? 'RunOneOnly' : 'RunTwoOnly';
  for (const name of REPORT_FILES) {
    assert.match(await readFile(join(dir, name), 'utf8'), new RegExp(winnerMarker), `${name} must belong to latest.json (${latest.id})`);
  }
});

it('keeps the oldest run that finishes last readable for upload, and still prunes an unprotected run', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'archive-retain-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const row = (title: string, startedAt: string): TestResult => ({
    testCaseId: '1', runState: 'completed', executionMode: 'live', title, outcome: 'passed',
    startedAt, finishedAt: startedAt, durationMs: 1, steps: [], artifacts: [],
  });
  const meta = (startedAt: string) => ({ startedAt, args: [] as string[], status: 'passed' as const, mode: 'live' as const });

  const oldest = await RunArchive.start(dir, '2020-01-01T00:00:00.000Z');
  await oldest.hold();
  const ancient = await RunArchive.start(dir, '2019-01-01T00:00:00.000Z');
  await ancient.finish([row('ANCIENT', '2019-01-01T00:00:00.000Z')], meta('2019-01-01T00:00:00.000Z'));
  for (let i = 0; i < MAX_KEPT; i++) {
    const startedAt = new Date(Date.UTC(2024, 0, 1) + i * 1000).toISOString();
    const run = await RunArchive.start(dir, startedAt);
    await run.finish([row('NEWER', startedAt)], meta(startedAt));
  }
  await assert.rejects(readFile(join(ancient.dir, 'results.json')), /ENOENT/);

  await oldest.finish([row('OLDEST-EVIDENCE', '2020-01-01T00:00:00.000Z')], meta('2020-01-01T00:00:00.000Z'));
  assert.equal((JSON.parse(await readFile(join(dir, 'latest.json'), 'utf8')) as { id: string }).id, oldest.id);
  assert.match(await readFile(join(oldest.dir, 'results.json'), 'utf8'), /OLDEST-EVIDENCE/);

  const gapStarted = '2026-06-01T00:00:00.000Z';
  const gap = await RunArchive.start(dir, gapStarted);
  await Promise.all([
    gap.finish([row('GAP', gapStarted)], meta(gapStarted)),
    new RunHistory(async () => dir).prune(),
  ]);
  assert.equal((JSON.parse(await readFile(join(dir, 'latest.json'), 'utf8')) as { id: string }).id, gap.id);
  assert.match(await readFile(join(oldest.dir, 'results.json'), 'utf8'), /OLDEST-EVIDENCE/);

  const receipt = await publishOnce(oldest.dir, 'plan', async () => {
    await new RunHistory(async () => dir).prune();
    assert.match(await readFile(join(oldest.dir, 'results.json'), 'utf8'), /OLDEST-EVIDENCE/);
    return { runId: 1, url: 'https://example.test/run', warnings: [] };
  });
  assert.equal(receipt.runId, 1);

  await oldest.release();
  await new RunHistory(async () => dir).prune();
  await assert.rejects(readFile(join(oldest.dir, 'results.json')), /ENOENT/);
  const kept = await new RunHistory(async () => dir).list();
  assert.ok(kept.length <= MAX_KEPT);
  assert.ok(kept.some((run) => run.id === gap.id));
});
