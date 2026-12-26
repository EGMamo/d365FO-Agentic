import { basename, dirname, join, resolve } from 'node:path';
import { readFile } from 'node:fs/promises';
import { assertPublishable } from '../core/verdict.js';
import { isRunId, type RunMeta } from '../ui/history.js';
import { verifyEvidence } from './archive.js';
import { checkResults } from './results-file.js';
import type { TestResult } from '../testing/types.js';

export async function readSavedResults(input: string, legacyLive = false) {
  const path = resolve(input);
  const results = checkResults(JSON.parse(await readFile(path, 'utf8')));
  let dir = dirname(path);
  const id = results[0]?.runId;
  if (id && !isRunId(id)) throw new Error('Invalid saved run ID.');
  if (id && dir !== resolve(dir, '..', id)) dir = join(dir, 'history', id);
  let meta: RunMeta | undefined;
  try { meta = JSON.parse(await readFile(join(dir, 'meta.json'), 'utf8')); }
  catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e; }
  const mode = meta?.args?.includes('--dry-run') ? 'dry-run' : meta?.mode ?? (legacyLive ? 'live' : undefined);
  assertPublishable(results, mode, meta?.status);
  let legacyHistoryDir: string | undefined;
  if (id) {
    if (!meta || meta.id !== id || JSON.stringify(results) !== JSON.stringify(JSON.parse(await readFile(join(dir, 'results.json'), 'utf8')))) {
      throw new Error('Could not match results to their original run.');
    }
    await verifyEvidence(dir, results);
  } else {
    if (meta && isRunId(meta.id) && dir === resolve(dir, '..', meta.id) && path === join(dir, 'results.json')) {
      legacyHistoryDir = dir;
    }
    // Mutable legacy paths may now refer to a different case execution.
    if (results.some(r => r.artifacts?.length)) console.warn('Legacy evidence is unavailable. Only outcomes will be uploaded.');
    for (const row of results) { row.executionMode ??= 'live'; row.artifacts = []; }
  }
  return { results, meta, dir: id ? dir : legacyHistoryDir };
}

/**
 * The passed cases of earlier runs, oldest run first, for the values they recorded. A run that stopped early counts too:
 * what its passed cases made is there. `repeated` cases are left out: the new run makes their values again, and the old
 * ones may be used up. Refuses a run of another company or environment, and a dry run.
 */
export async function readEarlierRuns(inputs: readonly string[], here: Pick<RunMeta, 'company' | 'environment'>, repeated: ReadonlySet<string> = new Set()): Promise<TestResult[]> {
  const runs = await Promise.all(inputs.map(async (input) => {
    const path = resolve(input);
    const results = checkResults(JSON.parse(await readFile(path, 'utf8')));
    const id = results[0]?.runId;
    const dir = dirname(path);
    const inHistory = id && isRunId(id) && id !== basename(dir) ? join(dir, 'history', id) : dir;
    let meta: RunMeta;
    try {
      meta = JSON.parse(await readFile(join(inHistory, 'meta.json'), 'utf8')) as RunMeta;
    } catch {
      throw new Error(`Cannot tell which company and mode ${input} was run with: its meta.json is missing or unreadable.`);
    }
    if (meta.mode !== 'live') throw new Error(`${input} is not from a live run, so its cases made nothing to use.`);
    for (const [what, theirs, ours] of [['company', meta.company, here.company], ['environment', meta.environment, here.environment]] as const) {
      if (theirs && ours && theirs.toLowerCase() !== ours.toLowerCase()) throw new Error(`${input} was run in ${what} ${theirs}, not ${ours}.`);
    }
    return { at: meta.startedAt, results: results.filter((r) => r.outcome === 'passed' && !r.interrupted && !repeated.has(r.testCaseId)).map((r) => ({ company: meta.company, ...r })) };
  }));
  return runs.sort((a, b) => a.at.localeCompare(b.at)).flatMap((r) => r.results);
}
