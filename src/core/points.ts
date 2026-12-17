import type { TestCase } from '../testing/types.js';
import { CaseSelectionError } from './iterations.js';

/** A test point identifies one specific configuration within a suite. */
export function selectPoints(cases: TestCase[], selections: string[] = []) {
  const choices = new Map<string, number>();
  for (const selection of selections) {
    const match = /^(\d+):([1-9]\d*)$/.exec(selection);
    if (!match || choices.has(match[1])) throw new CaseSelectionError('Choose one --case-point CASE:POINT per case.');
    choices.set(match[1], Number(match[2]));
  }
  const resolved: string[] = [];
  for (const tc of cases) {
    const points = tc.points ?? [];
    const choice = choices.get(tc.id);
    const point = choice ? points.find(p => p.id === choice) : points.length === 1 ? points[0] : undefined;
    if (!point && (choice || points.length > 1)) {
      throw new CaseSelectionError(`Select a configuration for case ${tc.id} with --case-point CASE:POINT. Available points: ${points.map(p => p.id + ' (' + (p.name ?? p.configurationId ?? 'unnamed') + ')').join(', ') || 'none'}.`);
    }
    if (point) {
      tc.testPointId = point.id;
      tc.configurationId = point.configurationId;
      resolved.push(tc.id + ':' + point.id);
    }
    choices.delete(tc.id);
  }
  if (choices.size) throw new CaseSelectionError('A selected test point belongs to a case outside this run.');
  return resolved;
}
