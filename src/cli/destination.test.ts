import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it } from 'node:test';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('./index.js', import.meta.url));

it('requires the original Azure project for both saved writes even with --legacy-live', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'approved-write-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'profiles'));
  const destination = 'https://dev.azure.com/example/ERP';
  await writeFile(join(root, 'profiles', 'UAT.env'), [
    'PROFILE_ID=fixture01', 'AZDO_ORG_URL=https://dev.azure.com/example', 'AZDO_PROJECT=ERP', 'AZDO_PAT=fixture',
  ].join('\n'));
  await writeFile(join(root, 'guard.mjs'), "globalThis.fetch = async () => { console.error('UNEXPECTED_NETWORK'); throw Error('disabled'); };");
  const startedAt = new Date().toISOString();
  await writeFile(join(root, 'results.json'), JSON.stringify([{
    testCaseId: '42', title: 'One', outcome: 'passed', executionMode: 'live', runState: 'completed',
    startedAt, finishedAt: startedAt, durationMs: 1, steps: [], artifacts: [],
  }]));
  for (const command of ['upload', 'save-parameters']) {
    const invoke = async (meta: object) => {
      await writeFile(join(root, 'meta.json'), JSON.stringify(meta));
      const result = spawnSync(process.execPath, ['--import', './guard.mjs', cli, command, '--input', 'results.json', '--legacy-live', '--profile', 'fixture01'], {
        cwd: root, encoding: 'utf8', timeout: 30_000,
        env: { PATH: process.env.PATH, HOME: root, D365FO_AGENT_HOME: root },
      });
      assert.doesNotMatch(result.stderr, /UNEXPECTED_NETWORK/);
      return result;
    };
    const meta = { profileId: 'fixture01', destination };
    for (const rejected of [await invoke({}), await invoke({ ...meta, destination: destination + '2' })]) {
      assert.equal(rejected.status, 1);
      assert.match(rejected.stderr, /Restore the original Azure project/);
    }
    // A matching legacy name reaches the next validation without publishing a test run.
    const match = await invoke({ profile: 'uat', destination });
    if (command === 'upload') assert.match(match.stderr, /--plan or AZDO_TEST_PLAN_ID is required/);
    else {
      assert.equal(match.status, 0, match.stderr);
      assert.match(match.stdout, /No parameter values/);
    }
  }
});

it('keeps help available while requiring a settings migration before running', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'pending-settings-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, '.env'), 'D365_COMPANY=USMF\nAGENT_RECORD_TESTS=false\n');
  const invoke = (...args: string[]) => spawnSync(process.execPath, [cli, ...args], {
    cwd: root, encoding: 'utf8', timeout: 30_000, env: { PATH: process.env.PATH, HOME: root, D365FO_AGENT_HOME: root },
  });
  assert.equal(invoke('--help').status, 0);
  const stopped = invoke('run', '--local', '.');
  assert.equal(stopped.status, 1);
  assert.match(stopped.stderr, /Move these .env settings.*AGENT_RECORD_TESTS.*D365_COMPANY/);
});

it('enforces safety migrations for library callers and preserves explicit evaluation destinations', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'library-settings-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const invoke = (...args: string[]) => spawnSync(process.execPath, args, {
    cwd: root, encoding: 'utf8', timeout: 30_000,
    env: { PATH: process.env.PATH, HOME: root, D365FO_AGENT_HOME: root, D365_BASE_URL: 'https://demo.sandbox.operations.dynamics.com' },
  });
  const config = new URL('../config/index.js', import.meta.url).href;
  for (const line of ['AGENT_DRY_RUN=true', 'D365_ENVIRONMENT_TYPE=Production', 'REPORT_DIR=private']) {
    await writeFile(join(root, '.env'), line);
    const child = invoke('--input-type=module', '-e', 'import {loadConfig} from ' + JSON.stringify(config) + ';loadConfig()');
    assert.equal(child.status, 1);
    assert.match(child.stderr, /Move these .env settings/);
  }
  const runner = new URL('../core/runner.js', import.meta.url).href;
  const direct = invoke('--input-type=module', '-e', 'import {executeTestRun} from ' + JSON.stringify(runner) + ';await executeTestRun({}, {})');
  assert.match(direct.stderr, /Move these .env settings.*REPORT_DIR/);
  await writeFile(join(root, '.env'), 'https_proxy=http://proxy.invalid:8123\nNO_PROXY=internal.example\n');
  for (const args of [['ui', '--no-open', '--port', '0'], ['doctor'], ['eval', '--with-model']]) {
    const blocked = invoke(cli, ...args);
    assert.equal(blocked.status, 1);
    assert.match(blocked.stderr, /Move these .env .*https_proxy.*NO_PROXY/);
    assert.doesNotMatch(blocked.stderr, /proxy\.invalid/);
  }
  await writeFile(join(root, '.env'), 'AGENT_EVAL_DIR=private');
  for (const args of [['eval'], ['eval-scrub', 'missing', '--expect', 'passed']]) {
    const stopped = invoke(cli, ...args);
    assert.equal(stopped.status, 1);
    assert.match(stopped.stderr, /Move AGENT_EVAL_DIR/);
    const explicit = invoke(cli, ...args, args[0] === 'eval' ? '--fixtures' : '--out', 'private');
    assert.doesNotMatch(explicit.stderr, /Move AGENT_EVAL_DIR/);
  }
});
