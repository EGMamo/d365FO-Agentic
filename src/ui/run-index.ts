import { readFile, readdir, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { isRunId, type RunMeta } from './history.js';
import type { TestResult } from '../testing/types.js';

/**
 * A cache of what the run folders hold, so the app does not read every run's meta.json and results.json again on each
 * start. The folders stay the source of truth: the CLI and the workflow keep writing them as before, and every read
 * first checks each run's files by modified time and size and re-reads only the runs that changed. Deleting the cache
 * loses nothing; it is rebuilt from the folders on the next read.
 *
 * Where Node's built-in SQLite is a release candidate (Node 24 and later, which the desktop app ships), the cache is a
 * SQLite file in the app's own data folder, never in the workspace, which may be a synced OneDrive folder. Elsewhere
 * (Node 20 and 22, where it is missing or experimental) the cache lives in memory for the life of the process.
 */

/** One case result of a run, as much as the history views need. */
export interface IndexedCase {
  caseId: string;
  /** The parameter row; 1 for a case without parameters. */
  row: number;
  outcome: string;
  title: string;
  /** The Azure test point (one per test configuration) and legal entity it ran in, when known. */
  testPointId?: number;
  company?: string;
}

/** Which results of a case count as the same: the case and row, and when given, the test point and legal entity. */
export interface CaseContext {
  caseId: string;
  row: number;
  testPointId?: number;
  company?: string;
}

/** The key of a case result in `HistoryIndex.caseHistory`, the same one the Results page builds. */
export function caseKey(c: CaseContext): string {
  return `${c.caseId}#${c.row}#${c.testPointId ?? ''}#${c.company ?? ''}`;
}

export interface IndexedRun {
  meta: RunMeta;
  /** Empty when the run has no results.json. */
  cases: IndexedCase[];
}

interface Entry {
  stamp: string;
  run: IndexedRun;
}

/** Where the cached runs are kept. Each history folder is its own set. */
export interface RunIndexStore {
  readonly kind: 'sqlite' | 'memory';
  load(dir: string): Map<string, Entry>;
  /** Writes the changed runs and removes the gone ones of one folder in one go. */
  save(dir: string, changed: Array<[string, Entry]>, removed: string[]): void;
  close(): void;
}

export class MemoryStore implements RunIndexStore {
  readonly kind = 'memory' as const;
  private dirs = new Map<string, Map<string, Entry>>();

  load(dir: string): Map<string, Entry> {
    return new Map(this.dirs.get(dir) ?? []);
  }

  save(dir: string, changed: Array<[string, Entry]>, removed: string[]): void {
    const runs = this.dirs.get(dir) ?? new Map<string, Entry>();
    for (const [id, e] of changed) runs.set(id, e);
    for (const id of removed) runs.delete(id);
    this.dirs.set(dir, runs);
  }

  close(): void {
    this.dirs.clear();
  }
}

/** Bump when the stored shape changes: a file with another version is emptied and rebuilt from the folders. */
export const SCHEMA_VERSION = 1;

/** The part of node:sqlite this file uses. Typed here because the project's Node typings predate the module. */
interface SqliteStatement {
  run(...params: unknown[]): unknown;
  get(...params: unknown[]): Record<string, unknown> | undefined;
  all(...params: unknown[]): Array<Record<string, unknown>>;
}
interface SqliteDatabase {
  exec(sql: string): void;
  prepare(sql: string): SqliteStatement;
  close(): void;
}
type DatabaseCtor = new (path: string, options?: { timeout?: number }) => SqliteDatabase;

export class SqliteStore implements RunIndexStore {
  readonly kind = 'sqlite' as const;
  private readonly select: SqliteStatement;
  private readonly upsert: SqliteStatement;
  private readonly remove: SqliteStatement;

  private constructor(private readonly db: SqliteDatabase) {
    this.select = db.prepare('SELECT id, stamp, meta, cases FROM runs WHERE dir = ?');
    this.upsert = db.prepare('INSERT INTO runs (dir, id, stamp, meta, cases) VALUES (?, ?, ?, ?, ?) ON CONFLICT (dir, id) DO UPDATE SET stamp = excluded.stamp, meta = excluded.meta, cases = excluded.cases');
    this.remove = db.prepare('DELETE FROM runs WHERE dir = ? AND id = ?');
  }

  /**
   * Opens the cache file, or makes a new one. A file that fails its check or has another schema version is replaced:
   * it only ever holds what the folders hold. Throws when even a new file cannot be used.
   */
  static open(Database: DatabaseCtor, file: string): SqliteStore {
    let db: SqliteDatabase | undefined;
    try {
      db = new Database(file, { timeout: 2000 });
      const check = db.prepare('PRAGMA quick_check').get();
      if (check?.quick_check !== 'ok') throw new Error(`the cache file failed its check (${String(check?.quick_check)})`);
      db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;');
      db.exec('CREATE TABLE IF NOT EXISTS schema (version INTEGER NOT NULL)');
      const version = db.prepare('SELECT version FROM schema').get()?.version;
      if (version !== SCHEMA_VERSION) {
        db.exec('DROP TABLE IF EXISTS runs; DELETE FROM schema;');
        db.prepare('INSERT INTO schema (version) VALUES (?)').run(SCHEMA_VERSION);
      }
      db.exec('CREATE TABLE IF NOT EXISTS runs (dir TEXT NOT NULL, id TEXT NOT NULL, stamp TEXT NOT NULL, meta TEXT NOT NULL, cases TEXT NOT NULL, PRIMARY KEY (dir, id))');
      return new SqliteStore(db);
    } catch (e) {
      try { db?.close(); } catch { /* already unusable */ }
      throw e;
    }
  }

  load(dir: string): Map<string, Entry> {
    const out = new Map<string, Entry>();
    for (const r of this.select.all(dir)) {
      try {
        out.set(String(r.id), { stamp: String(r.stamp), run: { meta: JSON.parse(String(r.meta)) as RunMeta, cases: JSON.parse(String(r.cases)) as IndexedCase[] } });
      } catch {
        /* an unreadable row is read again from its folder */
      }
    }
    return out;
  }

  save(dir: string, changed: Array<[string, Entry]>, removed: string[]): void {
    if (!changed.length && !removed.length) return;
    this.db.exec('BEGIN');
    try {
      for (const [id, e] of changed) this.upsert.run(dir, id, e.stamp, JSON.stringify(e.run.meta), JSON.stringify(e.run.cases));
      for (const id of removed) this.remove.run(dir, id);
      this.db.exec('COMMIT');
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
  }

  close(): void {
    this.db.close();
  }
}

/** node:sqlite where it is a release candidate (Node 24 and later), else undefined. */
export async function loadSqlite(version = process.versions.node): Promise<DatabaseCtor | undefined> {
  if (Number(version.split('.')[0]) < 24) return undefined;
  try {
    // A variable specifier keeps TypeScript from resolving a module the project's typings do not have.
    const name = 'node:sqlite';
    return ((await import(name)) as { DatabaseSync?: DatabaseCtor }).DatabaseSync;
  } catch {
    return undefined;
  }
}

/**
 * The store for the app: the SQLite file when it can be used, after one attempt to replace a damaged file, otherwise
 * memory. Never throws; `log` hears once why the file is not used.
 */
export async function openRunIndexStore(file: string, log: (message: string) => void = (m) => console.warn(m), Database?: DatabaseCtor | null): Promise<RunIndexStore> {
  const ctor = Database === null ? undefined : Database ?? (await loadSqlite());
  if (!ctor) return new MemoryStore();
  try {
    return SqliteStore.open(ctor, file);
  } catch (first) {
    await Promise.all(['', '-wal', '-shm'].map((s) => rm(file + s, { force: true }).catch(() => undefined)));
    try {
      const store = SqliteStore.open(ctor, file);
      log(`[history] The run history cache was replaced (${(first as Error).message}). It is rebuilt from the run folders.`);
      return store;
    } catch (e) {
      log(`[history] The run history cache cannot be used (${(e as Error).message}). Run history is read from the run folders.`);
      return new MemoryStore();
    }
  }
}

/** Modified time and size of a file, or '-' when it is missing. */
async function fileStamp(path: string): Promise<string> {
  try {
    const s = await stat(path);
    return `${s.mtimeMs}:${s.size}`;
  } catch {
    return '-';
  }
}

function indexedCases(results: TestResult[]): IndexedCase[] {
  return results
    .filter((r) => typeof r?.testCaseId === 'string' && !(r as TestResult & { interrupted?: boolean }).interrupted)
    .map((r) => ({
      caseId: r.testCaseId, row: r.iteration?.row ?? 1, outcome: String(r.outcome), title: String(r.title ?? ''),
      ...(typeof r.testPointId === 'number' ? { testPointId: r.testPointId } : {}),
      ...(typeof r.company === 'string' && r.company ? { company: r.company } : {}),
    }));
}

/**
 * Brings the store up to date with one history folder and returns its runs, newest first. A run whose meta.json cannot
 * be read is left out, as the folder listing does.
 */
export async function syncRuns(store: RunIndexStore, historyDir: string): Promise<IndexedRun[]> {
  let names: string[];
  try {
    names = (await readdir(historyDir)).filter(isRunId);
  } catch {
    names = [];
  }
  const known = store.load(historyDir);
  const changed: Array<[string, Entry]> = [];
  const runs: IndexedRun[] = [];
  await Promise.all(names.map(async (id) => {
    const dir = join(historyDir, id);
    const stamp = `${await fileStamp(join(dir, 'meta.json'))}|${await fileStamp(join(dir, 'results.json'))}`;
    const hit = known.get(id);
    if (hit && hit.stamp === stamp) {
      runs.push(hit.run);
      return;
    }
    let meta: RunMeta;
    try {
      meta = JSON.parse(await readFile(join(dir, 'meta.json'), 'utf8')) as RunMeta;
    } catch {
      return;
    }
    let cases: IndexedCase[] = [];
    try {
      const results = JSON.parse(await readFile(join(dir, 'results.json'), 'utf8')) as TestResult[];
      if (Array.isArray(results)) cases = indexedCases(results);
    } catch {
      /* no results */
    }
    const run = { meta, cases };
    changed.push([id, { stamp, run }]);
    runs.push(run);
  }));
  const present = new Set(names);
  const removed = [...known.keys()].filter((id) => !present.has(id));
  try {
    store.save(historyDir, changed, removed);
  } catch (e) {
    // The runs were read from the folders; only the cache missed the update, and the next read tries again.
    console.warn(`[history] Could not update the run history cache: ${(e as Error).message}`);
  }
  return runs.sort((a, b) => b.meta.startedAt.localeCompare(a.meta.startedAt));
}

/** One earlier result of a case. */
export interface CaseOutcome {
  runId: string;
  startedAt: string;
  outcome: string;
}

/** Live runs only: a diagnostic run skips clicks and typing, so its outcome says nothing about the case. */
export function isLiveRun(m: RunMeta): boolean {
  return m.mode !== 'dry-run' && !m.args?.includes('--dry-run');
}

/** An environment: its permanent profile id, and its name for older runs that saved only the name. Both null: runs without a profile. */
export interface RunOwner {
  id: string | null;
  name: string | null;
}

/** Whether a run belongs to the environment. A run with a profile id is matched by id; an older one by its saved name. */
export function ownedBy(m: RunMeta, owner: RunOwner): boolean {
  if (m.profileId) return m.profileId === owner.id;
  if (m.profile) return m.profile === owner.name;
  return owner.id === null && owner.name === null;
}

/**
 * Results of a case in the live runs of one environment, newest first, up to `limit`. With `exact`, a result counts only
 * in the same test point and legal entity (a case run in two configurations is two histories); without it, a test point
 * or legal entity the context leaves out matches any.
 */
export function caseOutcomes(runs: IndexedRun[], ctx: CaseContext, owner: RunOwner, limit: number, exact = true): CaseOutcome[] {
  const same = (a: unknown, b: unknown) => (exact || b !== undefined ? a === b : true);
  const out: CaseOutcome[] = [];
  for (const r of runs) {
    if (!isLiveRun(r.meta) || !ownedBy(r.meta, owner)) continue;
    const c = r.cases.find((x) => x.caseId === ctx.caseId && x.row === ctx.row && same(x.testPointId, ctx.testPointId) && same(x.company, ctx.company));
    if (c) out.push({ runId: r.meta.id, startedAt: r.meta.startedAt, outcome: c.outcome });
    if (out.length >= limit) break;
  }
  return out;
}

/** How many recent live results decide whether a case is flaky. */
export const FLAKY_WINDOW = 5;

/** A case is flaky when its last few live results include both a pass and a fail. */
export function isFlaky(outcomes: CaseOutcome[]): boolean {
  const recent = outcomes.slice(0, FLAKY_WINDOW).map((o) => o.outcome);
  return recent.includes('passed') && recent.includes('failed');
}
