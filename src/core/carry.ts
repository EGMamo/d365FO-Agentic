import type { TestCase, TestResult } from '../testing/types.js';

/**
 * Values one case recorded for itself. A later case does not receive them: carry forward only an entity that same
 * case created. `record_value` / `recall_values` are that store. This map is what a replay inside one case would
 * read, and it stays empty unless that case passed.
 *
 * Order for any value a step needs: the value written in the step, then a value this case created, then a master-data
 * lookup, otherwise the step is blocked.
 */
export interface CarriedValue {
  /** The name as the case recorded it, without a leading @. */
  name: string;
  value: string;
  /** The test case that created it. */
  from: string;
}

export type CarriedValues = Map<string, CarriedValue>;

/** `@Field_Name`, `FieldName` and `fieldname` are one name. */
export const carryKey = (name: string): string => name.replace(/^@/, '').toLowerCase().replace(/[^a-z0-9]/g, '');

/** Remembers what a finished case recorded. Nothing from a case that did not pass, or was interrupted. A later value of the same name wins. */
export function rememberValues(carried: CarriedValues, result: Pick<TestResult, 'testCaseId' | 'outcome' | 'interrupted' | 'data'>): void {
  if (result.outcome !== 'passed' || result.interrupted) return;
  for (const [name, value] of Object.entries(result.data ?? {})) {
    const key = carryKey(name);
    if (key && value) carried.set(key, { name: name.replace(/^@/, ''), value, from: result.testCaseId });
  }
}

/**
 * Does not copy another case's values into this one. A later case keeps its own unset parameters.
 * The key normalizer stays for a store that is replayed inside one case.
 */
export function applyCarriedValues(tc: TestCase, carried: CarriedValues): { tc: TestCase; used: Array<{ name: string; from: string }> } {
  void carried;
  return { tc, used: [] };
}
