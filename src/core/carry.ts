import type { TestCase, TestResult } from '../testing/types.js';

/** Test case codes a case's steps or preconditions name, such as TC-S2P-083. */
export function referencedCases(tc: Pick<TestCase, 'steps' | 'preconditions'>): string[] {
  const text = [tc.preconditions ?? '', ...tc.steps.map((s) => `${s.action} ${s.expected ?? ''}`)].join(' ');
  return [...new Set([...text.matchAll(/\bTC-[A-Z0-9]+(?:-[A-Z0-9]+)*\b/gi)].map((m) => m[0].toUpperCase()))];
}

type PriorResult = Pick<TestResult, 'testCaseId' | 'title' | 'outcome' | 'interrupted' | 'data' | 'iteration' | 'company'>;

function matches(code: string, id: string, title: string): boolean {
  const normalized = id.toUpperCase();
  return code === normalized || code === `TC-${normalized}` || code === title.trim().toUpperCase().split(/\s/, 1)[0];
}

/** Enough for a long chain of cases without filling the prompt. */
const MAX_OTHER_VALUES = 40;

/**
 * What earlier cases of the run recorded when they passed: first the cases this one names by their code, then the
 * others, newest first, since a case can also mean one in its own words ("the order made in the previous case").
 * The agent decides which of those is meant. A case of another company is used only when it is named: F&O numbers
 * documents per company, so the same number can be an unrelated record there. Never substitutes values or crosses data rows.
 */
export function priorValuesFor(
  tc: Pick<TestCase, 'id' | 'steps' | 'preconditions' | 'title'>,
  results: readonly PriorResult[],
  row = 1,
  company?: string,
): NonNullable<TestCase['priorValues']> {
  const out: NonNullable<TestCase['priorValues']> = [];
  const used = new Set<string>();
  const usable = (r: PriorResult): boolean => r.outcome === 'passed' && !r.interrupted && (r.iteration?.row ?? 1) === row;
  const add = (r: PriorResult, from: string, named: boolean): void => {
    used.add(r.testCaseId);
    for (const [name, value] of Object.entries(r.data ?? {})) if (value) out.push({ from, name: name.replace(/^@/, ''), value, named });
  };
  for (const code of referencedCases(tc)) {
    if (matches(code, tc.id, tc.title)) continue;
    for (let i = results.length - 1; i >= 0; i--) {
      const r = results[i];
      if (!usable(r) || !matches(code, r.testCaseId, r.title)) continue;
      add(r, code, true);
      break;
    }
  }
  const named = out.length;
  const sameCompany = (r: PriorResult): boolean => !company || !r.company || r.company.toLowerCase() === company.toLowerCase();
  for (let i = results.length - 1; i >= 0; i--) {
    const r = results[i];
    if (usable(r) && sameCompany(r) && r.testCaseId !== tc.id && !used.has(r.testCaseId)) add(r, r.title.trim() || r.testCaseId, false);
  }
  return out.slice(0, named + MAX_OTHER_VALUES);
}

/** The `Name=Value` pairs a person gave for the run, such as a document whose own case did not pass. */
export function givenValues(pairs: readonly string[] = []): NonNullable<TestCase['priorValues']> {
  return pairs.map((pair) => {
    const at = pair.indexOf('=');
    const name = pair.slice(0, Math.max(at, 0)).trim().replace(/^@/, '');
    const value = pair.slice(at + 1).trim();
    if (!name || !value || /[\r\n]/.test(pair)) throw new Error('--value takes a name and a value, such as --value "Order=PO-1".');
    return { from: 'Given when the run was started', name, value, named: false, given: true };
  });
}
