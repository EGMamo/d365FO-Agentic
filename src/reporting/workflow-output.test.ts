import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, utimes, writeFile } from 'node:fs/promises';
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
