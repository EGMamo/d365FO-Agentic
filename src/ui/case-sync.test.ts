import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { it } from 'node:test';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { TestCaseFiles } from '../testing/store.js';
import { CaseSync } from './case-sync.js';

it('compares both copies, expires stale previews, and preserves local metadata across refreshes', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'sync-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const files = new TestCaseFiles(dir);
  const service = new CaseSync(dir, files, async () => ['uat']);
  const remote = { id: '40', rev: 3, title: 'Order', steps: [{ index: 1, action: 'Open' }], ids: [2], last: 2 };
  let writes = 0;
  const client = {
    destination: 'demo', reviewCase: async () => remote, attachCase: async () => assert.fail(),
    saveCase: async () => { writes++; return { id: '40', rev: ++remote.rev }; },
  };
  const body = { profileId: 'uat', plan: '1', suite: '2', dir: 'cases', id: '40', rev: 3, direction: 'pull' };
  const preview = await service.handle(client, body);
  assert.ok('token' in preview);
  const saved = await service.handle(client, { ...body, token: preview.token });
  assert.ok('file' in saved);
  const file = saved.file!;
  const local = await files.read(body.dir, file);
  const push = { ...body, file, direction: 'push' };
  assert.match(JSON.stringify(await service.handle(client, push)), /Synced/);
  await files.save(body.dir, { ...local, module: 'Sales', title: 'Updated' }, file);
  const pending = await service.handle(client, push);
  assert.ok('token' in pending);
  assert.equal(pending.status, 'Local changes');
  remote.rev++;
  remote.title = 'Changed in Azure';
  await assert.rejects(service.handle(client, { ...push, token: pending.token }), /changed/);
  assert.equal(writes, 0);
  const refresh = { ...body, file };
  const conflict = await service.handle(client, refresh);
  assert.ok('token' in conflict);
  assert.equal(conflict.status, 'Conflict');
  await service.handle(client, { ...refresh, token: conflict.token });
  const result = await files.read(body.dir, file);
  assert.equal(result.title, remote.title);
  assert.equal(result.module, 'Sales');
  await assert.rejects(service.handle({ ...client, destination: 'other' }, push), /project changed/);
});

it('requires confirmation, consumes it once, and retains the created ID on a suite attachment failure', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'case-create-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const files = new TestCaseFiles(dir);
  const service = new CaseSync(dir, files, async () => ['uat']);
  const local = await files.save('cases', { id: 'A', title: 'Add order', steps: [{ action: 'Save' }] });
  const body = { dir: 'cases', file: local.file, profileId: 'uat', plan: '1', suite: '2', direction: 'push' };
  let writes = 0;
  const client = {
    destination: 'demo',
    async reviewCase(_plan: string, _suite: string, id?: string) {
      if (id) throw new Error('Case ' + id + ' is missing from the suite');
      return undefined;
    },
    async saveCase() { writes++; return { id: '91', rev: 1 }; },
    async attachCase() { throw new Error('Access denied'); },
  };
  await assert.rejects(service.handle(client, { ...body, token: 'guessed' }), /expired/);
  const preview = await service.handle(client, body);
  assert.ok('token' in preview);
  assert.equal(writes, 0);
  await assert.rejects(service.handle(client, { ...body, token: preview.token }), /Created Azure case 91/);
  await assert.rejects(service.handle(client, { ...body, token: preview.token }), /91 is missing/);
  assert.equal(writes, 1);
});

it('canonicalizes equivalent folder spellings, preserves legacy links, allows long remote draft titles, and blocks intervening local edits', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'sync-edge-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const files = new TestCaseFiles(dir);
  const service = new CaseSync(dir, files, async () => ['uat']);
  const saved = await files.save('cases', { id: 'L1', title: 'Local title', steps: [{ action: 'Open' }] });

  // Seed a legacy link keyed by the uncanonical relative folder spelling.
  const baseHash = createHash('sha256').update(JSON.stringify({ title: 'Local title', steps: [{ index: 1, action: 'Open' }] })).digest('hex');
  const legacyKey = createHash('sha256').update(JSON.stringify(['uat', 'cases', saved.file])).digest('hex');
  await writeFile(join(dir, `case-link-${legacyKey}.json`), JSON.stringify({ destination: 'demo', plan: '1', suite: '2', id: '77', rev: 1, base: baseHash }));

  const remote = { id: '77', rev: 2, title: 'Azure title', steps: [{ index: 1, action: 'Open' }], ids: [1], last: 1 };
  let onReview: (() => Promise<void>) | undefined;
  const client = {
    destination: 'demo',
    async reviewCase(_plan: string, _suite: string, id?: string) {
      if (onReview) {
        const cb = onReview;
        onReview = undefined;
        await cb();
      }
      return id ? remote : undefined;
    },
    async saveCase(draft: { title: string }) { return { id: '88', rev: 1, title: draft.title }; },
    async attachCase() {},
  };

  // Equivalent folder spellings (trailing slash and absolute path) still find the legacy link.
  const slashView = await service.handle(client, { profileId: 'uat', dir: 'cases/', file: saved.file, direction: 'pull' });
  assert.ok('status' in slashView);
  assert.equal(slashView.status, 'Azure changes');
  assert.equal(slashView.id, '77');
  const absView = await service.handle(client, { profileId: 'uat', dir: join(dir, 'cases'), file: saved.file, direction: 'pull' });
  assert.ok('token' in absView);
  assert.equal(absView.status, 'Azure changes');

  // An intervening local edit while reviewCase awaits Azure must be rejected at the serialized write boundary.
  onReview = async () => {
    await files.save('cases', { id: 'L1', title: 'Concurrent local edit', steps: [{ action: 'Open' }] }, saved.file);
  };
  await assert.rejects(service.handle(client, { profileId: 'uat', dir: join(dir, 'cases'), file: saved.file, direction: 'pull', token: absView.token }), /changed/);
  assert.equal((await files.read('cases', saved.file)).title, 'Concurrent local edit');

  // New Azure case drafts with empty ID and >64 char titles reach preview and save cleanly.
  const longTitle = 'A'.repeat(80);
  const createPreview = await service.handle(client, {
    profileId: 'uat', plan: '1', suite: '2', direction: 'push',
    draft: { id: '', title: longTitle, steps: [{ action: 'Open form' }] },
  });
  assert.ok('token' in createPreview);
  const created = await service.handle(client, {
    profileId: 'uat', plan: '1', suite: '2', direction: 'push',
    draft: { id: '', title: longTitle, steps: [{ action: 'Open form' }] }, token: createPreview.token,
  });
  assert.ok('id' in created);
  assert.equal(created.id, '88');
});

it('drops canonical and legacy links when a case is deleted, and leaves another case linked', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'sync-recreate-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const files = new TestCaseFiles(dir);
  const service = new CaseSync(dir, files, async () => ['uat']);
  const remote = { id: '77', rev: 2, title: 'Old Azure title', steps: [{ index: 1, action: 'Old step' }], ids: [1], last: 1 };
  const reviewed: Array<string | undefined> = [];
  let previous: unknown = 'not-called';
  const client = {
    destination: 'demo',
    async reviewCase(_plan: string, _suite: string, id?: string) {
      reviewed.push(id);
      return id ? remote : undefined;
    },
    async saveCase(draft: { title: string }, prior?: { id: string }) {
      previous = prior ?? null;
      return { id: '99', rev: 1, title: draft.title };
    },
    async attachCase() {},
  };
  const saved = await files.save('cases', { id: 'TC-REBORN', title: 'First', steps: [{ action: 'Old local' }] });
  const legacyKey = createHash('sha256').update(JSON.stringify(['uat', 'cases', saved.file])).digest('hex');
  const legacyPath = join(dir, `case-link-${legacyKey}.json`);
  await writeFile(legacyPath, JSON.stringify({ destination: 'demo', plan: '1', suite: '2', id: '77', rev: 1, base: 'stale' }));
  const keep = await files.save('cases', { id: 'TC-KEEP', title: 'Keep', steps: [{ action: 'Stay' }] });
  const keepKey = createHash('sha256').update(JSON.stringify(['uat', join(dir, 'cases'), keep.file])).digest('hex');
  await writeFile(join(dir, `case-link-${keepKey}.json`), JSON.stringify({ destination: 'demo', plan: '1', suite: '2', id: '55', rev: 1, base: 'keep' }));

  await files.delete('cases', saved.file);
  await service.forget('cases', saved.file, ['uat']);
  await assert.rejects(readFile(legacyPath), /ENOENT/);

  const reborn = await files.save('cases', { id: 'TC-REBORN', title: 'Reborn', steps: [{ action: 'New step' }] });
  assert.equal(reborn.file, saved.file);
  const needs = await service.handle(client, { profileId: 'uat', dir: 'cases/', file: reborn.file, direction: 'push' });
  assert.equal('needsTarget' in needs && needs.needsTarget, true);
  await assert.rejects(
    service.handle(client, { profileId: 'uat', dir: 'cases', file: reborn.file, direction: 'pull', plan: '1', suite: '2' }),
    /existing Azure case/,
  );
  assert.equal((await files.read('cases', reborn.file)).steps[0].action, 'New step');
  assert.deepEqual(reviewed, [undefined]);

  const preview = await service.handle(client, { profileId: 'uat', dir: 'cases', file: reborn.file, direction: 'push', plan: '1', suite: '2' });
  assert.ok('token' in preview && 'status' in preview);
  assert.equal(preview.status, 'Unlinked');
  assert.equal(preview.id, undefined);
  const pushed = await service.handle(client, {
    profileId: 'uat', dir: 'cases', file: reborn.file, direction: 'push', plan: '1', suite: '2', token: preview.token,
  });
  assert.equal(previous, null);
  assert.equal('id' in pushed && pushed.id, '99');
  assert.equal((await files.read('cases', reborn.file)).steps[0].action, 'New step');

  const kept = await service.handle(client, { profileId: 'uat', dir: 'cases', file: keep.file, direction: 'pull' });
  assert.ok('id' in kept);
  assert.equal(kept.id, '55');
});

it('keeps a link across app saves, but not for a file deleted and recreated outside the app', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'sync-outside-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const files = new TestCaseFiles(dir);
  const service = new CaseSync(dir, files, async () => ['uat']);
  const remote = { id: '77', rev: 2, title: 'Azure title', steps: [{ index: 1, action: 'Azure step' }], ids: [1], last: 1 };
  const reviewed: Array<string | undefined> = [];
  let previous: unknown = 'not-called';
  const client = {
    destination: 'demo',
    async reviewCase(_plan: string, _suite: string, id?: string) {
      reviewed.push(id);
      return id ? remote : undefined;
    },
    async saveCase(draft: { title: string }, prior?: { id: string }) {
      previous = prior ?? null;
      return { id: '99', rev: 1, title: draft.title };
    },
    async attachCase() {},
  };

  // Import Azure case 77 as a linked local file.
  const body = { profileId: 'uat', plan: '1', suite: '2', dir: 'cases', id: '77', rev: 2, direction: 'pull' };
  const preview = await service.handle(client, body);
  assert.ok('token' in preview);
  const imported = await service.handle(client, { ...body, token: preview.token });
  assert.ok('file' in imported);
  const file = imported.file!;
  const push = { profileId: 'uat', dir: 'cases', file, direction: 'push' };

  // Saving through the app replaces the file on disk, and the link follows it.
  await files.save('cases', { ...(await files.read('cases', file)), title: 'Edited in app' }, file);
  const edited = await service.handle(client, push);
  assert.ok('status' in edited);
  assert.equal(edited.status, 'Local changes');
  assert.equal(edited.id, '77');
  assert.equal(edited.replaced, undefined);

  // Delete and recreate the same file outside the app, as a file manager or git would.
  const path = join(dir, 'cases', file);
  await rm(path);
  await writeFile(path, JSON.stringify({ id: 'ADO-77', title: 'Different case', steps: [{ action: 'Unrelated step' }] }, null, 2));
  reviewed.length = 0;
  const needs = await service.handle(client, push);
  assert.equal('needsTarget' in needs && needs.needsTarget, true);
  assert.equal('replaced' in needs && needs.replaced, '77');
  const pullNeeds = await service.handle(client, { ...push, direction: 'pull' });
  assert.equal('needsTarget' in pullNeeds && pullNeeds.needsTarget, true);
  await assert.rejects(service.handle(client, { ...push, direction: 'pull', plan: '1', suite: '2' }), /existing Azure case/);
  assert.equal((await files.read('cases', file)).steps[0].action, 'Unrelated step');
  assert.ok(!reviewed.includes('77'));

  // Publishing with a target creates a new Azure case instead of overwriting 77.
  const fresh = await service.handle(client, { ...push, plan: '1', suite: '2' });
  assert.ok('token' in fresh && 'status' in fresh);
  assert.equal(fresh.status, 'Unlinked');
  assert.equal(fresh.replaced, '77');
  const created = await service.handle(client, { ...push, plan: '1', suite: '2', token: fresh.token });
  assert.equal(previous, null);
  assert.equal('id' in created && created.id, '99');
  assert.ok(!reviewed.includes('77'));
});
