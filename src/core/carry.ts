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

/** Test case codes a case's steps or preconditions name, such as TC-S2P-083. */
export function referencedCases(tc: Pick<TestCase, 'steps' | 'preconditions'>): string[] {
  const text = [tc.preconditions ?? '', ...tc.steps.map((s) => `${s.action} ${s.expected ?? ''}`)].join(' ');
  return [...new Set([...text.matchAll(/\bTC-[A-Z0-9]+(?:-[A-Z0-9]+)*\b/gi)].map((m) => m[0].toUpperCase()))];
}

/**
 * The values each case this one names recorded in this run, when that case passed. A case is matched by its id or by
 * the code its title starts with. The newest passing result of a case wins.
 */
export function priorValuesFor(
  tc: Pick<TestCase, 'id' | 'steps' | 'preconditions' | 'title'>,
  results: ReadonlyArray<Pick<TestResult, 'testCaseId' | 'title' | 'outcome' | 'interrupted' | 'data'>>,
): Array<{ from: string; name: string; value: string }> {
  const own = (tc.title.match(/^\s*(TC-[A-Z0-9-]+?)(?:\s|$)/i)?.[1] ?? '').toUpperCase();
  const out: Array<{ from: string; name: string; value: string }> = [];
  for (const code of referencedCases(tc)) {
    if (code === own || code === `TC-${tc.id}`.toUpperCase()) continue;
    const result = [...results].reverse().find((r) => r.outcome === 'passed' && !r.interrupted &&
      ((r.title ?? '').toUpperCase().startsWith(`${code} `) || (r.title ?? '').toUpperCase() === code || `TC-${r.testCaseId}`.toUpperCase() === code));
    for (const [name, value] of Object.entries(result?.data ?? {})) if (value) out.push({ from: code, name: name.replace(/^@/, ''), value });
  }
  return out;
}
