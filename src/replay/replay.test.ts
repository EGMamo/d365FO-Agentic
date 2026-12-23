import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import type { AppConfig } from '../config/index.js';
import { replayProjectConfig, writeSpec } from './spec.js';
import { addOpenedToSpecs, readReplayResults, replayEnvironment, replayFilters, replayTestResults, startReplay } from './replay.js';

const cfgAt = (dir: string): AppConfig => ({
  REPORT_DIR: dir,
  AGENT_REPLAY_DIR: path.join(dir, 'replay'),
  D365_BASE_URL: 'https://contoso.example/app',
  D365_STORAGE_STATE: path.join(dir, 'session.json'),
  D365_PASSWORD: 'never-in-child',
  AZDO_PAT: 'never-in-child',
  ANTHROPIC_API_KEY: 'never-in-child',
  PW_BROWSER: 'chromium',
} as AppConfig);

async function fakeCli(dir: string, source: string): Promise<void> {
  const packageDir = path.join(dir, 'replay', 'node_modules', '@playwright', 'test');
  await mkdir(packageDir, { recursive: true });
  await writeFile(path.join(packageDir, 'cli.js'), source);
}

/**
 * On Windows, `path.resolve('/work')` is `D:\work` while `path.join('/work', ...)` stays `\work\...`.
 * The filter looks up the resolved path, so the fixture has to as well. This shim adds that drive on every OS.
 */
function windowsPath(): path.PlatformPath {
  const win = path.win32;
  const withDrive = (p: string) => /^[A-Za-z]:/.test(p) || !/^[\\/]/.test(p) ? p : `D:${p}`;
  return { ...win, resolve: (...a: string[]) => withDrive(win.resolve(...a)), join: (...a: string[]) => withDrive(win.join(...a)) } as path.PlatformPath;
}

function assertReplayFilters(p: path.PlatformPath, cwd: string, testsDir: string): void {
  const file = p.join(testsDir, 'tests', 'TC-1-one.spec.ts');
  const kind = (candidate: string) => candidate === file ? 'file' as const : undefined;
  const [filter] = replayFilters(['tests/TC-1-one.spec.ts'], { cwd, testsDir, kind, path: p });
  assert.ok(new RegExp(filter, 'i').test(file), filter);
  assert.deepEqual(replayFilters(['TC-123'], { cwd, testsDir, kind, path: p }), ['TC-123']);
  const outside = p.resolve('/etc/passwd');
  assert.throws(() => replayFilters([outside], { cwd, testsDir, kind: (candidate) => candidate === outside ? 'file' : undefined, path: p }), /must stay inside/);
}

describe('AI-free replay', () => {
  it('converts paths and globs to project-contained Playwright filters', () => {
    assertReplayFilters(path, path.resolve('/work'), path.resolve('/work/replay'));
    const win = windowsPath();
    assertReplayFilters(win, win.resolve('/work'), win.resolve('/work/replay'));
  });

  it('scrubs model, ADO and password secrets from the child environment', () => {
    const env = replayEnvironment(cfgAt('/work'), '/bundled/node_modules', {
      PATH: '/bin', ANTHROPIC_API_KEY: 'secret', AZDO_PAT: 'secret', D365_PASSWORD: 'secret', HTTPS_PROXY: 'http://proxy',
    });
    assert.equal(env.PATH, '/bin');
    assert.equal(env.HTTPS_PROXY, 'http://proxy');
    assert.equal(env.D365_URL, 'https://contoso.example/app');
    assert.equal(env.PW_BROWSER, 'chromium');
    for (const key of ['ANTHROPIC_API_KEY', 'AZDO_PAT', 'D365_PASSWORD']) assert.equal(env[key], undefined);
  });

  it('runs a mocked local Playwright CLI and reads only fresh row results', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'd365-replay-'));
    const cfg = cfgAt(dir);
    await fakeCli(dir, `const fs=require('node:fs');fs.mkdirSync('results',{recursive:true});
      fs.writeFileSync('results/results.json',JSON.stringify({suites:[{specs:[{title:'TC 1: One [row 2]',tests:[{annotations:[{type:'ado-test-case',description:'1'},{type:'iteration',description:'2'},{type:'iteration-count',description:'2'}],status:'expected',results:[{startTime:'2026-01-01T00:00:00.000Z',duration:25}]}]}]}]}));
      fs.writeFileSync('env.json',JSON.stringify({url:process.env.D365_URL,key:process.env.ANTHROPIC_API_KEY,pat:process.env.AZDO_PAT,password:process.env.D365_PASSWORD,browser:process.env.PW_BROWSER}));`);
    await mkdir(path.dirname(replayResultsPath(cfg)), { recursive: true });
    await writeFile(replayResultsPath(cfg), '{"stale":true}');
    const run = startReplay(cfg);
    assert.equal(await run.done, 0);
    const rows = readReplayResults(cfg, run.startedAt);
    assert.equal(rows.length, 1);
    assert.deepEqual([rows[0].caseId, rows[0].row, rows[0].count, rows[0].outcome], ['1', 2, 2, 'passed']);
    assert.deepEqual(replayTestResults(rows)[0].iteration, { row: 2, count: 2 });
    const env = JSON.parse(await readFile(path.join(cfg.AGENT_REPLAY_DIR!, 'env.json'), 'utf8')) as Record<string, unknown>;
    assert.deepEqual([env.key, env.pat, env.password], [undefined, undefined, undefined]);
    assert.equal(env.url, cfg.D365_BASE_URL);
  });

  it('executes a local spec with the real pinned Playwright runner and no browser/model/MCP', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'd365-replay-real-'));
    const cfg = cfgAt(dir);
    await mkdir(path.join(cfg.AGENT_REPLAY_DIR!, 'tests'), { recursive: true });
    await writeFile(path.join(cfg.AGENT_REPLAY_DIR!, 'tests', 'smoke.spec.ts'), `import { test } from '@playwright/test';
test('TC 99: local smoke', { annotation: [{ type: 'test-case-id', description: '99' }, { type: 'iteration', description: '1' }, { type: 'iteration-count', description: '1' }] }, () => {});
`);
    const run = startReplay(cfg);
    assert.equal(await run.done, 0);
    const rows = readReplayResults(cfg, run.startedAt);
    assert.equal(rows.length, 1);
    assert.deepEqual([rows[0].caseId, rows[0].outcome], ['99', 'passed']);
  });

  it('reads what each replayed row opened, and adds it to a passing saved test that has no list', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'd365-replay-opened-'));
    const cfg = cfgAt(dir);
    const tc = { id: '7', source: 'devops' as const, title: 'Seven', steps: [{ index: 1, action: 'Open' }] };
    const { specFile } = writeSpec({ cfg: replayProjectConfig(cfg), testCase: tc, rows: [{}], recordedRow: 0, setup: [], vars: [], steps: [{ index: 1, code: ["await page.goto('/');"] }], result: { outcome: 'passed', summary: 'ok' } });
    const annotations = [{ type: 'ado-test-case', description: '7' }, { type: 'menu-item', description: 'FromTheRecording' }, { type: 'opened-menu-item', description: 'VendTable' }, { type: 'opened-form', description: 'VendTable' }, { type: 'opened-form', description: 'VendCreate' }];
    await fakeCli(dir, `const fs=require('node:fs');fs.mkdirSync('results',{recursive:true});
      fs.writeFileSync('results/results.json',${JSON.stringify(JSON.stringify({ config: { rootDir: path.dirname(specFile) }, suites: [{ specs: [{ title: 'TC 7: Seven', file: path.basename(specFile), tests: [{ annotations, status: 'expected', results: [{ startTime: '2026-01-01T00:00:00.000Z', duration: 5 }] }] }] }] }))});`);
    const run = startReplay(cfg);
    assert.equal(await run.done, 0);
    const rows = readReplayResults(cfg, run.startedAt);
    const [result] = replayTestResults(rows);
    assert.deepEqual([result.menuItems, result.forms], [['VendTable'], ['VendTable', 'VendCreate']]);
    addOpenedToSpecs(cfg, rows.map((r) => ({ ...r, outcome: 'failed' as const })));
    assert.doesNotMatch(await readFile(specFile, 'utf8'), /Menu items:/);
    addOpenedToSpecs(cfg, rows);
    assert.match(await readFile(specFile, 'utf8'), /^ \* Menu items: VendTable\n \* Forms:      VendTable, VendCreate$/m);
  });

  it('deletes stale results before a failed launch and supports cancellation', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'd365-replay-stale-'));
    const cfg = cfgAt(dir);
    await fakeCli(dir, `throw new Error('cannot start');`);
    await mkdir(path.dirname(replayResultsPath(cfg)), { recursive: true });
    await writeFile(replayResultsPath(cfg), '{"stale":true}');
    const failed = startReplay(cfg);
    assert.notEqual(await failed.done, 0);
    assert.equal(existsSync(replayResultsPath(cfg)), false);
    assert.deepEqual(readReplayResults(cfg, failed.startedAt), []);

    await fakeCli(dir, `setInterval(()=>{},1000);`);
    const ctl = new AbortController();
    const running = startReplay(cfg, { signal: ctl.signal });
    ctl.abort();
    assert.notEqual(await running.done, 0);
  });
});

function replayResultsPath(cfg: AppConfig): string {
  return path.join(cfg.AGENT_REPLAY_DIR!, 'results', 'results.json');
}
