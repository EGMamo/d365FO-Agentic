import { readdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import dotenv from 'dotenv';
import { isSealed, type SecretBox } from './secrets.js';
import { isSecretKey, serialize } from './store.js';

/**
 * Secrets the settings files do not cover, encrypted where the computer can protect them (the desktop app):
 *
 * - the data-access sign-in of each profile (`odata/<profile id>.json`), which holds a Microsoft refresh token. A
 *   command the app starts is handed the token, and writes a renewed one as plain text; the app calls this again when
 *   the command ends.
 * - the one-time settings backup and the old per-model files, which hold whatever the profiles held when they were
 *   copied. Nothing reads them, so their values are not handed to commands.
 *
 * Returns the problems, such as a sign-in saved for another Windows user. Without a cipher nothing changes.
 */
export async function protectStoredSecrets(home: string, secrets: SecretBox): Promise<string[]> {
  const problems: string[] = [];
  for (const file of await filesIn(join(home, 'odata'), '.json')) {
    try {
      const stored = JSON.parse(await readFile(file, 'utf8')) as { refreshToken?: unknown };
      if (typeof stored.refreshToken !== 'string' || !stored.refreshToken) continue;
      if (isSealed(stored.refreshToken)) {
        await secrets.open('The data-access sign-in', stored.refreshToken);
      } else if (secrets.protects) {
        await replace(file, JSON.stringify({ ...stored, refreshToken: await secrets.seal(stored.refreshToken) }));
      }
    } catch (e) {
      problems.push(`data-access sign-in: ${(e as Error).message}`);
    }
  }
  if (!secrets.protects) return problems;
  const backup = join(home, 'backups', 'before-simplification-v1');
  for (const dir of [backup, join(backup, 'profiles'), join(backup, 'models'), join(home, 'models')]) {
    for (const file of await filesIn(dir, '.env')) {
      try {
        const entries = Object.entries(dotenv.parse(await readFile(file, 'utf8'))).map(([key, value]) => ({ key, value }));
        if (!entries.some((e) => isSecretKey(e.key) && e.value && !isSealed(e.value))) continue;
        const sealed = await Promise.all(entries.map(async (e) => (isSecretKey(e.key) ? { key: e.key, value: await secrets.seal(e.value, false) } : e)));
        await replace(file, serialize(sealed));
      } catch (e) {
        problems.push(`settings backup: ${(e as Error).message}`);
      }
    }
  }
  return problems;
}

/** The encrypted data-access sign-in of one profile, for handing it to a command run for that profile. */
export async function sealedSignIn(home: string, profileId: string): Promise<string[]> {
  try {
    const { refreshToken } = JSON.parse(await readFile(join(home, 'odata', `${profileId}.json`), 'utf8')) as { refreshToken?: unknown };
    return typeof refreshToken === 'string' && isSealed(refreshToken) ? [refreshToken] : [];
  } catch {
    return [];
  }
}

async function filesIn(dir: string, extension: string): Promise<string[]> {
  try {
    return (await readdir(dir, { withFileTypes: true })).filter((e) => e.isFile() && e.name.endsWith(extension)).map((e) => join(dir, e.name));
  } catch {
    return [];
  }
}

async function replace(file: string, contents: string): Promise<void> {
  await writeFile(`${file}.tmp`, contents, { mode: 0o600 });
  await rename(`${file}.tmp`, file);
}
