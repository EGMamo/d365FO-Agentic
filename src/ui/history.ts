import { atomicWrite } from '../utils/atomic.js';
import { copyFile, mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { hostname } from 'node:os';
import { join } from 'node:path';
import type { RunSource } from '../core/runner.js';
import type { TestResult } from '../testing/types.js';
import { MemoryStore, caseKey, caseOutcomes, isFlaky, syncRuns, type CaseContext, type CaseOutcome, type IndexedRun, type RunIndexStore, type RunOwner } from './run-index.js';

/**
 * Keeps a copy of every finished run's reports under `<report dir>/history/<run id>/` so the UI can list earlier
 * runs, reopen their reports and upload any of them to Azure DevOps later. The CLI itself keeps writing the latest
 * reports to the report folder, unchanged.
 */
export const REPORT_FILES = ['results.json', 'report.html', 'results.junit.xml'] as const;
export type ReportFile = (typeof REPORT_FILES)[number];
/** A hold from another machine, or one that cannot be read, expires after this long. */
export const RETAIN_LOCK_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * Whether a run's retain.lock still protects it. A lock written on this machine expires as soon as its process
 * is gone, so a crash mid-run does not keep that run out of pruning for ever.
 */
export async function retainHeld(path: string, now = Date.now()): Promise<boolean> {
  let raw: string;
  let modified: number;
  try {
    [raw, modified] = await Promise.all([readFile(path, 'utf8'), stat(path).then((s) => s.mtimeMs)]);
  } catch {
    return false;
  }
  let owner: { pid?: unknown; host?: unknown } = {};
  try { owner = JSON.parse(raw); } catch { /* an older, empty lock */ }
  if (typeof owner.pid === 'number' && owner.host === hostname()) {
    try {
      process.kill(owner.pid, 0);
      return true;
    } catch (e) {
      // EPERM means the process exists but belongs to another user.
      return (e as NodeJS.ErrnoException).code === 'EPERM';
    }
  }
  return now - modified < RETAIN_LOCK_MAX_AGE_MS;
}

const RUN_ID = /^\d{8}-\d{6}-\d{1,6}$/;
export const MAX_KEPT = 200;

export interface RunMeta {
  id: string;
  status: string;
  args: string[];
  /** Absent on older runs and jobs that failed before discovery. */
  source?: RunSource;
  company?: string;
  /** The host name of the F&O environment. */
  environment?: string;
  destination?: string;
  /** Run totals: durations and counts, and the estimated model cost (`costUsd`, `unpricedCases`, `priceSource`). */
  metrics?: Record<string, number | string>;
  publishWarnings?: string[];
  publishState?: 'pending' | 'publishing' | 'completed' | 'partial' | 'uncertain';
  /** The profile the run belongs to (display name when it ran) and its permanent id. Uploads use this profile. */
  profile?: string | null;
  profileId?: string | null;
  /** The AI model setup the run used. */
  model?: string | null;
  modelId?: string | null;
  mode?: 'dry-run' | 'live';
  /** Where the run was started: the app or the terminal. */
  origin?: 'app' | 'cli';
  startedAt: string;
  finishedAt?: string;
  totals?: { total: number; passed: number; failed: number; blocked: number; skipped: number };
  upload?: { runId?: number; url?: string; at: string };
}

export const isRunId = (id: string): boolean => RUN_ID.test(id);

export function runId(startedAt: string, seq: number): string {
  const d = new Date(startedAt);
  const p = (n: number, w = 2) => String(n).padStart(w, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}-${seq}`;
}

export function totals(results: TestResult[]): NonNullable<RunMeta['totals']> {
  const count = (o: string) => results.filter((r) => r.outcome === o).length;
  return { total: results.length, passed: count('passed'), failed: count('failed'), blocked: count('blocked'), skipped: count('skipped') };
}

export class RunHistory {
  constructor(private readonly reportDir: () => Promise<string>) {}

  private async dir(): Promise<string> {
    return join(await this.reportDir(), 'history');
  }

  historyDir(): Promise<string> {
    return this.dir();
  }

  /**
   * Copies the reports a run just wrote. Reports older than the run's start are not its own (the run failed
   * before writing any), so only the metadata is kept then.
   */
  async record(meta: Omit<RunMeta, 'id' | 'totals'>, seq: number): Promise<RunMeta> {
    const src = await this.reportDir();
    const id = runId(meta.startedAt, seq);
    const dest = join(await this.dir(), id);
    await mkdir(dest, { recursive: true });
    const started = new Date(meta.startedAt).getTime();
    let full: RunMeta = { ...meta, id };
    // The fallback is only for legacy CLIs. Never adopt another execution's latest export.
    const archived = await readFile(join(src, 'results.json'), 'utf8')
      .then(text => !!JSON.parse(text)?.[0]?.runId).catch(() => false);
    for (const f of archived ? [] : REPORT_FILES) {
      try {
        if (Math.ceil((await stat(join(src, f))).mtimeMs) < started) continue;
        await copyFile(join(src, f), join(dest, f));
        if (f === 'results.json') full = { ...full, totals: totals(JSON.parse(await readFile(join(dest, f), 'utf8')) as TestResult[]) };
      } catch {
        /* the run wrote no such report */
      }
    }
    await writeFile(join(dest, 'meta.json'), JSON.stringify(full, null, 2));
    await this.prune();
    return full;
  }

  async list(): Promise<RunMeta[]> {
    let names: string[];
    try {
      names = (await readdir(await this.dir())).filter(isRunId);
    } catch {
      return [];
    }
    const out: RunMeta[] = [];
    for (const n of names) {
      const m = await this.meta(n);
      if (m) out.push(m);
    }
    return out.sort((a, b) => b.startedAt.localeCompare(a.startedAt));
  }

  async meta(id: string): Promise<RunMeta | undefined> {
    if (!isRunId(id)) return undefined;
    try {
      return JSON.parse(await readFile(join(await this.dir(), id, 'meta.json'), 'utf8')) as RunMeta;
    } catch {
      return undefined;
    }
  }

  async update(id: string, patch: Partial<RunMeta>): Promise<void> {
    const m = await this.meta(id);
    if (!m) return;
    await atomicWrite(join(await this.dir(), id, 'meta.json'), JSON.stringify({ ...m, ...patch, id }, null, 2));
  }

  /** Absolute path of one of a run's report files, if it exists. */
  async file(id: string, name: ReportFile): Promise<string | undefined> {
    if (!isRunId(id) || !REPORT_FILES.includes(name)) return undefined;
    const p = join(await this.dir(), id, name);
    try {
      await stat(p);
      return p;
    } catch {
      return undefined;
    }
  }

  async delete(id: string): Promise<boolean> {
    if (!isRunId(id)) return false;
    await rm(join(await this.dir(), id), { recursive: true, force: true });
    return true;
  }

  async prune(): Promise<void> {
    const root = await this.reportDir();
    const keep = new Set<string>();
    try {
      const latest = JSON.parse(await readFile(join(root, 'latest.json'), 'utf8')) as { id?: unknown };
      if (typeof latest.id === 'string' && isRunId(latest.id)) keep.add(latest.id);
    } catch { /* no latest pointer yet */ }
    let names: string[] = [];
    try { names = (await readdir(await this.dir())).filter(isRunId); } catch { /* no history yet */ }
    const dir = await this.dir();
    await Promise.all(names.map(async (id) => {
      // An interrupted upload keeps its lock until someone checks Azure, so publish.lock always protects the run.
      try {
        await stat(join(dir, id, 'publish.lock'));
        keep.add(id);
        return;
      } catch { /* not publishing */ }
      if (await retainHeld(join(dir, id, 'retain.lock'))) keep.add(id);
    }));
    const all = await this.list();
    for (const old of all.slice(MAX_KEPT)) {
      if (keep.has(old.id)) continue;
      if (old.publishState && old.publishState !== 'completed') continue;
      await this.delete(old.id);
    }
  }
}

/**
 * Runs of every profile together. Each profile keeps its own report folder (`reports/<profile id>`), so the app, which
 * shows the runs of all profiles, reads them all; a run is found by its id in whichever folder holds it.
 */
export class HistoryIndex {
  /**
   * Each folder's runs, kept while its history folder is unchanged: a new or deleted run changes the folder's mtime,
   * and changes made through this index (update, delete) drop the cache. Saves reading every meta.json per request.
   */
  private cache = new Map<string, { mtimeMs: number; at: number; runs: IndexedRun[] }>();
  /** A run written from the terminal changes files inside a run folder too, so a cached list is also re-read after this long. */
  static readonly TTL_MS = 15_000;

  /** `store` keeps what each run folder held between reads (and, as a SQLite file, between app starts); see run-index.ts. */
  constructor(private readonly reportDirs: () => Promise<string[]>, private readonly store: RunIndexStore = new MemoryStore()) {}

  private async each(): Promise<RunHistory[]> {
    return [...new Set(await this.reportDirs())].map((d) => new RunHistory(async () => d));
  }

  /**
   * One folder's runs. `fresh` re-checks every run's files (cheap: two stats a run, and only changed runs are read), so
   * the lists and outcomes the pages ask for are never stale; lookups by id inside one request may use the cached list.
   */
  private async runsOf(h: RunHistory, fresh = false): Promise<IndexedRun[]> {
    const dir = await h.historyDir();
    let mtimeMs: number;
    try {
      mtimeMs = (await stat(dir)).mtimeMs;
    } catch {
      this.cache.delete(dir);
      return [];
    }
    const hit = this.cache.get(dir);
    if (!fresh && hit && hit.mtimeMs === mtimeMs && Date.now() - hit.at < HistoryIndex.TTL_MS) return hit.runs;
    const runs = await syncRuns(this.store, dir);
    this.cache.set(dir, { mtimeMs, at: Date.now(), runs });
    return runs;
  }

  /** Every run with its case results, of every folder, newest first. */
  private async indexed(fresh = false): Promise<IndexedRun[]> {
    const seen = new Set<string>();
    const out: IndexedRun[] = [];
    for (const h of await this.each()) {
      for (const r of await this.runsOf(h, fresh)) {
        if (seen.has(r.meta.id)) continue;
        seen.add(r.meta.id);
        out.push(r);
      }
    }
    return out.sort((a, b) => b.meta.startedAt.localeCompare(a.meta.startedAt));
  }

  /** Forget cached lists, for example when a run has just been saved. */
  invalidate(): void {
    this.cache.clear();
  }

  async list(): Promise<RunMeta[]> {
    return (await this.indexed(true)).map((r) => r.meta);
  }

  /** Which index this history uses: a SQLite file, or memory where node:sqlite cannot be used. */
  get storeKind(): RunIndexStore['kind'] {
    return this.store.kind;
  }

  close(): void {
    this.cache.clear();
    this.store.close();
  }

  /**
   * The earlier live results of every case in a run, newest first and the run itself included (when live), in the same
   * environment, test point and legal entity, with whether each case is flaky. Keyed by `caseKey`.
   */
  async caseHistory(id: string, limit = 10): Promise<Record<string, { outcomes: CaseOutcome[]; flaky: boolean }>> {
    const all = await this.indexed(true);
    const at = all.findIndex((r) => r.meta.id === id);
    if (at < 0) return {};
    const me = all[at];
    const owner = { id: me.meta.profileId ?? null, name: me.meta.profile ?? null };
    const upTo = all.slice(at);
    const out: Record<string, { outcomes: CaseOutcome[]; flaky: boolean }> = {};
    for (const c of me.cases) {
      const outcomes = caseOutcomes(upTo, c, owner, limit);
      out[caseKey(c)] = { outcomes, flaky: isFlaky(outcomes) };
    }
    return out;
  }

  /** The latest live results of one case in one environment, newest first. */
  async outcomesOf(ctx: CaseContext, owner: RunOwner, limit = 20): Promise<CaseOutcome[]> {
    return caseOutcomes(await this.indexed(true), ctx, owner, limit, false);
  }

  private async holder(id: string): Promise<RunHistory | undefined> {
    if (!isRunId(id)) return undefined;
    for (const h of await this.each()) if ((await this.runsOf(h)).some((r) => r.meta.id === id) || (await h.meta(id))) return h;
    return undefined;
  }

  async meta(id: string): Promise<RunMeta | undefined> {
    return (await this.holder(id))?.meta(id);
  }

  async file(id: string, name: ReportFile): Promise<string | undefined> {
    return (await this.holder(id))?.file(id, name);
  }

  async update(id: string, patch: Partial<RunMeta>): Promise<void> {
    const h = await this.holder(id);
    if (!h) return;
    await h.update(id, patch);
    this.cache.delete(await h.historyDir());
  }

  async delete(id: string): Promise<boolean> {
    const h = await this.holder(id);
    if (!h) return false;
    this.cache.delete(await h.historyDir());
    return h.delete(id);
  }

  /** The run before this one in the same environment that has results, for a comparison. */
  async previous(id: string): Promise<RunMeta | undefined> {
    const all = await this.list();
    const at = all.findIndex((m) => m.id === id);
    if (at < 0) return undefined;
    const me = all[at];
    const owner = me.profileId ?? me.profile ?? null;
    for (const m of all.slice(at + 1)) {
      if (m.mode === 'dry-run' || m.args?.includes('--dry-run') || m.status === 'error' || m.status === 'stopped') continue;
      if (m.destination && me.destination && m.destination !== me.destination) continue;
      if ((m.profileId ?? m.profile ?? null) === owner && m.totals?.total && (await this.file(m.id, 'results.json'))) return m;
    }
    return undefined;
  }
}
