import { access, lstat, mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

/**
 * Builds from before the app had its own Chat ran Open WebUI in a folder of the app's data. Its database can still hold
 * the AI key and old conversations, and nothing reads it any more. Offers once to delete the folder; `ask` shows the
 * question. The conversations are the person's, so nothing is deleted without a yes.
 */
export async function offerToDeleteOldChat({ userData, home, ask }: { userData: string; home: string; ask: (folder: string) => Promise<boolean> }): Promise<'none' | 'kept' | 'deleted'> {
  const folder = join(userData, 'openwebui');
  const isFolder = await lstat(folder).then((s) => s.isDirectory(), () => false);
  if (!isFolder) return 'none';
  const answered = join(home, 'old-chat-folder-kept.json');
  if (await access(answered).then(() => true, () => false)) return 'kept';
  if (await ask(folder)) {
    await rm(folder, { recursive: true, force: true, maxRetries: 3 });
    return 'deleted';
  }
  await mkdir(home, { recursive: true, mode: 0o700 });
  await writeFile(answered, JSON.stringify({ folder, at: new Date().toISOString() }), { mode: 0o600 });
  return 'kept';
}
