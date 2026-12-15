import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { TestCase } from './types.js';
import { caseFileNames, duplicateCaseIds, parseCaseFile, TestCaseFileError } from './store.js';

/**
 * Load a directory of local test-case JSON files. Each file must match the
 * `TestCase` shape (with `source` defaulted to `local`).
 */
export async function loadLocalTestCases(dir: string, onInvalid = (reason: string) => console.warn(`Skipping ${reason}`)): Promise<TestCase[]> {
  const cases: TestCase[] = [];
  for (const file of await caseFileNames(dir)) {
    const raw = await readFile(join(dir, file), 'utf8');
    try {
      cases.push({ ...parseCaseFile(file, raw), source: 'local' });
    } catch (e) {
      if (!(e instanceof TestCaseFileError)) throw e;
      onInvalid(`${file}: ${e.message}`);
    }
  }
  const duplicates = duplicateCaseIds(cases);
  for (const id of duplicates) onInvalid(`duplicate case ID ${id}. Give each case a unique ID.`);
  return cases.filter((c) => !duplicates.has(c.id));
}
