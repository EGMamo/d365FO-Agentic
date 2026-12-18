import { join } from 'node:path';
import { open, readFile, unlink } from 'node:fs/promises';
import { atomicWrite } from '../utils/atomic.js';
import type { RunMeta } from '../ui/history.js';

export interface Publication {
  target: string;
  state: 'publishing' | 'completed' | 'partial' | 'uncertain';
  runId?: number;
  url?: string;
  ids?: number[];
  details?: boolean;
  attached: string[];
  pending?: string;
  warnings: string[];
}
export interface Receipt { runId: number; url: string; warnings: string[] }

/** True when Azure DevOps confirmed a pre-write rejection (validation or auth), never a lost reply. */
export function isConfirmedWriteRejection(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /^Azure DevOps (400|401|403|404|413) |^Azure DevOps refused /.test(message);
}

/** Checkpoint before every non-repeatable operation. A lost reply requires reconciliation. */
export async function publishOnce(dir: string | undefined, target: string,
  work: (state: Publication, checkpoint: (pending?: string) => Promise<void>) => Promise<Receipt>) {
  let state: Publication = { target, state: 'publishing', attached: [], warnings: [] };
  if (!dir) return work(state, async () => {});
  const lock = join(dir, 'publish.lock');
  const path = join(dir, 'publication.json');
  const metaPath = join(dir, 'meta.json');
  const handle = await open(lock, 'wx').catch(() => { throw new Error('Publishing is already locked. Check for an interrupted upload.'); });
  try {
    const meta = JSON.parse(await readFile(metaPath, 'utf8')) as RunMeta;
    try { state = JSON.parse(await readFile(path, 'utf8')); }
    catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e; }
    if (state.target !== target) throw new Error('The upload destination changed. Check the original project and plan.');
    if (state.pending || state.state === 'uncertain') throw new Error(`Check Azure run ${state.runId ?? 'creation'} before retrying. Unconfirmed operation: ${state.pending}.`);
    if (state.state === 'completed' && state.runId) {
      const url = state.url ?? meta.upload?.url;
      if (!url) throw new Error('Check the saved Azure receipt before retrying.');
      if (meta.publishState !== 'completed' || !meta.upload) {
        meta.publishState = 'completed';
        meta.publishWarnings = state.warnings;
        meta.upload = { runId: state.runId, url, at: new Date().toISOString() };
        await atomicWrite(metaPath, JSON.stringify(meta, null, 2));
      }
      return { runId: state.runId, url, warnings: state.warnings };
    }
    state.state = 'publishing';
    const checkpoint = async (pending?: string) => {
      state.pending = pending;
      meta.publishState = state.state;
      meta.publishWarnings = state.warnings;
      await atomicWrite(path, JSON.stringify(state, null, 2));
      await atomicWrite(metaPath, JSON.stringify(meta, null, 2));
    };
    await checkpoint();
    try {
      const result = await work(state, checkpoint);
      state.state = 'completed';
      state.url = result.url;
      meta.upload = { runId: result.runId, url: result.url, at: new Date().toISOString() };
      await checkpoint();
      return result;
    } catch (e) {
      if (state.state === 'completed') throw e;
      // Authentication or validation rejected a write before it could be accepted.
      if (isConfirmedWriteRejection(e)) state.pending = undefined;
      state.state = state.pending ? 'uncertain' : 'partial';
      await checkpoint(state.pending);
      throw e;
    }
  } finally { await handle.close(); await unlink(lock); }
}

export type AzureResult = { id: number; testCase?: { id: string }; testPoint?: { id: string }; automatedTestName?: string };

/**
 * Results - Add is typed as TestCaseResult[] and also sampled as { count, value }
 * (https://learn.microsoft.com/en-us/rest/api/azure/devops/test/results/add?view=azure-devops-rest-7.1).
 * A numeric count that disagrees with value is not a list that can be matched.
 */
export function addedResults(body: unknown): AzureResult[] {
  if (Array.isArray(body)) return body as AzureResult[];
  if (!body || typeof body !== 'object') return [];
  const wrapped = body as { count?: unknown; value?: unknown };
  if (!Array.isArray(wrapped.value)) return [];
  if (typeof wrapped.count === 'number' && wrapped.count !== wrapped.value.length) return [];
  return wrapped.value as AzureResult[];
}

export function matchResultIds(sent: AzureResultKey[], received: AzureResult[]) {
  if (received.length !== sent.length) throw new Error('Azure returned an incomplete result list.');
  const ids = sent.map(item => {
    const matches = received.filter(result => {
      if (result.testPoint?.id && item.testPoint) return String(result.testPoint.id) === item.testPoint.id;
      if (result.testCase?.id && item.testCase) return String(result.testCase.id) === item.testCase.id;
      return result.automatedTestName ? result.automatedTestName === item.automatedTestName : sent.length === 1;
    });
    if (matches.length !== 1 || !Number.isSafeInteger(matches[0].id)) throw new Error('Cannot match Azure result to a unique case.');
    return matches[0].id;
  });
  if (new Set(ids).size !== ids.length) throw new Error('Azure returned duplicate result IDs.');
  return ids;
}
type AzureResultKey = Omit<AzureResult, 'id'>;
