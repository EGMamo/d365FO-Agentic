import assert from 'node:assert/strict';
import { lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { TestCaseFileError, TestCaseFiles } from './store.js';
import { loadLocalTestCases } from './loader.js';
import { selectCases } from '../core/runner.js';

describe('test-case file containment', () => {
  let dir: string;
  let root: string;
  let outside: string;
  let files: TestCaseFiles;
  const draft = { id: 'SAFE', title: 'Safe case', steps: [{ action: 'Read a list' }] };
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'case-paths-'));
    root = join(dir, 'workspace');
    outside = join(dir, 'outside');
    await mkdir(root);
    await mkdir(outside);
    await writeFile(join(outside, 'private.json'), JSON.stringify({ ...draft, title: 'Outside marker' }));
    files = new TestCaseFiles(root);
  });
  afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

  it('creates ordinary nested folders and supports editing, reading and deleting cases', async () => {
    assert.deepEqual(await files.list('new/nested'), []);
    const saved = await files.save('new/nested', draft);
    assert.equal((await files.read('new/nested', saved.file)).id, 'SAFE');
    await files.save('new/nested', { ...draft, title: 'Edited' }, saved.file);
    assert.equal((await files.list('new/nested'))[0].title, 'Edited');
    await files.delete('new/nested', saved.file);
    assert.deepEqual(await files.list('new/nested'), []);
  });

  it('rejects whitespace-only required fields before writing a case', async () => {
    await assert.rejects(files.save('.', { ...draft, title: '  ' }), /Title is required/);
    await assert.rejects(files.save('.', { ...draft, steps: [{ action: '\n ' }] }), /Step 1 action is required/);
    assert.deepEqual(await files.list('.'), []);
  });

  it('lists malformed and ambiguous files as unavailable and only runs the valid selection', async () => {
    await writeFile(join(root, 'broken.json'), '{');
    await writeFile(join(root, 'empty.json'), JSON.stringify({ ...draft, steps: [] }));
    await writeFile(join(root, 'one.json'), JSON.stringify(draft));
    await writeFile(join(root, 'two.json'), JSON.stringify(draft));
    await writeFile(join(root, 'ok.json'), JSON.stringify({ title: 'Ready', steps: [{ index: 3, action: 'Check' }] }));
    const list = await files.list('.');
    assert.deepEqual(list.filter((item) => !item.error).map((item) => item.id), ['ok']);
    assert.equal(list.filter((item) => item.error?.includes('Duplicate ID')).length, 2);
    const cases = await loadLocalTestCases(root);
    assert.deepEqual(cases.map((c) => [c.id, c.steps[0].index]), [['ok', 3]]);
  });

  it('excludes hidden and invalid filenames before checking IDs in both the picker and runner', async () => {
    for (const file of ['case.JSON', '.backup.json', 'old copy.json', 'a'.repeat(81) + '.json']) {
      await writeFile(join(root, file), JSON.stringify({ ...draft, title: file }));
    }
    const shown = await files.list('.');
    assert.deepEqual(shown.map((c) => [c.file, c.error]), [['case.JSON', undefined]]);
    const cases = await loadLocalTestCases(root, assert.fail);
    assert.deepEqual(cases.map((c) => c.title), ['case.JSON']);
  });

  it('preserves all tags through loading, editing and filtering', async () => {
    const tags = [...Array.from({ length: 20 }, (_, i) => `tag-${i}`), 'Release'];
    await writeFile(join(root, 'many.json'), JSON.stringify({ ...draft, tags }));
    assert.deepEqual((await files.list('.'))[0].tags, tags);
    await files.save('.', await files.read('.', 'many.json'), 'many.json');
    const cases = await loadLocalTestCases(root);
    assert.deepEqual(cases[0].tags, tags);
    assert.deepEqual(selectCases(cases, { tags: ['release'] }).map((c) => c.id), ['SAFE']);
  });

  it('uses the filename consistently when a hand-written case has a blank ID', async () => {
    await writeFile(join(root, 'ready.json'), JSON.stringify({ ...draft, id: '   ' }));
    assert.equal((await files.list('.'))[0].id, 'ready');
    assert.equal((await files.read('.', 'ready.json')).id, 'ready');
    assert.equal((await loadLocalTestCases(root))[0].id, 'ready');
  });

  it('rejects a linked directory for listing, reading, saving and deleting, before creating children', async () => {
    await symlink(outside, join(root, 'linked'), process.platform === 'win32' ? 'junction' : 'dir');
    const denied = (e: unknown) => e instanceof TestCaseFileError && /Symbolic links/.test(e.message);
    await assert.rejects(files.list('linked'), denied);
    await assert.rejects(files.read('linked', 'private.json'), denied);
    await assert.rejects(files.save('linked', draft), denied);
    await assert.rejects(files.save('linked/new/deeper', draft), denied);
    await assert.rejects(files.delete('linked', 'private.json'), denied);
    await assert.rejects(lstat(join(outside, 'new')), { code: 'ENOENT' });
    assert.match(await readFile(join(outside, 'private.json'), 'utf8'), /Outside marker/);
  });

  it('does not read, replace or delete linked files, including a dangling link', async (t) => {
    // Windows file symlinks require Developer Mode or elevation; directory junctions above do not.
    try { await symlink(join(outside, 'private.json'), join(root, 'private.json'), 'file'); }
    catch (e) { if (process.platform === 'win32' && (e as NodeJS.ErrnoException).code === 'EPERM') return t.skip('Windows file symlinks require Developer Mode'); throw e; }
    await symlink(join(outside, 'missing.json'), join(root, 'safe.json'), 'file');
    assert.deepEqual(await files.list('.'), [], 'links are never listed as runnable cases');
    for (const name of ['private.json', 'safe.json']) {
      await assert.rejects(files.read('.', name), /Symbolic links/);
      await assert.rejects(files.save('.', draft, name), /Symbolic links/);
      await assert.rejects(files.delete('.', name), /Symbolic links/);
      assert.equal((await lstat(join(root, name))).isSymbolicLink(), true);
    }
    await assert.rejects(files.save('.', draft), /Symbolic links/);
    assert.match(await readFile(join(outside, 'private.json'), 'utf8'), /Outside marker/);
    await assert.rejects(lstat(join(outside, 'missing.json')), { code: 'ENOENT' });
  });

  it('rejects lexical escapes and never overwrites an existing case during creation', async () => {
    await assert.rejects(files.list('../outside'), /inside the project/);
    const saved = await files.save('.', draft);
    await assert.rejects(files.save('.', draft), /already/);
    assert.equal((await files.read('.', saved.file)).title, draft.title);
  });
});
