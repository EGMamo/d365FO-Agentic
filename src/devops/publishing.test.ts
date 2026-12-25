import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { AzureDevOpsClient, worstOutcome } from './client.js';
import { addedResults } from './publication.js';
import type { AppConfig } from '../config/index.js';
import { RunArchive } from '../reporting/archive.js';
import type { TestResult } from '../testing/types.js';

const cfg = { AZDO_ORG_URL: 'https://dev.azure.com/contoso', AZDO_PROJECT: 'ERP', AZDO_PAT: 'pat', AZDO_AUTH: 'pat', AZDO_HTTP_TIMEOUT_MS: 5000, AZDO_HTTP_MAX_RETRIES: 0, AZDO_HTTP_RETRY_BASE_MS: 1 } as AppConfig;
const row = (n: number, outcome: TestResult['outcome']): TestResult => ({
  executionMode: 'live', testCaseId: '38', title: 'Create order', rev: 4, testPointId: 12, iteration: { row: n, count: 2 }, outcome,
  runState: outcome === 'passed' ? 'completed' : 'failed', startedAt: `2026-01-01T00:00:0${n}.000Z`, finishedAt: `2026-01-01T00:00:0${n + 1}.000Z`, durationMs: 1000,
  steps: [{ index: 1, status: outcome === 'passed' ? 'passed' : 'failed', actionPath: '0000000b0000000f', observed: `row ${n}`, durationMs: 1000 }], artifacts: [],
  ...(outcome === 'failed' ? { errorMessage: 'wrong status' } : {}),
});

async function publish(rejectDetails = false): Promise<Array<{ method: string; url: string; body: any }>> {
  const calls: Array<{ method: string; url: string; body: any }> = [];
  let detailPatches = 0;
  globalThis.fetch = (async (input: string, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ method, url, body });
    const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } });
    if (method === 'POST' && /\/_apis\/test\/runs\?/.test(url)) return json({ id: 55, url: 'run' });
    if (method === 'POST' && /\/Runs\/55\/results\?/.test(url)) return json({ value: [{ id: 900 }] });
    if (method === 'PATCH' && /\/Runs\/55\/results\?/.test(url)) {
      if (rejectDetails && detailPatches++ === 0) return json({ message: 'iterationDetails unsupported' }, 400);
      return json({ value: [] });
    }
    if (method === 'PATCH' && /\/_apis\/test\/runs\/55\?/.test(url)) return json({ id: 55 });
    throw new Error(`Unexpected request ${method} ${url}`);
  }) as typeof fetch;
  const uploaded = await new AzureDevOpsClient(cfg).publishResults('7', [row(1, 'passed'), row(2, 'failed')]);
  assert.equal(uploaded.runId, 55);
  return calls;
}

describe('Azure DevOps iteration publishing', () => {
  const realFetch = globalThis.fetch;
  afterEach(() => { globalThis.fetch = realFetch; });

  it('creates one case result with a failed worst-outcome rollup and per-row actionResults', async () => {
    const calls = await publish();
    const create = calls.find((c) => c.method === 'POST' && /Runs\/55\/results/.test(c.url))!;
    assert.equal(create.body.length, 1, 'rows must not create duplicate case results');
    assert.equal(create.body[0].outcome, 'Failed');
    assert.equal(create.body[0].testCase.id, '38');
    assert.equal(create.body[0].testCaseRevision, 4);
    assert.equal(create.body[0].testPoint.id, '12');
    assert.equal(create.body[0].testCaseTitle, 'Create order');
    const patch = calls.find((c) => c.method === 'PATCH' && /Runs\/55\/results/.test(c.url))!;
    assert.equal(patch.body[0].iterationDetails.length, 2);
    assert.deepEqual(patch.body[0].iterationDetails.map((i: any) => [i.id, i.outcome]), [[1, 'Passed'], [2, 'Failed']]);
    assert.equal(patch.body[0].iterationDetails[0].actionResults[0].actionPath, '0000000b0000000f');
    assert.equal(patch.body[0].iterationDetails[1].actionResults[0].iterationId, 2);
  });

  it('falls back to case-level outcomes when the API rejects iteration details', async () => {
    const calls = await publish(true);
    const patches = calls.filter((c) => c.method === 'PATCH' && /Runs\/55\/results/.test(c.url));
    assert.equal(patches.length, 2);
    assert.equal(patches[0].body[0].iterationDetails.length, 2);
    assert.equal(patches[1].body[0].iterationDetails, undefined);
    assert.equal(patches[1].body[0].outcome, 'Failed');
  });

  it('uses a deterministic worst outcome', () => {
    assert.equal(worstOutcome([row(1, 'passed'), row(2, 'blocked')]), 'blocked');
    assert.equal(worstOutcome([row(1, 'skipped'), row(2, 'passed')]), 'skipped', 'a case with a row that did not run has not passed');
    assert.equal(worstOutcome([row(1, 'skipped'), row(2, 'failed')]), 'failed');
    assert.equal(worstOutcome([row(1, 'passed'), row(2, 'passed')]), 'passed');
    assert.equal(worstOutcome([row(1, 'skipped'), row(2, 'skipped')]), 'skipped');
  });

  it('reads back omitted identifiers on multi-case uploads, uses unique automatedTestName, and keeps failed read-backs uncertain', async (t) => {
    const dir = await mkdtemp(join(tmpdir(), 'pub-multi-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const run = await RunArchive.start(dir, new Date().toISOString());
    await writeFile(join(run.dir, 'meta.json'), '{}');

    const localA: TestResult = { ...row(1, 'passed'), testCaseId: 'TC-ALPHA', title: 'Same display title', testPointId: undefined, rev: undefined };
    const localB: TestResult = { ...row(1, 'failed'), testCaseId: 'TC-BETA', title: 'Same display title', testPointId: undefined, rev: undefined };
    let posted: any[] = [];
    const patches: any[] = [];
    let failReadback = false;
    globalThis.fetch = (async (input: string, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } });
      if (method === 'POST' && /\/_apis\/test\/runs\?/.test(url)) return json({ id: 77, url: 'run' });
      if (method === 'POST' && /\/Runs\/77\/results\?/.test(url)) {
        posted = body;
        return json({ value: [{ id: 902 }, { id: 901 }] });
      }
      if (method === 'GET' && /\/Runs\/77\/results\/901\?/.test(url)) {
        if (failReadback) return new Response('unauthorized', { status: 401 });
        return json({ id: 901, automatedTestName: 'TC-ALPHA' });
      }
      if (method === 'GET' && /\/Runs\/77\/results\/902\?/.test(url)) {
        return json({ id: 902, automatedTestName: 'TC-BETA' });
      }
      if (method === 'PATCH' && /\/Runs\/77\/results\?/.test(url)) { patches.push(body); return json({ value: [] }); }
      if (method === 'PATCH' && /\/_apis\/test\/runs\/77\?/.test(url)) return json({ id: 77 });
      throw new Error(`Unexpected request ${method} ${url}`);
    }) as typeof fetch;

    const receipt = await new AzureDevOpsClient(cfg).publishResults('7', [localA, localB], run.dir);
    assert.equal(receipt.runId, 77);
    assert.deepEqual(posted.map((p) => [p.automatedTestName, p.testCaseTitle]), [
      ['TC-ALPHA', 'Same display title'],
      ['TC-BETA', 'Same display title'],
    ]);

    // Failed read-back must keep the publication uncertain so a retry cannot repeat the accepted POST.
    const uncertainRun = await RunArchive.start(dir, new Date().toISOString());
    await writeFile(join(uncertainRun.dir, 'meta.json'), '{}');
    failReadback = true;
    let postCount = 0;
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async (input: string, init?: RequestInit) => {
      if ((init?.method ?? 'GET') === 'POST' && /\/results\?/.test(String(input))) postCount++;
      return origFetch(input, init);
    }) as typeof fetch;
    await assert.rejects(new AzureDevOpsClient(cfg).publishResults('7', [localA, localB], uncertainRun.dir), /reading back result/);
    await assert.rejects(new AzureDevOpsClient(cfg).publishResults('7', [localA, localB], uncertainRun.dir), /Unconfirmed operation: add results/);
    assert.equal(postCount, 1);
  });

  it('matches an out-of-order raw Add Results array and does not repeat the accepted POST', async (t) => {
    assert.deepEqual(addedResults([{ id: 902, automatedTestName: 'TC-BETA' }, { id: 901, automatedTestName: 'TC-ALPHA' }]).map((r) => r.id), [902, 901]);
    assert.deepEqual(addedResults({ count: 2, value: [{ id: 901 }, { id: 902 }] }).map((r) => r.id), [901, 902]);
    assert.deepEqual(addedResults({ count: 1, value: [{ id: 901 }, { id: 902 }] }), []);
    assert.deepEqual(addedResults({ id: 901 }), []);

    const dir = await mkdtemp(join(tmpdir(), 'pub-raw-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const run = await RunArchive.start(dir, new Date().toISOString());
    await writeFile(join(run.dir, 'meta.json'), '{}');
    const localA: TestResult = { ...row(1, 'passed'), testCaseId: 'TC-ALPHA', title: 'Same display title', testPointId: undefined, rev: undefined };
    const localB: TestResult = { ...row(1, 'failed'), testCaseId: 'TC-BETA', title: 'Same display title', testPointId: undefined, rev: undefined };
    let resultPosts = 0;
    let readBacks = 0;
    const patches: any[] = [];
    globalThis.fetch = (async (input: string, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } });
      if (method === 'POST' && /\/_apis\/test\/runs\?/.test(url)) return json({ id: 77, url: 'run' });
      if (method === 'POST' && /\/Runs\/77\/results\?/.test(url)) {
        resultPosts++;
        return json([{ id: 902, automatedTestName: 'TC-BETA' }, { id: 901, automatedTestName: 'TC-ALPHA' }]);
      }
      if (method === 'GET' && /\/Runs\/77\/results\/\d+/.test(url)) { readBacks++; return json({ id: 0 }); }
      if (method === 'PATCH' && /\/Runs\/77\/results\?/.test(url)) {
        patches.push(JSON.parse(String(init?.body)));
        return json({ value: [] });
      }
      if (method === 'PATCH' && /\/_apis\/test\/runs\/77\?/.test(url)) return json({ id: 77 });
      throw new Error(`Unexpected request ${method} ${url}`);
    }) as typeof fetch;

    const receipt = await new AzureDevOpsClient(cfg).publishResults('7', [localA, localB], run.dir);
    assert.equal(receipt.runId, 77);
    assert.equal(readBacks, 0);
    assert.deepEqual(patches[0].map((update: { id: number }) => update.id), [901, 902]);
    const journal = JSON.parse(await readFile(join(run.dir, 'publication.json'), 'utf8'));
    assert.equal(journal.state, 'completed');
    assert.equal(journal.pending, undefined);
    assert.deepEqual(journal.ids, [901, 902]);
    const again = await new AzureDevOpsClient(cfg).publishResults('7', [localA, localB], run.dir);
    assert.equal(again.runId, 77);
    assert.equal(resultPosts, 1);
  });

  it('clears pending attachment operations on 401 auth rejections so retries can resume', async (t) => {
    const dir = await mkdtemp(join(tmpdir(), 'pub-auth-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const run = await RunArchive.start(dir, new Date().toISOString());
    const shot = join(dir, 'shot.png');
    await writeFile(shot, 'png');
    const item: TestResult = { ...row(1, 'passed'), iteration: undefined, steps: [{ index: 1, status: 'passed', durationMs: 1 }], artifacts: [shot] };
    await run.capture(item);
    await writeFile(join(run.dir, 'meta.json'), '{}');

    let rejectAuth = true;
    let createRunCalls = 0;
    let addResultsCalls = 0;
    globalThis.fetch = (async (input: string, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } });
      if (method === 'POST' && /\/_apis\/test\/runs\?/.test(url)) { createRunCalls++; return json({ id: 88, url: 'run' }); }
      if (method === 'POST' && /\/Runs\/88\/results\?/.test(url)) { addResultsCalls++; return json({ value: [{ id: 950 }] }); }
      if (method === 'POST' && /\/attachments\?/.test(url)) {
        if (rejectAuth) return new Response('nope', { status: 401 });
        return json({ id: 1 });
      }
      if (method === 'PATCH' && /\/_apis\/test\/runs\/88\?/.test(url)) return json({ id: 88 });
      throw new Error(`Unexpected request ${method} ${url}`);
    }) as typeof fetch;

    await assert.rejects(new AzureDevOpsClient(cfg).publishResults('7', [item], run.dir), /Azure DevOps refused/);
    rejectAuth = false;
    const resumed = await new AzureDevOpsClient(cfg).publishResults('7', [item], run.dir);
    assert.equal(resumed.runId, 88);
    assert.equal(createRunCalls, 1);
    assert.equal(addResultsCalls, 1);
  });
  it('keeps Playwright traces on this computer unless uploading them was asked for', async (t) => {
    const dir = await mkdtemp(join(tmpdir(), 'pub-trace-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const attached: string[] = [];
    let runs = 0;
    globalThis.fetch = (async (input: string, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } });
      if (method === 'POST' && /\/_apis\/test\/runs\?/.test(url)) return json({ id: 90 + ++runs, url: 'run' });
      if (method === 'POST' && /\/Runs\/9\d\/results\?/.test(url)) return json({ value: [{ id: 960 }] });
      if (method === 'POST' && /\/attachments\?/.test(url)) { attached.push(JSON.parse(String(init?.body)).fileName); return json({ id: 1 }); }
      if (method === 'PATCH' && /\/_apis\/test\/runs\/9\d\?/.test(url)) return json({ id: 90 });
      throw new Error(`Unexpected request ${method} ${url}`);
    }) as typeof fetch;
    const publish = async (config: AppConfig, name: string) => {
      const home = join(dir, name);
      await mkdir(home, { recursive: true });
      const run = await RunArchive.start(home, new Date().toISOString());
      const files = ['shot.png', 'trace-1.trace', 'trace-1.network'].map((f) => join(home, f));
      for (const f of files) await writeFile(f, 'x');
      const item: TestResult = { ...row(1, 'failed'), iteration: undefined, steps: [{ index: 1, status: 'failed', durationMs: 1 }], artifacts: files };
      await run.capture(item);
      await writeFile(join(run.dir, 'meta.json'), '{}');
      attached.length = 0;
      await new AzureDevOpsClient(config).publishResults('7', [item], run.dir);
      return [...attached].sort();
    };
    assert.deepEqual(await publish(cfg, 'default'), ['shot.png']);
    assert.deepEqual(await publish({ ...cfg, AZDO_ATTACH_TRACES: true } as AppConfig, 'asked'), ['shot.png', 'trace-1.network', 'trace-1.trace']);
  });
});
