import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it } from 'node:test';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('./index.js', import.meta.url));

it('binds both saved writes to the approved profile and project before Azure traffic', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'approved-write-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'profiles'));
  await writeFile(join(root, 'profiles', 'fixture01.env'), 'PROFILE_ID=shadow01\n');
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
    const invoke = async (meta: object, extra: NodeJS.ProcessEnv = {}) => {
      await writeFile(join(root, 'meta.json'), JSON.stringify(meta));
      const result = spawnSync(process.execPath, ['--import', './guard.mjs', cli, command, '--input', 'results.json', '--legacy-live', '--profile', 'fixture01'], {
        cwd: root, encoding: 'utf8', timeout: 30_000,
        env: { PATH: process.env.PATH, HOME: root, D365FO_AGENT_HOME: root, D365FO_WRITE_PROFILE_ID: 'fixture01', D365FO_WRITE_DESTINATION: destination, ...extra },
      });
      assert.doesNotMatch(result.stderr, /UNEXPECTED_NETWORK/);
      return result;
    };
    const meta = { profileId: 'fixture01', destination };
    for (const rejection of [
      await invoke(meta, { D365FO_WRITE_PROFILE_ID: 'other123' }),
      await invoke({ ...meta, profileId: 'other123' }),
      await invoke({ ...meta, profileId: undefined, profile: 'Other' }),
      await invoke({}, { D365FO_WRITE_DESTINATION: destination + '2' }),
    ]) {
      assert.equal(rejection.status, 1);
      assert.match(rejection.stderr, /changed\. Review the destination/);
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
