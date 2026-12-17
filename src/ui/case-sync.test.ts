import assert from 'node:assert/strict';
import { it } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { TestCaseFiles } from '../testing/store.js';
import { CaseSync } from './case-sync.js';

it('compares both copies, expires stale previews, and preserves local metadata across refreshes', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'sync-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const files = new TestCaseFiles(dir);
  const service = new CaseSync(dir, files);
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
  const service = new CaseSync(dir, files);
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
