import { createHash } from 'node:crypto';
import type { StepResult, StepStatus, TestCase, TestResult } from '../testing/types.js';

/** Use the template so changing a parameter value does not invalidate the recording. */
export function caseFingerprint(tc: TestCase, defaultCompany?: string): string {
  const company = tc.legalEntity ?? defaultCompany;
  const steps = (tc.sourceSteps ?? tc.steps).map(s => [s.index, s.action, s.expected ?? '', s.actionPath, s.sharedStepId]);
  return createHash('sha256').update(JSON.stringify([tc.source, tc.id, tc.rev, tc.preconditions, company, steps])).digest('hex');
}

export function publicationBlock(rows: TestResult[], mode?: string, status?: string): string | undefined {
  if (mode === 'dry-run' || rows.some(r => r.executionMode === 'diagnostic')) return 'Diagnostics stay local. Run the cases live before publishing.';
  if (status === 'stopped' || status === 'error' || rows.some(r => r.interrupted || r.executionState === 'interrupted' || r.executionState === 'error'))
    return 'Interrupted runs and execution errors cannot be published.';
  if (!rows.length) return 'Nothing to upload.';
  if (rows.some(r => !r.executionMode && mode !== 'live')) return 'Unknown run mode. Confirm a legacy live run explicitly with --legacy-live.';
  for (const row of rows) {
    if (row.executionMode && !['live', 'replay'].includes(row.executionMode)) return 'Invalid execution mode.';
    if (row.outcome === 'passed' && (row.verification?.required.some(id => !row.verification?.verified.includes(id)) ||
      row.steps?.some(step => step.status !== 'passed' || step.verified === false))) return 'A passing case contains unverified or incomplete steps.';
  }
  return undefined;
}

export function assertPublishable(rows: TestResult[], mode?: string, status?: string) {
  const reason = publicationBlock(rows, mode, status);
  if (reason) throw new Error(reason);
}

/** Steps with an expected result that were not both reported as passed and marked verified (or not reported at all). */
export function unverifiedSteps(tc: TestCase, steps: StepResult[]): number[] {
  return tc.steps
    .filter((t) => t.expected)
    .filter((t) => {
      const r = steps.find((s) => s.index === t.index);
      if (!r) return true;
      return r.status !== 'passed' || r.verified !== true;
    })
    .map((t) => t.index);
}

/**
 * The model's failed or blocked verdict made to agree with its step verdicts. "failed" claims a product defect: when
 * no step failed and a step was blocked, the case is blocked. (With no step verdicts at all there is nothing to judge
 * by, so the model's word stands.) And a case with a failed step is failed, even when the model called it blocked
 * because a later step could not run, so the defect is not hidden among data problems. A live case is never "skipped":
 * that word would let it end without a verdict, so it is failed or blocked like any other. `said` is the model's reason.
 */
export function rollupOutcome(outcome: StepStatus, steps: StepResult[], said?: string): { outcome: StepStatus; errorMessage?: string } {
  const failed = steps.filter((s) => s.status === 'failed').sort((a, b) => a.index - b.index);
  const blocked = steps.filter((s) => s.status === 'blocked').sort((a, b) => a.index - b.index);
  const detail = (s: StepResult): string => s.errorMessage ?? s.observed ?? 'no details were reported';
  if (outcome === 'failed' && !failed.length && blocked.length) {
    return {
      outcome: 'blocked',
      errorMessage: `Not counted as failed: no step failed. Step ${blocked[0].index} blocked${blocked[0].cause ? ` (${blocked[0].cause})` : ''}: ${detail(blocked[0])}`,
    };
  }
  if ((outcome === 'blocked' || outcome === 'skipped') && failed.length) {
    return { outcome: 'failed', errorMessage: `Step ${failed.map((s) => s.index).join(', ')} failed: ${detail(failed[0])}` };
  }
  if (outcome === 'skipped') {
    return {
      outcome: 'blocked',
      errorMessage: `Not counted as skipped: the case was started, so its steps decide.${blocked.length ? ` Step ${blocked[0].index} blocked: ${detail(blocked[0])}` : said ? ` The AI said: ${said}` : ' The AI ended it as skipped without a reason.'}`,
    };
  }
  return { outcome };
}

/** The model cannot declare a pass that contradicts the recorded required steps. */
export function verifiedCaseVerdict(tc: TestCase, steps: StepResult[]): { outcome: StepStatus; errorMessage?: string } {
  const failed = steps.filter((s) => s.status === 'failed');
  if (failed.length) return { outcome: 'failed', errorMessage: `Not counted as passed: step ${failed.map((s) => s.index).join(', ')} failed.` };
  const incomplete = tc.steps.filter((s) => steps.find((r) => r.index === s.index)?.status !== 'passed');
  if (!tc.steps.length || incomplete.length) return {
    outcome: 'blocked', errorMessage: `Not counted as passed: ${tc.steps.length ? `required step ${incomplete.map((s) => s.index).join(', ')} was not completed as passed` : 'the case has no required steps'}.`,
  };
  const unverified = unverifiedSteps(tc, steps);
  if (unverified.length) return { outcome: 'blocked', errorMessage: `Not counted as passed: step ${unverified.join(', ')} has an expected result that was not verified against the page.` };
  return { outcome: 'passed' };
}
