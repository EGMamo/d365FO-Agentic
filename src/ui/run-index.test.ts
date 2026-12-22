import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { HistoryIndex, RunHistory, type RunMeta } from './history.js';
import { MemoryStore, isFlaky, loadSqlite, openRunIndexStore, syncRuns, type RunIndexStore } from './run-index.js';

const Sqlite = await loadSqlite();
const noSqlite = Sqlite ? false : 'node:sqlite is used from Node 24';

/** Writes a run folder as the CLI does: meta.json and, when given, results.json. */
async function addRun(reportDir: string, id: string, meta: Partial<RunMeta>, results?: Array<{ id: string; outcome: string; row?: number; point?: number; company?: string }>): Promise<void> {
  const dir = join(reportDir, 'history', id);
  await mkdir(dir, { recursive: true });
  const [d, t, seq] = id.split('-');
  const startedAt = `${d.slice(0, 4)}-${d.slice(4, 6)}-${d.slice(6, 8)}T${t.slice(0, 2)}:${t.slice(2, 4)}:${t.slice(4, 6)}.${seq.padStart(3, '0')}Z`;
  await writeFile(join(dir, 'meta.json'), JSON.stringify({ id, status: 'passed', args: ['run'], mode: 'live', profileId: 'p1', startedAt, ...meta }));
  if (results) {
    await writeFile(join(dir, 'results.json'), JSON.stringify(results.map((r) => ({
      testCaseId: r.id, title: `Case ${r.id}`, outcome: r.outcome, ...(r.row ? { iteration: { row: r.row, count: 2 } } : {}), ...(r.point ? { testPointId: r.point } : {}), ...(r.company ? { company: r.company } : {}),
    }))));
  }
}

async function workspace(t: { after: (fn: () => Promise<void>) => void }): Promise<{ root: string; reports: string; history: string; dbFile: string }> {
  const root = await mkdtemp(join(tmpdir(), 'run-index-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const reports = join(root, 'reports');
  await mkdir(join(root, 'app'));
  return { root, reports, history: join(reports, 'history'), dbFile: join(root, 'app', 'history-index.sqlite') };
}

async function sampleRuns(reports: string): Promise<void> {
  await addRun(reports, '20261201-090000-1', {}, [{ id: 'TC-1', outcome: 'passed' }, { id: 'TC-2', outcome: 'failed' }]);
  await addRun(reports, '20261202-090000-2', { mode: 'dry-run' }, [{ id: 'TC-1', outcome: 'failed' }]);
  await addRun(reports, '20261203-090000-3', {}, [{ id: 'TC-1', outcome: 'failed' }, { id: 'TC-2', outcome: 'failed' }]);
  await addRun(reports, '20261204-090000-4', { profileId: 'p2' }, [{ id: 'TC-1', outcome: 'passed' }]);
  await addRun(reports, '20261205-090000-5', { status: 'error' });
  await addRun(reports, '20261206-090000-6', {}, [{ id: 'TC-1', outcome: 'passed' }, { id: 'TC-1', outcome: 'blocked', row: 2 }]);
}

for (const kind of ['memory', 'sqlite'] as const) {
  describe(`run index (${kind})`, { skip: kind === 'sqlite' && noSqlite }, () => {
    const store = async (file: string): Promise<RunIndexStore> => (kind === 'memory' ? new MemoryStore() : openRunIndexStore(file, () => undefined, Sqlite));

    it('lists the same runs, in the same order, as reading the folders', async (t) => {
      const w = await workspace(t);
      await sampleRuns(w.reports);
      await mkdir(join(w.history, '20261207-090000-7'), { recursive: true }); // no meta.json: left out, as before
      const s = await store(w.dbFile);
      t.after(() => s.close());
      assert.equal(s.kind, kind);
      const index = new HistoryIndex(async () => [w.reports], s);
      assert.deepEqual(await index.list(), await new RunHistory(async () => w.reports).list());
    });

    it('reads a run again when its files change, and drops a run whose folder is gone', async (t) => {
      const w = await workspace(t);
      await sampleRuns(w.reports);
      const s = await store(w.dbFile);
      t.after(() => s.close());
      const folders = new RunHistory(async () => w.reports);
      await folders.update('20261203-090000-3', { upload: { runId: 7, at: 'now' } });
      await folders.delete('20261201-090000-1');
      const runs = await syncRuns(s, w.history);
      assert.equal(runs.find((r) => r.meta.id === '20261203-090000-3')?.meta.upload?.runId, 7);
      await folders.update('20261203-090000-3', { upload: { runId: 8, at: 'later' } });
      const again = await syncRuns(s, w.history);
      assert.equal(again.find((r) => r.meta.id === '20261203-090000-3')?.meta.upload?.runId, 8);
      assert.equal(again.some((r) => r.meta.id === '20261201-090000-1'), false);
      assert.deepEqual([...s.load(w.history).keys()].sort(), again.map((r) => r.meta.id).sort());
    });

    it('shows each case\'s recent live results in the same environment, and flags flaky ones', async (t) => {
      const w = await workspace(t);
      await sampleRuns(w.reports);
      const s = await store(w.dbFile);
      t.after(() => s.close());
      const index = new HistoryIndex(async () => [w.reports], s);
      const latest = await index.caseHistory('20261206-090000-6');
      // The dry run (2) and the other environment (4) are left out; run 5 has no results.
      assert.deepEqual(latest['TC-1#1##'].outcomes.map((o) => [o.runId, o.outcome]), [
        ['20261206-090000-6', 'passed'], ['20261203-090000-3', 'failed'], ['20261201-090000-1', 'passed'],
      ]);
      assert.equal(latest['TC-1#1##'].flaky, true);
      assert.deepEqual(latest['TC-1#2##'].outcomes.map((o) => o.outcome), ['blocked'], 'each parameter row has its own history');
      const earlier = await index.caseHistory('20261203-090000-3');
      assert.deepEqual(earlier['TC-2#1##'].outcomes.map((o) => o.outcome), ['failed', 'failed'], 'later runs are not shown for an earlier run');
      assert.equal(earlier['TC-2#1##'].flaky, false);
      assert.deepEqual((await index.outcomesOf({ caseId: 'TC-1', row: 1 }, { id: 'p2', name: null })).map((o) => o.runId), ['20261204-090000-4']);
      assert.deepEqual(await index.caseHistory('20991231-000000-1'), {});
    });

    it('keeps a case run in two test configurations or legal entities as separate histories', async (t) => {
      const w = await workspace(t);
      await addRun(w.reports, '20261201-090000-1', {}, [{ id: 'TC-1', outcome: 'passed', point: 11 }, { id: 'TC-1', outcome: 'failed', point: 12 }]);
      await addRun(w.reports, '20261202-090000-2', {}, [{ id: 'TC-1', outcome: 'passed', point: 11 }, { id: 'TC-1', outcome: 'failed', point: 12 }, { id: 'TC-1', outcome: 'failed', point: 11, company: 'DEMF' }]);
      const s = await store(w.dbFile);
      t.after(() => s.close());
      const index = new HistoryIndex(async () => [w.reports], s);
      const trend = await index.caseHistory('20261202-090000-2');
      assert.deepEqual(trend['TC-1#1#11#'].outcomes.map((o) => o.outcome), ['passed', 'passed']);
      assert.deepEqual(trend['TC-1#1#12#'].outcomes.map((o) => o.outcome), ['failed', 'failed']);
      assert.deepEqual(trend['TC-1#1#11#DEMF'].outcomes.map((o) => o.outcome), ['failed']);
      assert.equal(Object.values(trend).some((h) => h.flaky), false);
      assert.deepEqual((await index.outcomesOf({ caseId: 'TC-1', row: 1, testPointId: 12 }, { id: 'p1', name: null })).map((o) => o.outcome), ['failed', 'failed']);
    });

    it('counts an older run that saved only the profile name, and shows a run written from the terminal at once', async (t) => {
      const w = await workspace(t);
      await addRun(w.reports, '20261201-090000-1', { profileId: undefined, profile: 'UAT' }, [{ id: 'TC-1', outcome: 'failed' }]);
      await addRun(w.reports, '20261202-090000-2', { profileId: undefined, profile: 'Other' }, [{ id: 'TC-1', outcome: 'failed' }]);
      await addRun(w.reports, '20261203-090000-3', { profile: 'UAT' }, [{ id: 'TC-1', outcome: 'passed' }]);
      const s = await store(w.dbFile);
      t.after(() => s.close());
      const index = new HistoryIndex(async () => [w.reports], s);
      const trend = await index.caseHistory('20261203-090000-3');
      assert.deepEqual(trend['TC-1#1##'].outcomes.map((o) => o.runId), ['20261203-090000-3', '20261201-090000-1']);
      assert.equal(trend['TC-1#1##'].flaky, true);
      // The terminal rewrites a run's results inside its folder, which leaves the history folder's mtime alone.
      await addRun(w.reports, '20261203-090000-3', { profile: 'UAT' }, [{ id: 'TC-1', outcome: 'blocked' }]);
      assert.deepEqual((await index.outcomesOf({ caseId: 'TC-1', row: 1 }, { id: 'p1', name: 'UAT' })).map((o) => o.outcome), ['blocked', 'failed']);
    });
  });
}

describe('run index file', { skip: noSqlite }, () => {
  it('keeps what it read between app starts', async (t) => {
    const w = await workspace(t);
    await sampleRuns(w.reports);
    const first = await openRunIndexStore(w.dbFile, () => undefined, Sqlite);
    await syncRuns(first, w.history);
    first.close();
    const second = await openRunIndexStore(w.dbFile, () => undefined, Sqlite);
    t.after(() => second.close());
    assert.equal(second.kind, 'sqlite');
    assert.equal(second.load(w.history).size, 6);
  });

  it('is rebuilt from the folders when it is deleted', async (t) => {
    const w = await workspace(t);
    await sampleRuns(w.reports);
    const first = await openRunIndexStore(w.dbFile, () => undefined, Sqlite);
    const before = await new HistoryIndex(async () => [w.reports], first).list();
    first.close();
    await rm(join(w.root, 'app'), { recursive: true, force: true });
    await mkdir(join(w.root, 'app'));
    const second = await openRunIndexStore(w.dbFile, () => undefined, Sqlite);
    t.after(() => second.close());
    assert.equal(second.load(w.history).size, 0);
    assert.deepEqual(await new HistoryIndex(async () => [w.reports], second).list(), before);
  });

  it('replaces a damaged file and says so once', async (t) => {
    const w = await workspace(t);
    await sampleRuns(w.reports);
    await writeFile(w.dbFile, 'this is not a database'.repeat(200));
    const said: string[] = [];
    const s = await openRunIndexStore(w.dbFile, (m) => said.push(m), Sqlite);
    t.after(() => s.close());
    assert.equal(s.kind, 'sqlite');
    assert.equal(said.length, 1);
    assert.match(said[0], /replaced/);
    assert.equal((await new HistoryIndex(async () => [w.reports], s).list()).length, 6);
  });

  it('falls back to memory when no file can be made', async (t) => {
    const w = await workspace(t);
    const said: string[] = [];
    const s = await openRunIndexStore(join(w.root, 'no', 'such', 'folder', 'index.sqlite'), (m) => said.push(m), Sqlite);
    assert.equal(s.kind, 'memory');
    assert.match(said.join(' '), /read from the run folders/);
  });
});

describe('run index without node:sqlite', () => {
  it('is not loaded before Node 24, where it is missing or experimental', async () => {
    assert.equal(await loadSqlite('20.19.0'), undefined);
    assert.equal(await loadSqlite('22.13.0'), undefined);
  });

  it('keeps the index in memory', async () => {
    assert.equal((await openRunIndexStore('/unused', () => undefined, null)).kind, 'memory');
  });

  it('flags a case only when its last five live results both pass and fail', () => {
    const o = (...outcomes: string[]) => outcomes.map((outcome, i) => ({ runId: String(i), startedAt: '', outcome }));
    assert.equal(isFlaky(o('passed', 'failed')), true);
    assert.equal(isFlaky(o('passed', 'blocked', 'passed')), false);
    assert.equal(isFlaky(o('passed', 'passed', 'passed', 'passed', 'passed', 'failed')), false);
  });
});
