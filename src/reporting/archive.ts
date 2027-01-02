import { createHash, randomInt } from 'node:crypto';
import { constants, createReadStream } from 'node:fs';
import { copyFile, lstat, mkdir, open, readFile, rm, stat, unlink } from 'node:fs/promises';
import { hostname } from 'node:os';
import path, { basename, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { isTraceFile } from '../mcp/playwright-trace.js';
import type { TestResult } from '../testing/types.js';
import { REPORT_FILES, runId, RunHistory, totals, type RunMeta } from '../ui/history.js';
import { checkOutput, outputDirectory, writeOutput } from '../utils/generated-file.js';
import { runCost, writeReports } from './reporters.js';

export { runCost };

interface Evidence { path: string; sha256: string }
async function digest(path: string) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest('hex');
}

const EXPORT_LOCK_STALE_MS = 30_000;
const EXPORT_LOCK_TIMEOUT_MS = 10_000;

async function withExportLock(root: string, work: () => Promise<void>): Promise<void> {
  const lock = join(root, 'latest.lock');
  const deadline = Date.now() + EXPORT_LOCK_TIMEOUT_MS;
  for (;;) {
    try {
      const handle = await open(lock, 'wx');
      try {
        await work();
        return;
      } finally {
        await handle.close().catch(() => {});
        await unlink(lock).catch(() => {});
      }
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
      try {
        const info = await stat(lock);
        if (Date.now() - info.mtimeMs > EXPORT_LOCK_STALE_MS) {
          await unlink(lock).catch(() => {});
          continue;
        }
      } catch {
        continue;
      }
      if (Date.now() >= deadline) throw new Error('Timed out waiting to publish latest reports.');
      await new Promise((r) => setTimeout(r, 25));
    }
  }
}


export class RunArchive {
  private evidence: Evidence[] = [];
  constructor(readonly root: string, readonly id: string, readonly dir: string) {}

  static async start(reportDir: string, startedAt: string) {
    const root = resolve(reportDir);
    outputDirectory(join(root, 'history'));
    for (;;) {
      const id = runId(startedAt, randomInt(1_000_000));
      const dir = join(root, 'history', id);
      try { await mkdir(dir, { mode: 0o700 }); }
      catch (e) { if ((e as NodeJS.ErrnoException).code === 'EEXIST') continue; throw e; }
      const archive = new RunArchive(root, id, dir);
      await archive.checkpoint('running');
      return archive;
    }
  }

  /** Keep this archive through finalization and publication, including a prune started by another run. */
  async hold(): Promise<void> {
    // The owner is recorded so a prune can tell a live hold from one left by a crashed process.
    writeOutput(join(this.dir, 'retain.lock'), JSON.stringify({ pid: process.pid, host: hostname(), at: new Date().toISOString() }));
  }

  async release(): Promise<void> {
    await unlink(join(this.dir, 'retain.lock')).catch((e) => {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
    });
  }

  private async checkpoint(state: string, extra = {}) {
    writeOutput(join(this.dir, 'manifest.json'), JSON.stringify({ id: this.id, state, evidence: this.evidence, ...extra }, null, 2));
  }

  /** Snapshot shared recordings before the next iteration rewrites its data. */
  async capture(row: TestResult) {
    row.runId = this.id;
    const files = new Map<string, string>();
    for (const original of new Set([...row.artifacts, row.specFile, row.dataFile, ...row.steps.map(s => s.screenshotPath)])) {
      if (!original) continue;
      let file = resolve(original);
      if (!file.startsWith(this.dir + sep)) {
        const target = join(this.dir, 'recording', String(this.evidence.length));
        outputDirectory(target);
        const snapshot = join(target, basename(file));
        await copyFile(file, snapshot, constants.COPYFILE_EXCL);
        file = snapshot;
      }
      files.set(original, file);
      this.evidence.push({ path: relative(this.dir, file), sha256: await digest(file) });
    }
    row.artifacts = row.artifacts.map(f => files.get(f)!);
    if (row.specFile) {
      row.archivedSpecFile = files.get(row.specFile);
      row.specFile = resolve(row.specFile);
    }
    if (row.dataFile) {
      row.archivedDataFile = files.get(row.dataFile);
      row.dataFile = resolve(row.dataFile);
    }
    for (const step of row.steps) if (step.screenshotPath) step.screenshotPath = files.get(step.screenshotPath);
    await this.checkpoint('running');
  }

  async finish(results: TestResult[], meta: Omit<RunMeta, 'id' | 'totals'>, opts?: { publishLatest?: boolean }) {
    const paths = await writeReports(this.dir, results);
    const metrics = results.reduce((m, row) => {
      m.durationMs += row.durationMs;
      m.modelMs += row.usage?.modelMs ?? 0;
      m.turns += row.usage?.turns ?? 0;
      m.browserMs += row.metrics?.browserMs ?? 0;
      m.lookupMs += row.metrics?.lookupMs ?? 0;
      m.snapshots += row.metrics?.snapshots ?? 0;
      m.actions += row.metrics?.actions ?? 0;
      m.repeated += row.metrics?.repeated ?? 0;
      m.held += row.metrics?.held ?? 0;
      if (row.replay) m.replays++;
      if (row.replay?.outcome === 'passed') m.replayed++;
      return m;
    }, { durationMs: 0, modelMs: 0, turns: 0, browserMs: 0, lookupMs: 0, snapshots: 0, actions: 0, repeated: 0, held: 0, replays: 0, replayed: 0 });
    Object.assign(metrics, runCost(results));
    await this.checkpoint(meta.status, { metrics, resultsHash: await digest(paths.json) });
    writeOutput(join(this.dir, 'meta.json'), JSON.stringify({ ...meta, id: this.id, totals: totals(results), metrics }, null, 2));
    if (opts?.publishLatest !== false) {
      // The latest copies are compatibility exports. Serialize across concurrent runs so JSON/HTML/JUnit/latest.json stay coherent.
      await withExportLock(this.root, async () => {
        for (const name of [...REPORT_FILES, 'latest.json']) checkOutput(join(this.root, name));
        for (const name of REPORT_FILES) writeOutput(join(this.root, name), await readFile(join(this.dir, name)));
        writeOutput(join(this.root, 'latest.json'), JSON.stringify({ id: this.id }));
      });
    }
    await new RunHistory(async () => this.root).prune();
    return paths;
  }

  async fail(results: TestResult[], meta: Omit<RunMeta, 'id' | 'totals'>): Promise<boolean> {
    try {
      await this.finish(results, { ...meta, status: 'error' }, { publishLatest: false });
      return true;
    } catch {
      await rm(this.dir, { recursive: true, force: true }).catch(() => {});
      return false;
    }
  }
}

/** Whether `file` names something inside `dir`, by its path alone: no file is opened, so no server is contacted. */
export function insideFolder(dir: string, file: string, p: Pick<typeof path, 'resolve' | 'relative' | 'isAbsolute'> = path): boolean {
  const rel = p.relative(p.resolve(dir), p.resolve(dir, file));
  return rel !== '' && !/^\.\.(?:[\\/]|$)/.test(rel) && !p.isAbsolute(rel);
}

const OUTSIDE = "Evidence is named outside the run's own folder. Upload stopped.";

/** Refuses a link on the way from `dir` to `file`: a received run folder could lead to another computer that way. */
async function refuseLinks(dir: string, file: string): Promise<void> {
  let at = resolve(dir);
  for (const part of relative(at, resolve(file)).split(sep)) {
    at = join(at, part);
    if ((await lstat(at)).isSymbolicLink()) throw new Error(OUTSIDE);
  }
}

/**
 * A legacy result cannot establish the provenance of a mutable attachment. A browser recording that is gone (the app
 * deletes those of earlier versions) is left out of the row; any other missing file stops the upload.
 */
export async function verifyEvidence(dir: string, rows: TestResult[]) {
  const manifest = JSON.parse(await readFile(join(dir, 'manifest.json'), 'utf8')) as { id: string; resultsHash: string; evidence: Evidence[] };
  const files = new Set(rows.flatMap(r => r.artifacts));
  if ([...files].some(file => !insideFolder(dir, file)) || manifest.evidence.some(e => isAbsolute(e.path) || !insideFolder(dir, e.path))) {
    throw new Error(OUTSIDE);
  }
  if (manifest.resultsHash !== await digest(join(dir, 'results.json')) || rows.some(r => r.runId !== manifest.id)) {
    throw new Error('Saved results have changed. Review the original run before uploading.');
  }
  const gone = new Set<string>();
  for (const file of files) {
    const entry = manifest.evidence.find(e => resolve(dir, e.path) === resolve(file));
    if (!entry) throw new Error('Evidence is missing or changed. Upload stopped.');
    let sha256: string | undefined;
    try {
      await refuseLinks(dir, file);
      sha256 = await digest(file);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
      if (isTraceFile(file)) {
        gone.add(file);
        continue;
      }
    }
    if (sha256 !== entry.sha256) throw new Error('Evidence is missing or changed. Upload stopped.');
  }
  for (const row of rows) row.artifacts = row.artifacts.filter(file => !gone.has(file));
}
