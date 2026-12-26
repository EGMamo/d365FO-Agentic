import { access, mkdir, readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { isTraceFile, traceOutputDir } from '../mcp/playwright-trace.js';

/** Files under `dir`, without following links. A folder that is not there has none. */
async function filesUnder(dir: string): Promise<string[]> {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch (e) {
    if (['ENOENT', 'ENOTDIR'].includes((e as NodeJS.ErrnoException).code ?? '')) return [];
    throw e;
  }
  const found: string[] = [];
  for (const entry of entries) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) found.push(...await filesUnder(path));
    else if (entry.isFile()) found.push(path);
  }
  return found;
}

/**
 * Earlier versions could record the sign-in in a browser recording (a trace), so the ones made before this version are
 * deleted once: what the browser tool wrote, and the copies in each saved run. The runs, their screenshots and their
 * verdicts stay. Done again at the next start when a file could not be deleted. `home` keeps the note that it was done.
 */
export async function removeOldTraces(home: string, reportDirs: string[]): Promise<{ removed: number; problems: string[] }> {
  const marker = join(home, 'old-traces-removed.json');
  if (await access(marker).then(() => true, () => false)) return { removed: 0, problems: [] };
  const problems: string[] = [];
  let removed = 0;
  for (const dir of new Set(reportDirs)) {
    try {
      const old = [...await filesUnder(traceOutputDir({ REPORT_DIR: dir })), ...(await filesUnder(join(dir, 'history'))).filter(isTraceFile)];
      for (const path of old) {
        try {
          await rm(path, { force: true });
          removed++;
        } catch (e) {
          problems.push((e as Error).message);
        }
      }
    } catch (e) {
      problems.push((e as Error).message);
    }
  }
  if (!problems.length) {
    await mkdir(home, { recursive: true, mode: 0o700 });
    await writeFile(marker, JSON.stringify({ removed, at: new Date().toISOString() }), { mode: 0o600 });
  }
  return { removed, problems };
}
