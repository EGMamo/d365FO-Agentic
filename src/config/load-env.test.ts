import assert from 'node:assert/strict';
import { test } from 'node:test';
import { environmentForChild, selectProfile } from './load-env.js';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AiSettings, DEFAULT_MODEL } from '../profiles/ai.js';
import { ProfileStore } from '../profiles/store.js';

test('all profiles use the shared connection and blank model names get the default', async () => {
  const home = await mkdtemp(join(tmpdir(), 'shared-config-'));
  await new ProfileStore(home).write('UAT', [{ key: 'ANTHROPIC_API_KEY', value: 'legacy-key' }, { key: 'LLM_MODEL', value: 'legacy-model' }], 'create');
  await new AiSettings(home).write([{ key: 'ANTHROPIC_API_KEY', value: 'shared-key' }, { key: 'LLM_MODEL', value: '' }]);
  const source = `import {loadConfig} from ${JSON.stringify(new URL('./index.js', import.meta.url).href)}; const c=loadConfig();console.log(JSON.stringify({model:c.LLM_MODEL,shared:c.ANTHROPIC_API_KEY==='shared-key'}));`;
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', source], {
    encoding: 'utf8', env: { ...environmentForChild(), D365FO_AGENT_HOME: home, D365FO_PROFILE: 'UAT', ANTHROPIC_API_KEY: undefined, LLM_MODEL: undefined },
  });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout.trim().split('\n').at(-1)!), { model: DEFAULT_MODEL, shared: true });
});

test('environmentForChild drops what was read from a settings file and keeps the real environment', () => {
  const env = { PATH: '/bin', D365_BASE_URL: 'https://from-file.example', LLM_PROVIDER: 'openai', HOME: '/home/u' };
  assert.deepEqual(environmentForChild(env, ['D365_BASE_URL', 'LLM_PROVIDER', 'NOT_SET']), { PATH: '/bin', HOME: '/home/u' });
  assert.equal(env.D365_BASE_URL, 'https://from-file.example');
  assert.deepEqual(environmentForChild(env, []), env);
});

test('a profile can be named by its permanent id, and an AI model by id or name', async () => {
  const home = await mkdtemp(join(tmpdir(), 'ids-'));
  const profiles = new ProfileStore(home);
  await profiles.write('Sandbox UAT', [], 'create');
  const pid = await profiles.idOf('Sandbox UAT');
  const env = { D365FO_AGENT_HOME: home } as NodeJS.ProcessEnv;
  assert.deepEqual(selectProfile(env, ['--profile', pid]), { name: 'Sandbox UAT', source: 'argv' });
  assert.deepEqual(selectProfile({ ...env, D365FO_PROFILE: pid }, []), { name: 'Sandbox UAT', source: 'env' });
  assert.equal(selectProfile(env, ['--profile', 'nope12345']).missing, 'nope12345');
  await profiles.rename('Sandbox UAT', 'Renamed');
  assert.equal(selectProfile(env, ['--profile', pid]).name, 'Renamed', 'the id still finds it after a rename');

});

test('both saved-result commands use permanent IDs even across renames and name reuse', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'up-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const profiles = new ProfileStore(home);
  await profiles.write('A', [], 'create');
  await profiles.write('B', [], 'create');
  await profiles.setActive('B');
  const dir = join(home, 'reports', 'x', 'history', '20260101-000000-1');
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'results.json'), '[]');
  const id = await profiles.idOf('A');
  const metadata = join(dir, 'meta.json');
  await writeFile(metadata, JSON.stringify({ profile: 'A', profileId: id }));
  await profiles.rename('A', 'Renamed');
  await profiles.write('A', [], 'create');
  await profiles.write(id, [], 'create');
  const env = { D365FO_AGENT_HOME: home };
  const input = join(dir, 'results.json');
  const commands = [['upload', '--input', input], ['save-parameters', '--input=' + input]];
  for (const argv of commands) {
    assert.deepEqual(selectProfile(env, argv), { name: 'Renamed', source: 'run' });
    assert.equal(selectProfile({ ...env, D365FO_PROFILE: 'B' }, argv).name, 'Renamed');
    assert.equal(selectProfile(env, [...argv, '--profile', 'B']).name, 'B');
  }
  await profiles.delete('Renamed');
  for (const argv of commands) assert.deepEqual(selectProfile(env, argv), { source: 'run', missing: id });
  await writeFile(metadata, JSON.stringify({ profile: 'A' }));
  for (const argv of commands) assert.equal(selectProfile(env, argv).name, 'A');
  await writeFile(metadata, '{');
  for (const argv of commands) assert.match(selectProfile(env, argv).error!, /meta.json/);
  await writeFile(metadata, JSON.stringify({ profile: null, profileId: null }));
  for (const argv of commands) assert.equal(selectProfile(env, argv).name, 'B');
  assert.equal(selectProfile(env, ['run']).name, 'B', 'other commands keep using the profile picked in the app');
});

test('a file does not say what kind of environment an address from outside it is', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'kind-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  await new ProfileStore(home).write('UAT', [{ key: 'D365_BASE_URL', value: 'https://uat.operations.dynamics.com' }, { key: 'D365_ENVIRONMENT_TYPE', value: 'sandbox' }, { key: 'AGENT_ALLOW_PRODUCTION', value: 'true' }], 'create');
  const source = `import {loadConfig} from ${JSON.stringify(new URL('./index.js', import.meta.url).href)}; const c=loadConfig();console.log(JSON.stringify([c.D365_ENVIRONMENT_TYPE ?? null, c.AGENT_ALLOW_PRODUCTION]));`;
  const run = (over: NodeJS.ProcessEnv) => {
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', source], {
      encoding: 'utf8', env: { ...environmentForChild(), D365FO_AGENT_HOME: home, D365FO_PROFILE: 'UAT', D365_BASE_URL: undefined, D365_ENVIRONMENT_TYPE: undefined, AGENT_ALLOW_PRODUCTION: undefined, ...over },
    });
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout.trim().split('\n').at(-1)!);
  };
  assert.deepEqual(run({}), ['sandbox', true]);
  assert.deepEqual(run({ D365_BASE_URL: 'https://uat.operations.dynamics.com/' }), ['sandbox', true], 'the same host');
  assert.deepEqual(run({ D365_BASE_URL: 'https://live.operations.dynamics.com' }), [null, false]);
  assert.deepEqual(run({ D365_BASE_URL: 'https://live.operations.dynamics.com', D365_ENVIRONMENT_TYPE: 'sandbox' }), ['sandbox', false], 'both from outside');
});
