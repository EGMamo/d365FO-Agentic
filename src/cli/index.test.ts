import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';
import { RunHistory } from '../ui/history.js';

// The CLI has import-time side effects (profile and .env loading). This smoke test proves the shipped
// `bin` entry still starts and exposes its commands; a broken top-level import would fail here first.
const cli = fileURLToPath(new URL('./index.js', import.meta.url));

describe('d365fo-agent CLI', () => {
  it('starts and lists its commands', () => {
    const res = spawnSync(process.execPath, [cli, '--help'], { encoding: 'utf8', timeout: 30_000 });
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, /Usage: d365fo-agent/);
    for (const cmd of ['doctor', 'session-login', 'd365-data-login', 'discover', 'run', 'replay', 'report', 'upload', 'save-parameters', 'ui']) {
      assert.match(res.stdout, new RegExp(`\\b${cmd}\\b`), `help should list "${cmd}"`);
    }
  });

  it('reports its version', () => {
    const res = spawnSync(process.execPath, [cli, '--version'], { encoding: 'utf8', timeout: 30_000 });
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout.trim(), /^\d+\.\d+\.\d+$/);
  });

  it('reports an unavailable data row without a stack trace or a new report', async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'd365-selection-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    await writeFile(join(root, 'case.json'), JSON.stringify({ id: 'A', title: 'Read', steps: [{ action: 'Read a list' }] }));
    const res = spawnSync(process.execPath, [cli, 'run', '--local', '.', '--case', 'A', '--case-row', 'A:2', '--dry-run'], {
      cwd: root,
      encoding: 'utf8',
      timeout: 30_000,
      env: {
        PATH: process.env.PATH, HOME: root, D365FO_AGENT_HOME: join(root, 'home'), D365FO_PROFILE: 'none',
        D365_BASE_URL: 'https://demo.sandbox.operations.dynamics.com', D365_USERNAME: 'test@example.com',
        D365_PASSWORD: 'fixture-password', ANTHROPIC_API_KEY: 'fixture-key', ANTHROPIC_BASE_URL: 'http://127.0.0.1:1',
      },
    });
    assert.equal(res.status, 1);
    assert.match(res.stderr, /Case A, row 2 is unavailable/);
    assert.doesNotMatch(res.stderr, /^\s+at /m);
    assert.equal(existsSync(join(root, 'reports', 'results.json')), false);
  });

  it('persists the Azure plan and suite used by run --case when both came from the profile', async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'd365-azure-history-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    await mkdir(join(root, 'profiles'));
    await writeFile(join(root, 'profiles', 'UAT.env'), [
      'PROFILE_ID=fixture01', 'AZDO_ORG_URL=https://dev.azure.com/example', 'AZDO_PROJECT=ERP', 'AZDO_PAT=fixture',
      'AZDO_TEST_PLAN_ID=100', 'AZDO_TEST_SUITE_ID=200', 'PW_AUTO_INSTALL=false',
      'D365_BASE_URL=https://demo.sandbox.operations.dynamics.com', 'D365_USERNAME=test@example.com',
      'D365_PASSWORD=fixture-password', 'ANTHROPIC_API_KEY=fixture-key',
    ].join('\n'));
    // A missing shared step gives us a real report without invoking the model or browser.
    await writeFile(join(root, 'fixture.mjs'), `
      globalThis.fetch = async url => {
        const { pathname, searchParams } = new URL(url);
        if (pathname.endsWith('/Plans/100/Suites/200/testcases')) return Response.json({ value: [{ testCase: { id: '42' } }] });
        if (pathname.endsWith('/workitems') && searchParams.get('ids') === '42') {
          return Response.json({ value: [{ id: 42, fields: { 'Microsoft.VSTS.TCM.Steps': '<steps><compref id="3" ref="500"></compref></steps>' } }] });
        }
        if (pathname.endsWith('/points') || searchParams.get('ids') === '500') return Response.json({ value: [] });
        throw new Error('Unexpected request to ' + pathname);
      };
    `);
    const res = spawnSync(process.execPath, ['--import', './fixture.mjs', cli, 'run', '--case', '42'], {
      cwd: root, encoding: 'utf8', timeout: 30_000,
      env: { PATH: process.env.PATH, HOME: root, D365FO_AGENT_HOME: root, D365FO_PROFILE: 'UAT' },
    });
    assert.equal(res.status, 0, res.stderr);
    const [meta] = await new RunHistory(async () => join(root, 'reports', 'fixture01')).list();
    assert.deepEqual(meta.args, ['run', '--case', '42']);
    assert.deepEqual(meta.source, { source: 'devops', plan: '100', suite: '200' });
    assert.equal(meta.totals?.blocked, 1);
  });

  it('stops both Azure write commands when the saved owner has been deleted', async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'd365-deleted-owner-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    await writeFile(join(root, 'meta.json'), JSON.stringify({ profileId: 'oldprofile', profile: 'UAT' }));
    await writeFile(join(root, 'results.json'), '[]');
    for (const command of ['upload', 'save-parameters']) {
      const res = spawnSync(process.execPath, [cli, command, '--input', 'results.json'], {
        cwd: root, encoding: 'utf8', timeout: 30_000,
        env: { PATH: process.env.PATH, HOME: root, D365FO_AGENT_HOME: root },
      });
      assert.equal(res.status, 1);
      assert.match(res.stderr, /oldprofile.*unavailable/);
      assert.doesNotMatch(res.stderr, /using .env|^\s+at /m);
    }
  });

  it('forgets a data-access sign-in when the client id is not a GUID', async () => {
    const home = await mkdtemp(join(tmpdir(), 'd365-logout-'));
    const file = join(home, 'odata', 'abc12345.json');
    await mkdir(join(home, 'odata'), { recursive: true });
    await writeFile(file, JSON.stringify({ origin: 'https://x.sandbox.operations.dynamics.com', tenant: 'contoso.com', refreshToken: 'r' }));
    const res = spawnSync(process.execPath, [cli, 'd365-data-login', '--logout'], {
      encoding: 'utf8',
      timeout: 30_000,
      env: { PATH: process.env.PATH, HOME: process.env.HOME, D365FO_AGENT_HOME: home, D365FO_PROFILE: '', D365_BASE_URL: 'https://x.sandbox.operations.dynamics.com', D365_MCP_CLIENT_ID: 'not-a-guid', PROFILE_ID: 'abc12345', LLM_PROVIDER: 'anthropic' },
    });
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, /removed/);
    assert.equal(existsSync(file), false);
  });
});
