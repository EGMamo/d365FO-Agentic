import { applyToSteps, rowCount } from '../devops/parameters.js';
import type { TestCase } from '../testing/types.js';

/** Number of parameter rows in a case, including local and linked shared sets. */
export function iterationCount(tc: TestCase): number {
  return Math.max(1, tc.parameterData ? rowCount(tc.parameterData) : 0, tc.parameters?.rows ?? 0);
}

/** Returns an independent case for one 0-based data row, with every step substituted from that same row. */
export function testCaseForIteration(original: TestCase, row: number): TestCase {
  const count = iterationCount(original);
  const selected = Math.max(0, Math.min(Math.trunc(row), count - 1));
  if (!original.sourceSteps && !original.parameterData) return { ...original, steps: original.steps.map((s) => ({ ...s })) };
  const sourceSteps = (original.sourceSteps ?? original.steps).map((s) => ({ ...s }));
  const applied = applyToSteps(sourceSteps, original.parameterData ?? [], selected);
  return {
    ...original,
    steps: applied.steps.map((step) => ({ ...step })),
    sourceSteps,
    parameterData: original.parameterData?.map((s) => ({ names: [...s.names], rows: s.rows.map((r) => ({ ...r })) })),
    ...(applied.summary ? { parameters: { ...applied.summary, carried: [] } } : {}),
  };
}

/** Deterministic first-row default, or every row in source order for --all-iterations. */
export function iterationIndexes(tc: TestCase, all = false): number[] {
  return all ? Array.from({ length: iterationCount(tc) }, (_, i) => i) : [0];
}

export interface IterationOptions {
  allIterations?: boolean;
  /** Restrict selected cases to specific one-based rows, e.g. ["42:2", "42:3"]. */
  caseRows?: string[];
}

/** A user-correctable selection error, suitable for display in the CLI and the run log. */
export class CaseSelectionError extends Error {}

/** Validate the entire selection before starting a case. A removed row must never silently become row one. */
export function iterationPlan(cases: TestCase[], { allIterations, caseRows = [] }: IterationOptions) {
  if (allIterations && caseRows.length) throw new CaseSelectionError('Choose either --case-row or --all-iterations.');
  const byId = new Map(cases.map((tc) => [tc.id, tc]));
  const selected = new Map<string, Set<number>>();
  for (const entry of caseRows) {
    const match = /^([\w.-]+):([1-9]\d*)$/.exec(entry);
    if (!match) throw new CaseSelectionError('Use --case-row ID:ROW with a row number starting at 1.');
    const [, id, rowText] = match;
    const row = Number(rowText);
    const tc = byId.get(id);
    if (!tc || row > iterationCount(tc)) throw new CaseSelectionError(`Case ${id}, row ${rowText} is unavailable. Reload the cases and check the selection.`);
    const rows = selected.get(id) ?? new Set<number>();
    rows.add(row - 1);
    selected.set(id, rows);
  }
  return cases.map((tc) => {
    const rows = selected.get(tc.id);
    return { tc, rows: rows ? [...rows].sort((a, b) => a - b) : iterationIndexes(tc, allIterations) };
  });
}
