import { dirname, join, resolve } from 'node:path';
import { readFile } from 'node:fs/promises';
import { assertPublishable } from '../core/verdict.js';
import { isRunId, type RunMeta } from '../ui/history.js';
import type { TestResult } from '../testing/types.js';
import { verifyEvidence } from './archive.js';

export async function readSavedResults(input: string, legacyLive = false) {
  const path = resolve(input);
  const results = JSON.parse(await readFile(path, 'utf8')) as TestResult[];
  if (!Array.isArray(results)) throw new Error('Expected a results.json array.');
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
