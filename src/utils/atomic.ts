import { randomUUID } from 'node:crypto';
import { rename, rm, writeFile } from 'node:fs/promises';

/** Readers see either the previous complete file or its replacement. */
export async function atomicWrite(path: string, contents: string | Buffer) {
  const tmp = path + '.' + randomUUID() + '.tmp';
  try {
    await writeFile(tmp, contents, { flag: 'wx', mode: 0o600 });
    await rename(tmp, path);
  } finally {
    await rm(tmp, { force: true });
  }
}
