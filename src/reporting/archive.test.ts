import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import { hostname, tmpdir } from 'node:os';
import { join, posix, win32 } from 'node:path';
import { describe, it } from 'node:test';
import { publishOnce } from '../devops/publication.js';
import { replayFilters } from '../replay/replay.js';
import type { TestResult } from '../testing/types.js';
import { createHash } from 'node:crypto';
import { MAX_KEPT, REPORT_FILES, RETAIN_LOCK_MAX_AGE_MS, retainHeld, RunHistory } from '../ui/history.js';
import { insideFolder, RunArchive, runCost } from './archive.js';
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

it('keeps evidence paths inside the run folder, on Windows shares too', () => {
  for (const path of ['\\\\evil\\share\\a.png', '//evil/share/a.png', '\\\\?\\UNC\\evil\\share\\a', 'D:\\a.png', 'C:\\runs\\other\\a.png', 'C:\\runs\\1\\..\\2\\a.png', 'C:\\runs\\1', '\\a.png']) {
    assert.equal(insideFolder('C:\\runs\\1', path, win32), false, path);
  }
  assert.equal(insideFolder('C:\\runs\\1', 'C:\\runs\\1\\recording\\0\\a.png', win32), true);
  assert.equal(insideFolder('\\\\files\\team\\1', '\\\\files\\team\\1\\a.png', win32), true, 'a run folder the person keeps on a share');
  assert.equal(insideFolder('/runs/1', '/runs/1/a.png', posix), true);
  assert.equal(insideFolder('/runs/1', '/runs/10/a.png', posix), false);
});

it('refuses a received run whose evidence points outside its folder, before opening it', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'received-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const startedAt = new Date().toISOString();
  const outside = join(dir, 'outside.png');
  await writeFile(outside, 'private');
  const sha256 = createHash('sha256').update('private').digest('hex');
  for (const how of ['absolute', 'relative', 'link'] as const) {
    const run = await RunArchive.start(dir, startedAt);
    const link = join(run.dir, 'link');
    if (how === 'link') await symlink(dir, link, 'junction');
    const named = how === 'link' ? join(link, 'outside.png') : outside;
    const row: TestResult = { runId: run.id, testCaseId: '1', runState: 'completed', executionMode: 'live', title: 'Case', outcome: 'passed', startedAt,
      finishedAt: startedAt, durationMs: 1, steps: [{ index: 1, status: 'passed', durationMs: 1 }], artifacts: [named] };
    await run.finish([row], { startedAt, args: [], status: 'passed', mode: 'live' });
    const manifestFile = join(run.dir, 'manifest.json');
    const manifest = JSON.parse(await readFile(manifestFile, 'utf8'));
    const path = how === 'absolute' ? outside : how === 'relative' ? '../../outside.png' : 'link/outside.png';
    await writeFile(manifestFile, JSON.stringify({ ...manifest, evidence: [{ path, sha256 }] }));
    await assert.rejects(readSavedResults(join(run.dir, 'results.json')), /outside the run's own folder/, how);
  }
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

it('lets a crashed run\'s retain lock expire so the run can be pruned', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'archive-stale-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const lock = join(dir, 'retain.lock');
  const write = (owner: unknown) => writeFile(lock, typeof owner === 'string' ? owner : JSON.stringify(owner));
  const age = (ms: number) => utimes(lock, new Date(Date.now() - ms), new Date(Date.now() - ms));

  // A hold written by this process stays live.
  const run = await RunArchive.start(dir, '2024-01-01T00:00:00.000Z');
  await run.hold();
  assert.equal(await retainHeld(join(run.dir, 'retain.lock')), true);
  await run.release();
  assert.equal(await retainHeld(join(run.dir, 'retain.lock')), false);

  // A process on this machine that has exited no longer holds its run, however recent the lock.
  const child = spawn(process.execPath, ['-e', '']);
  const [code] = await once(child, 'exit');
  assert.equal(code, 0);
  await write({ pid: child.pid, host: hostname(), at: new Date().toISOString() });
  assert.equal(await retainHeld(lock), false);

  // Another machine's hold, or an older empty lock, lasts until it is a week old.
  await write({ pid: 1, host: 'another-machine.invalid', at: new Date().toISOString() });
  assert.equal(await retainHeld(lock), true);
  await age(RETAIN_LOCK_MAX_AGE_MS + 60_000);
  assert.equal(await retainHeld(lock), false);
  await write('');
  assert.equal(await retainHeld(lock), true);
  await age(RETAIN_LOCK_MAX_AGE_MS + 60_000);
  assert.equal(await retainHeld(lock), false);
});

it('prunes an old run whose retain lock was left by a crashed process', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'archive-crashed-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const row = (startedAt: string): TestResult => ({
    testCaseId: '1', runState: 'completed', executionMode: 'live', title: 'T', outcome: 'passed',
    startedAt, finishedAt: startedAt, durationMs: 1, steps: [], artifacts: [],
  });
  const meta = (startedAt: string) => ({ startedAt, args: [] as string[], status: 'passed' as const, mode: 'live' as const });
  const crashed = await RunArchive.start(dir, '2019-01-01T00:00:00.000Z');
  await crashed.finish([row('2019-01-01T00:00:00.000Z')], meta('2019-01-01T00:00:00.000Z'));
  const child = spawn(process.execPath, ['-e', '']);
  await once(child, 'exit');
  await writeFile(join(crashed.dir, 'retain.lock'), JSON.stringify({ pid: child.pid, host: hostname(), at: new Date().toISOString() }));
  for (let i = 0; i < MAX_KEPT; i++) {
    const startedAt = new Date(Date.UTC(2024, 0, 1) + i * 1000).toISOString();
    const r = await RunArchive.start(dir, startedAt);
    await r.finish([row(startedAt)], meta(startedAt));
  }
  await assert.rejects(readFile(join(crashed.dir, 'results.json')), /ENOENT/);
});

describe('run cost', () => {
  const row = (usage?: Partial<TestResult['usage']> & { turns: number }) => ({ usage } as unknown as TestResult);
  it('adds up the cases that have a cost and counts the ones that called the model without a price', () => {
    assert.deepEqual(runCost([]), {});
    assert.deepEqual(runCost([row({ turns: 0 }), row()]), {}, 'cases that never called the model do not count');
    assert.deepEqual(runCost([row({ turns: 2 })]), { unpricedCases: 1 });
    assert.deepEqual(runCost([row({ turns: 2, costUsd: 0.1, priceSource: 'list' }), row({ turns: 1, costUsd: 0.2, priceSource: 'list' })]), { costUsd: 0.3, priceSource: 'list' });
    assert.deepEqual(runCost([row({ turns: 2, costUsd: 0.1, priceSource: 'list' }), row({ turns: 1, costUsd: 0.2, priceSource: 'configured' }), row({ turns: 3 })]),
      { costUsd: 0.3, unpricedCases: 1, priceSource: 'mixed' });
  });
});
