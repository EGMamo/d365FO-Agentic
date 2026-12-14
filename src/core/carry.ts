import type { TestCase, TestResult } from '../testing/types.js';

/** Test case codes a case's steps or preconditions name, such as TC-S2P-083. */
export function referencedCases(tc: Pick<TestCase, 'steps' | 'preconditions'>): string[] {
  const text = [tc.preconditions ?? '', ...tc.steps.map((s) => `${s.action} ${s.expected ?? ''}`)].join(' ');
  return [...new Set([...text.matchAll(/\bTC-[A-Z0-9]+(?:-[A-Z0-9]+)*\b/gi)].map((m) => m[0].toUpperCase()))];
}

type PriorResult = Pick<TestResult, 'testCaseId' | 'title' | 'outcome' | 'interrupted' | 'data' | 'iteration'>;

function matches(code: string, id: string, title: string): boolean {
  const normalized = id.toUpperCase();
  return code === normalized || code === `TC-${normalized}` || code === title.trim().toUpperCase().split(/\s/, 1)[0];
}

/** Context for explicitly named prerequisites only. Never substitute values or cross data rows. */
export function priorValuesFor(
  tc: Pick<TestCase, 'id' | 'steps' | 'preconditions' | 'title'>,
  results: readonly PriorResult[],
  row = 1,
): NonNullable<TestCase['priorValues']> {
  const out: NonNullable<TestCase['priorValues']> = [];
  for (const code of referencedCases(tc)) {
    if (matches(code, tc.id, tc.title)) continue;
    for (let i = results.length - 1; i >= 0; i--) {
      const r = results[i];
      if (r.outcome !== 'passed' || r.interrupted || (r.iteration?.row ?? 1) !== row) continue;
      if (!matches(code, r.testCaseId, r.title)) continue;
      for (const [name, value] of Object.entries(r.data ?? {})) {
        if (value) out.push({ from: code, name: name.replace(/^@/, ''), value });
      }
      break;
    }
  }
  return out;
}
