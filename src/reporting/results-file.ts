import type { StepStatus, TestResult } from '../testing/types.js';

const STATUSES: readonly StepStatus[] = ['passed', 'failed', 'skipped', 'blocked'];

const text = (v: unknown): boolean => typeof v === 'string';
const number = (v: unknown): boolean => typeof v === 'number' && Number.isFinite(v);
const status = (v: unknown): boolean => STATUSES.includes(v as StepStatus);
const record = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const texts = (v: unknown): boolean => Array.isArray(v) && v.every(text);
const optional = (check: (v: unknown) => boolean) => (v: unknown): boolean => v === undefined || check(v);

/** The fields the reports, the upload and saving parameters read, and what a run writes in each. */
const FIELDS: Record<string, (v: unknown) => boolean> = {
  testCaseId: text,
  title: text,
  outcome: status,
  durationMs: number,
  steps: (v) => Array.isArray(v) && v.every((s) => record(s) && number(s.index) && status(s.status)
    && [s.observed, s.errorMessage, s.screenshotPath, s.actionPath, s.cause].every(optional(text))),
  artifacts: optional(texts),
  runId: optional(text),
  errorMessage: optional(text),
  failureCategory: optional(text),
  firstOutcome: optional(status),
  previousOutcome: optional(status),
  attemptCount: optional(number),
  iteration: optional((v) => record(v) && number(v.row) && number(v.count)),
  replay: optional((v) => record(v) && ['passed', 'failed'].includes(v.outcome as string) && optional(number)(v.step) && optional(text)(v.error)),
  policyBlocks: optional(texts),
  timeouts: optional(texts),
  menuItems: optional(texts),
  forms: optional(texts),
  learnings: optional(texts),
  data: optional((v) => record(v) && Object.values(v).every(text)),
  usage: optional((v) => record(v) && optional(number)(v.costUsd)),
  suggestedParameters: optional((v) => Array.isArray(v) && v.every((p) => record(p) && text(p.name) && text(p.value))),
};

/** A results file can come from someone else: checks that it is what a run writes before anything uses it. */
export function checkResults(value: unknown): TestResult[] {
  if (!Array.isArray(value)) throw new Error('Expected a results.json array.');
  value.forEach((row: unknown, i) => {
    if (!record(row)) throw new Error(`This is not a results.json of a run: result ${i + 1} is not an object.`);
    for (const [field, valid] of Object.entries(FIELDS)) {
      if (!valid(row[field])) throw new Error(`This is not a results.json of a run: result ${i + 1} has an unexpected "${field}".`);
    }
  });
  return value as TestResult[];
}
