import assert from 'node:assert/strict';
import { linkSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { outputRoot, writeOutput } from './generated-file.js';

test('generated output refuses linked directories and replaces hard links safely', (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'outputs-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const keep = join(root, 'keep');
  writeFileSync(keep, 'original');
  symlinkSync(root, join(root, 'redirect'), 'junction');
  assert.throws(() => writeOutput(join(root, 'redirect', 'keep'), 'new'), /directory/);
  assert.throws(() => writeOutput(root + '/redirect/../keep', 'new'), /directory/);
  if (process.platform !== 'win32') {
    symlinkSync(keep, join(root, 'leaf'));
    assert.throws(() => writeOutput(join(root, 'leaf'), 'new'), /file/);
  }
  linkSync(keep, join(root, 'alias'));
  writeOutput(join(root, 'alias'), 'new');
  assert.equal(readFileSync(keep, 'utf8'), 'original');
  assert.equal(readFileSync(join(root, 'alias'), 'utf8'), 'new');
});

test('an extended Windows UNC path starts at the share', () => {
  const share = String.raw`\\?\UNC\server\share`;
  assert.equal(outputRoot(share), share);
  assert.equal(outputRoot(share + '\\reports'), share + '\\');
});
