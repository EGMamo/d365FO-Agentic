import assert from 'node:assert/strict';
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { outputDirectory, outputRoot, writeOutput } from './generated-file.js';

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

test('refuses redirected project roots before creating report or replay subdirectories', (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'project-root-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const project = join(root, 'desktop-project');
  const other = join(root, 'outside');
  mkdirSync(other);
  symlinkSync(other, project, 'junction');
  for (const folder of ['reports', 'replays']) {
    assert.throws(() => writeOutput(join(project, folder, 'nested', 'output.json'), '{}'), /ordinary output directory/);
    assert.equal(existsSync(join(other, folder)), false);
  }
});

test('accepts the system aliases on macOS and keeps writes in the matching private path', { skip: process.platform !== 'darwin' }, (t) => {
  const folder = mkdtempSync('/tmp/generated-output-');
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  outputDirectory('/var');
  writeOutput(join(folder, 'reports', 'results.json'), '[]');
  assert.equal(readFileSync(join('/private', folder, 'reports', 'results.json'), 'utf8'), '[]');
});

test('uses the entire Windows share as the root with or without a namespace prefix', { skip: process.platform !== 'win32' }, () => {
  for (const prefix of ['\\\\', '\\\\?\\UNC\\']) {
    const share = prefix + 'server\\share\\';
    assert.equal(outputRoot(share + 'project\\reports'), share);
  }
});
