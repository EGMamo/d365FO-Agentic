import assert from 'node:assert/strict';
import { access, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { offerToDeleteOldChat } from './old-chat-folder.js';

const exists = (path: string): Promise<boolean> => access(path).then(() => true, () => false);
async function folders(t: { after(fn: () => unknown): void }) {
  const dir = await mkdtemp(join(tmpdir(), 'old-chat-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const userData = join(dir, 'app');
  await mkdir(userData);
  return { dir, userData, home: join(dir, 'home'), folder: join(userData, 'openwebui') };
}

describe('the folder of the old Open WebUI chat', () => {
  it('is deleted when the person agrees', async (t) => {
    const { userData, home, folder } = await folders(t);
    await mkdir(join(folder, 'data'), { recursive: true });
    await writeFile(join(folder, 'data', 'webui.db'), 'key');
    const asked: string[] = [];
    assert.equal(await offerToDeleteOldChat({ userData, home, ask: async (path) => { asked.push(path); return true; } }), 'deleted');
    assert.deepEqual(asked, [folder]);
    assert.equal(await exists(folder), false);
    assert.equal(await exists(userData), true);
    assert.equal(await offerToDeleteOldChat({ userData, home, ask: async () => assert.fail('asked again') }), 'none');
  });

  it('is kept, and not asked about again, when the person says so', async (t) => {
    const { userData, home, folder } = await folders(t);
    await mkdir(folder);
    assert.equal(await offerToDeleteOldChat({ userData, home, ask: async () => false }), 'kept');
    assert.equal(await offerToDeleteOldChat({ userData, home, ask: async () => assert.fail('asked again') }), 'kept');
    assert.equal(await exists(folder), true);
  });

  it('asks nothing without the folder, and leaves a link alone', async (t) => {
    const { dir, userData, home, folder } = await folders(t);
    assert.equal(await offerToDeleteOldChat({ userData, home, ask: async () => assert.fail('asked') }), 'none');
    await symlink(dir, folder, 'junction');
    assert.equal(await offerToDeleteOldChat({ userData, home, ask: async () => assert.fail('asked') }), 'none');
  });
});
