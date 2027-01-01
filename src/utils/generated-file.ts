import { lstatSync, mkdirSync, readlinkSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, parse, resolve, sep } from 'node:path';
import { randomUUID } from 'node:crypto';

/** Validate each component before creating the next one, including on a first run. */
export function outputDirectory(folder: string): void {
  const absolute = resolve(folder);
  let current = parse(absolute).root;
  for (const part of absolute.slice(current.length).split(sep).filter(Boolean)) {
    current = join(current, part);
    if (!lstatSync(current, { throwIfNoEntry: false })) {
      try { mkdirSync(current, { mode: 0o700 }); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
    }
    // macOS owns the root-level /var and /tmp aliases. Only accept their exact system targets.
    const info = lstatSync(current);
    if (process.platform === 'darwin' && info.uid === 0 && info.isSymbolicLink() &&
        (current === '/var' || current === '/tmp') && resolve('/', readlinkSync(current)) === '/private' + current) {
      current = '/private' + current;
      if (lstatSync(current).isDirectory()) continue;
    }
    if (!info.isDirectory()) throw new Error('Expected an ordinary output directory: ' + current);
  }
}

export function checkOutput(file: string): void {
  outputDirectory(dirname(file));
  const entry = lstatSync(file, { throwIfNoEntry: false });
  if (entry && !entry.isFile()) throw new Error('Expected an ordinary output file: ' + file);
}

/** Replace the entry itself. Never open an existing file for truncation, even when it has hard links. */
export function writeOutput(file: string, data: string | Buffer, _encoding?: 'utf8'): void {
  checkOutput(file);
  const staging = join(dirname(file), '.' + randomUUID() + '.tmp');
  writeFileSync(staging, data, { flag: 'wx', mode: 0o600 });
  try { renameSync(staging, file); }
  catch (error) { unlinkSync(staging); throw error; }
}
