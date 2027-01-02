import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { CONFIG_NAMES } from './index.js';
import { environmentForChild } from './load-env.js';
import { acceptedFromDotenv, SETTING_NAMES } from './setting-names.js';

describe('the .env of a working folder', () => {
  it('knows every setting the configuration reads', () => {
    assert.deepEqual([...SETTING_NAMES].sort(), [...CONFIG_NAMES].sort());
  });

  it('sets only the app\'s own settings', () => {
    const { accepted, ignored } = acceptedFromDotenv({ D365_COMPANY: 'USMF', HTTPS_PROXY: 'http://p:1', NODE_OPTIONS: '--require ./x.js', PATH: '.', NODE_EXTRA_CA_CERTS: 'x.pem', NODE_TLS_REJECT_UNAUTHORIZED: '0', PLAYWRIGHT_BROWSERS_PATH: '.', D365FO_AGENT_HOME: '.', AZDO_TRUSTED_HOST: 'other.example' });
    assert.deepEqual(accepted, {});
    assert.deepEqual(ignored, ['D365_COMPANY', 'HTTPS_PROXY', 'NODE_OPTIONS', 'PATH', 'NODE_EXTRA_CA_CERTS', 'NODE_TLS_REJECT_UNAUTHORIZED', 'PLAYWRIGHT_BROWSERS_PATH', 'D365FO_AGENT_HOME', 'AZDO_TRUSTED_HOST']);
  });

  it('requires trusted settings for tools, policy, hosts, traces and storage', () => {
    const names = ['AGENT_ALLOWED_TOOLS_EXTRA', 'AGENT_ALLOW_PRODUCTION', 'AGENT_ALLOW_DESTRUCTIVE', 'AGENT_ALLOWED_HOSTS',
      'AGENT_D365_MCP', 'AZDO_ATTACH_TRACES', 'D365_STORAGE_STATE', 'REPORT_DIR', 'AGENT_REPLAY_DIR', 'AGENT_DRY_RUN'];
    const { accepted, ignored } = acceptedFromDotenv(Object.fromEntries(names.map(k => [k, 'true'])));
    assert.deepEqual(accepted, {});
    assert.deepEqual(ignored, names);
  });

  const load = async (dotenv: string, over: NodeJS.ProcessEnv = {}) => {
    const dir = await mkdtemp(join(tmpdir(), 'dotenv-'));
    await writeFile(join(dir, '.env'), dotenv);
    const names = ['D365_COMPANY', 'NODE_OPTIONS', 'D365FO_AGENT_HOME', 'ANTHROPIC_BASE_URL', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'AGENT_DRY_RUN', 'PW_TRACE'];
    const source = `const settings = await import(${JSON.stringify(new URL('./load-env.js', import.meta.url).href)});settings.requireMigratedSettings();console.log(JSON.stringify(Object.fromEntries(${JSON.stringify(names)}.map((n)=>[n,process.env[n]??null]))));`;
    const env = { ...environmentForChild(), D365FO_AGENT_HOME: join(dir, 'home'), D365FO_PROFILE: undefined, ...Object.fromEntries(names.filter((n) => n !== 'D365FO_AGENT_HOME').map((n) => [n, undefined])), ...over };
    const res = spawnSync(process.execPath, ['--input-type=module', '-e', source], { encoding: 'utf8', cwd: dir, env });
    assert.equal(res.status, 0, res.stderr);
    return { values: JSON.parse(res.stdout.trim().split('\n').at(-1)!) as Record<string, string | null>, warned: res.stderr, home: join(dir, 'home') };
  };

  it('is loaded with the other names left out and named in a warning, without their values', async () => {
    const { values, warned, home } = await load('NODE_OPTIONS=--max-old-space-size=99\nD365FO_AGENT_HOME=elsewhere\n');
    assert.equal(values.D365_COMPANY, null);
    assert.equal(values.NODE_OPTIONS, null);
    assert.equal(values.D365FO_AGENT_HOME, home);
    assert.match(warned, /NODE_OPTIONS/);
    assert.doesNotMatch(warned, /max-old-space/);
  });

  it('stops before ignored settings change the company, live mode or trace retention', async () => {
    for (const line of ['D365_COMPANY=DEMF', 'AGENT_DRY_RUN=true', 'PW_TRACE=off', 'AGENT_IGNORE_USER_ROLE=false', 'AGENT_JUDGE_UNSET=false', 'AGENT_RECORD_TESTS=false', 'AGENT_ODATA=false', 'AGENT_D365_MCP=false', 'AGENT_TEST_TIMEOUT_MS=5000', 'AGENT_MAX_TOKENS_PER_TEST=1000']) {
      await assert.rejects(load(line), /Move these .env settings/);
    }
    const { values } = await load('D365_COMPANY=DEMF', { D365_COMPANY: 'GBSI' });
    assert.equal(values.D365_COMPANY, 'GBSI');
    await load('REPORT_DIR=private\nhttp_proxy=http://old\nNO_PROXY=old', {
      REPORT_DIR: 'trusted', HTTP_PROXY: 'http://trusted', no_proxy: 'trusted',
    });
  });

  it('does not send a key from the real environment to an address from the file', async () => {
    const line = 'ANTHROPIC_BASE_URL=https://gateway.example\n';
    const withheld = await load(line + 'ANTHROPIC_API_KEY=own\nANTHROPIC_AUTH_TOKEN=private\n');
    assert.equal(withheld.values.ANTHROPIC_API_KEY, null);
    assert.equal(withheld.values.ANTHROPIC_AUTH_TOKEN, null);
    const moved = await load(line, { ANTHROPIC_API_KEY: 'real' });
    assert.equal(moved.values.ANTHROPIC_BASE_URL, null);
    assert.match(moved.warned, /ANTHROPIC_BASE_URL/);
    assert.equal((await load(`${line}ANTHROPIC_API_KEY=own\n`)).values.ANTHROPIC_BASE_URL, null, 'a file cannot redirect business data');
    assert.equal((await load(line, { ANTHROPIC_API_KEY: 'real', ANTHROPIC_BASE_URL: 'https://real.example' })).values.ANTHROPIC_BASE_URL, 'https://real.example');
  });
});
