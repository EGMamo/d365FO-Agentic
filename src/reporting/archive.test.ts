import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it } from 'node:test';
import { publishOnce } from '../devops/publication.js';
import type { TestResult } from '../testing/types.js';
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
