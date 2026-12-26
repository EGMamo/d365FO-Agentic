import assert from 'node:assert/strict';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { it } from 'node:test';
import { runAz } from '../devops/auth.js';
import { openBrowser } from '../ui/open.js';

/** Puts a stand-in program first on PATH, sets secrets, runs `start`, and returns the environment the program got. */
async function envGivenTo(t: { after(fn: () => unknown): void }, program: string, start: () => Promise<unknown>): Promise<Record<string, string>> {
  const dir = await mkdtemp(join(tmpdir(), 'env-probe-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const out = join(dir, 'env.json');
  await writeFile(join(dir, program), `#!${process.execPath}\nconst fs = require('node:fs');\nfs.writeFileSync(${JSON.stringify(`${out}.tmp`)}, JSON.stringify(process.env));\nfs.renameSync(${JSON.stringify(`${out}.tmp`)}, ${JSON.stringify(out)});\n`);
  await chmod(join(dir, program), 0o755);
  const set: Record<string, string> = { PATH: `${dir}${delimiter}${process.env.PATH ?? ''}`, D365_PASSWORD: 'Secret#99', ANTHROPIC_API_KEY: 'key-value-1', PLAIN_SETTING: 'kept' };
  const before = Object.fromEntries(Object.keys(set).map((key) => [key, process.env[key]]));
  Object.assign(process.env, set);
  try {
    await start();
    for (let i = 0; ; i++) {
      try {
        return JSON.parse(await readFile(out, 'utf8')) as Record<string, string>;
      } catch (e) {
        if (i >= 100) throw e;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
    }
  } finally {
    for (const [key, value] of Object.entries(before)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

for (const [name, program, start] of [
  ['the Azure CLI', 'az', () => runAz(['account', 'show'])],
  ['the default browser', 'xdg-open', () => openBrowser('https://example.com/', 'linux')],
] as const) {
  it(`starts ${name} without the keys, tokens and passwords this process holds`, { skip: process.platform === 'win32' }, async (t) => {
    const env = await envGivenTo(t, program, start);
    assert.equal(env.D365_PASSWORD, undefined);
    assert.equal(env.ANTHROPIC_API_KEY, undefined);
    assert.equal(env.PLAIN_SETTING, 'kept');
  });
}
