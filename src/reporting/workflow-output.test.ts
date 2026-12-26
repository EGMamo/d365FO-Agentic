import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readdir, readFile, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

const counts = (dir: string): unknown => JSON.parse(execFileSync(process.execPath, ['scripts/run-counts.mjs', dir], { encoding: 'utf8' }));

describe('what the agent-run workflow shows', () => {
  it('counts the outcomes of the newest run and prints nothing else about it', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'counts-'));
    assert.deepEqual(counts(join(dir, 'missing')), { total: 0, passed: 0, failed: 0, blocked: 0, skipped: 0 });
    await mkdir(join(dir, 'runs', 'a'), { recursive: true });
    await writeFile(join(dir, 'runs', 'a', 'results.json'), JSON.stringify([{ outcome: 'failed' }]));
    await utimes(join(dir, 'runs', 'a', 'results.json'), 1, 1);
    await writeFile(join(dir, 'results.json'), JSON.stringify([{ outcome: 'passed', title: 'Contoso' }, { outcome: 'blocked', errorMessage: 'Vendor 1001' }, { outcome: 'Contoso' }]));
    assert.deepEqual(counts(dir), { total: 3, passed: 1, failed: 0, blocked: 1, skipped: 0 });
  });

  it('uploads reports only from a private repository', async () => {
    const steps = (await readFile('.github/workflows/agent-run.yml', 'utf8')).split(/\n {6}- /);
    const uploads = steps.filter((s) => /upload-artifact/.test(s));
    assert.equal(uploads.length, 2);
    for (const step of uploads) {
      if (/reports\/|knowledge\//.test(step)) assert.match(step, /if: always\(\) && github\.event\.repository\.private == true/);
      else assert.match(step, /path: \$\{\{ runner\.temp \}\}\/counts\.json/);
    }
  });
});

describe('what the workflows run and hand out', () => {
  it('names each action by the commit that was checked, not by a tag that can move', async () => {
    let actions = 0;
    for (const file of await readdir('.github/workflows')) {
      for (const [, action] of (await readFile(join('.github/workflows', file), 'utf8')).matchAll(/^\s*(?:- )?uses:\s*(.+)$/gm)) {
        actions++;
        assert.match(action, /^[\w-]+\/[\w./-]+@[0-9a-f]{40} # v\d+\.\d+\.\d+$/, `${file}: ${action}`);
      }
    }
    assert.ok(actions > 0);
  });

  it('gives each system only its own signing secrets', async () => {
    const steps = (await readFile('.github/workflows/desktop.yml', 'utf8')).split(/\n {6}- /).filter((s) => /\{\{ secrets\./.test(s));
    assert.equal(steps.length, 2);
    for (const [system, other] of [['MACOS', 'WINDOWS'], ['WINDOWS', 'MACOS|APPLE']]) {
      const step = steps.find((s) => s.includes(`matrix.signing == '${system}'`));
      assert.ok(step, system);
      assert.match(step, /if: startsWith\(github\.ref, 'refs\/tags\/'\) && matrix\.signing/);
      assert.match(step, new RegExp(`secrets\\.${system}_CSC_LINK`));
      assert.doesNotMatch(step, new RegExp(`secrets\\.(?:${other})`));
    }
  });
});
