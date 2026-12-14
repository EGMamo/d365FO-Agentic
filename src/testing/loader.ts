import { readFile, readdir } from 'node:fs/promises';
import { join, extname } from 'node:path';
import type { TestCase } from './types.js';
import { duplicateCaseIds, parseCaseFile, TestCaseFileError } from './store.js';

/**
 * Load a directory of local test-case JSON files. Each file must match the
 * `TestCase` shape (with `source` defaulted to `local`).
 */
export async function loadLocalTestCases(dir: string): Promise<TestCase[]> {
  const entries = await readdir(dir, { withFileTypes: true });
  const cases: TestCase[] = [];
  for (const e of entries) {
    if (!e.isFile() || extname(e.name).toLowerCase() !== '.json') continue;
    const raw = await readFile(join(dir, e.name), 'utf8');
    try {
      cases.push({ ...parseCaseFile(e.name, raw), source: 'local' });
    } catch (e2) {
      if (!(e2 instanceof TestCaseFileError)) throw e2;
      console.warn(`Skipping ${e.name}: ${e2.message}`);
    }
  }
  const duplicates = duplicateCaseIds(cases);
  for (const id of duplicates) console.warn(`Skipping duplicate case ID ${id}. Give each case a unique ID.`);
  return cases.filter((c) => !duplicates.has(c.id));
}
