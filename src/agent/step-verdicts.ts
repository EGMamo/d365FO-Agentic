import type { StepCause, StepResult, StepStatus, TestCase } from '../testing/types.js';
import type { PageEvidence } from './evidence.js';
import { FORM_OPEN_MESSAGE, type AttemptGuard, type RunStop } from './run-guard.js';
import { isDescriptive, placeholderKey, type Placeholder } from './preflight.js';
import { unverifiedSteps } from '../core/verdict.js';
import { finishRecordingStep, type RecordingState } from '../replay/recording.js';
import { LIMITS, type Clean } from './text-limits.js';

/*
 * The step verdicts the model reports, and the corrections the run makes to them: a failure after a blocked step is
 * recorded as blocked (its likely consequence), steps that share a missing placeholder are blocked together, and
 * both are undone when the blocking step turns out not to be blocked after all.
 */

export const STEP_STATUSES: readonly StepStatus[] = ['passed', 'failed', 'skipped', 'blocked'];
/** Common slips from smaller models ("pass" / "fail") mapped onto the recorded status vocabulary. */
const STEP_STATUS_ALIASES: Record<string, StepStatus> = { pass: 'passed', fail: 'failed', skip: 'skipped', block: 'blocked' };
const STEP_CAUSES: readonly StepCause[] = ['not_found', 'no_access', 'sign_in', 'missing_data', 'other'];

export function normalizeStepStatus(value: unknown): StepStatus | undefined {
  if (typeof value !== 'string') return undefined;
  const key = value.trim().toLowerCase();
  if ((STEP_STATUSES as readonly string[]).includes(key)) return key as StepStatus;
  return STEP_STATUS_ALIASES[key];
}
/** A blocked step with one of these causes makes a later failure a likely consequence, not a defect of its own. */
export const DEPENDENCY_CAUSES: ReadonlySet<StepCause> = new Set(['missing_data', 'not_found', 'no_access']);

/** Bookkeeping behind the step verdicts the run corrects on the model's behalf. */
export interface VerdictState {
  /**
   * Steps preflight found missing data for (blocked before the run, or with an unset expected result). Preflight
   * blocks them for a reason of their own, so they never turn a later failure into blocked.
   */
  preflight: Set<number>;
  /**
   * Steps recorded because of another step: `from` is that step. With `original`, a failure recorded as blocked
   * (restored if `from` turns out not to be blocked after all); without it, a step blocked on a shared placeholder.
   */
  derived: Map<number, { from: number; original?: StepResult }>;
  /** Failures recorded as blocked in the current model response. */
  converted: number[];
  /** finish_test was already kept open once for such failures. */
  confirmAsked: boolean;
  /** Steps whose last report was refused, so they still have no verdict from it. */
  refused: Set<number>;
  /** finish_test was held once for the steps without a verdict or not verified. */
  unreportedAsked: boolean;
  /** For a step that names a page by its menu path: the title last seen in it, and whether the named page was seen. */
  pages: Map<number, { reached: boolean; title: string; asked: string; questioned?: boolean }>;
}

/** What recording a verdict reads and changes. */
export interface VerdictContext {
  tc: TestCase;
  steps: StepResult[];
  recording: RecordingState;
  guard: AttemptGuard;
  /** Whether a form is already open, and how many observations have run since it opened. */
  progress: { step: number | undefined; formOpen: boolean; observations: number };
  /** The placeholders of each step (0 = preconditions), to block the other steps that use one found missing. */
  placeholders: Map<number, Placeholder[]>;
  verdicts: VerdictState;
  learnings: string[];
  /** What was read from the page and the data. Left out in a dry run, which reads nothing it could judge. */
  evidence?: PageEvidence;
}

/** What a verdict tool tells the model, and whether the attempt ends. */
export interface VerdictReply {
  content: string;
  errored?: boolean;
  refused?: boolean;
  /** The verdict needs a quote from a page read, so the next read must not be held as a repeat. */
  needsRead?: boolean;
  stop?: RunStop;
  done?: boolean;
  outcome?: StepStatus;
  errorMessage?: string;
}

const failed = (error: string): VerdictReply => ({ content: JSON.stringify({ error }), errored: true });

/** report_step: records one step verdict. */
export function reportStep(args: Record<string, unknown>, ctx: VerdictContext, clean: Clean): VerdictReply {
  const r = recordStep(args, ctx, 'report_step', clean);
  if ('error' in r) return { content: JSON.stringify({ error: r.error }), errored: true, ...(r.refused ? { refused: true } : {}), ...(r.needsRead ? { needsRead: true } : {}) };
  return { content: JSON.stringify(r.reply), ...(r.stop ? { stop: r.stop } : {}) };
}

/** report_steps: records several step verdicts in order, until one stops the attempt. */
export function reportSteps(args: Record<string, unknown>, ctx: VerdictContext, clean: Clean): VerdictReply {
  const list = Array.isArray(args.steps) ? args.steps : undefined;
  if (!list?.length) return failed('Pass `steps`: a non-empty array of step verdicts, each with the fields of report_step. Nothing was recorded.');
  if (list.length > ctx.tc.steps.length) return failed(`The case has ${ctx.tc.steps.length} steps; got ${list.length} verdicts. Nothing was recorded.`);
  const replies: unknown[] = [];
  let errors = 0;
  let refused = false;
  let needsRead = false;
  for (const item of list) {
    const entry = item && typeof item === 'object' && !Array.isArray(item) ? (item as Record<string, unknown>) : {};
    const r = recordStep(entry, ctx, 'report_steps', clean);
    if ('error' in r) {
      errors++;
      if (r.refused) refused = true;
      if (r.needsRead) needsRead = true;
      replies.push({ index: entry.index ?? null, error: r.error });
      continue;
    }
    replies.push(r.reply);
    // A sign-in problem ends the attempt: the remaining entries are not recorded.
    if (r.stop) return { content: JSON.stringify({ results: replies }), stop: r.stop };
  }
  return { content: JSON.stringify({ results: replies }), ...(needsRead ? { needsRead: true } : {}), ...(errors === list.length ? { errored: true, ...(refused ? { refused: true } : {}) } : {}) };
}

/** finish_test: the model's verdict for the case, kept open once when a failure was just recorded as blocked. */
export function finishTest(args: Record<string, unknown>, ctx: VerdictContext, clean: Clean): VerdictReply {
  const outcome = normalizeStepStatus(args.outcome);
  if (!outcome) {
    return failed(`Invalid outcome ${JSON.stringify(args.outcome)}. Use one of: ${STEP_STATUSES.join(', ')}. The test is still open; call finish_test again.`);
  }
  // A failure recorded as blocked in this same response: the model has not seen why, so it could not say that
  // the failure is a defect of its own. Keep the test open once to let it, rather than hide a real defect.
  const unseen = ctx.verdicts.converted.filter((i) => ctx.steps.find((s) => s.index === i)?.status === 'blocked');
  if (unseen.length && !ctx.verdicts.confirmAsked) {
    ctx.verdicts.confirmAsked = true;
    return {
      content: JSON.stringify({
        ok: false,
        testStillOpen: true,
        note: `Step ${unseen.join(', ')} ${unseen.length > 1 ? 'were' : 'was'} recorded as blocked, not failed, because an earlier step was blocked. If a failure is a product defect of its own, report that step again with independent: true. Then call finish_test again.`,
      }),
    };
  }
  const open = unreported(ctx, outcome);
  // One passed step left unverified keeps the whole case from passing, though a later step may have shown its result.
  const unchecked = ctx.evidence && (outcome === 'passed' || ctx.steps.every((s) => s.status === 'passed'))
    ? unverifiedSteps(ctx.tc, ctx.steps).filter((i) => ctx.steps.find((s) => s.index === i)?.status === 'passed')
    : [];
  if ((open.length || unchecked.length) && !ctx.verdicts.unreportedAsked) {
    ctx.verdicts.unreportedAsked = true;
    return {
      content: JSON.stringify({
        ok: false,
        testStillOpen: true,
        note: [
          open.length ? `Step ${open.join(', ')} ${open.length > 1 ? 'have' : 'has'} no verdict yet${open.some((i) => ctx.verdicts.refused.has(i)) ? ' (a refused report records nothing)' : ''}. Report what really happened in each, as passed only if it was done and checked.` : '',
          unchecked.length ? `Step ${unchecked.join(', ')} passed without its expected result being verified, so the case cannot count as passed. If something read since then, or a read you can still make, shows the whole expected result, report the step again with verified=true and quote it. If not, leave the step as it is.` : '',
          'Then call finish_test again.',
        ].filter(Boolean).join(' '),
      }),
      needsRead: true,
    };
  }
  const errorMessage = typeof args.errorMessage === 'string' ? clean(args.errorMessage, LIMITS.error) : undefined;
  const summary = typeof args.summary === 'string' ? clean(args.summary, LIMITS.summary) : '';
  if (summary) ctx.learnings.push(summary);
  return {
    content: JSON.stringify({ ok: true }),
    done: true,
    outcome,
    errorMessage,
  };
}

/**
 * Steps that were left out by mistake when the case ends: their report was refused, a later step has a verdict, or the
 * case is said to have passed. Steps after the one that stopped the case were simply not reached.
 */
function unreported(ctx: VerdictContext, outcome: StepStatus): number[] {
  const order = ctx.tc.steps.map((s) => s.index);
  const last = Math.max(-1, ...ctx.steps.map((s) => order.indexOf(s.index)));
  return order.filter((index, at) => !ctx.steps.some((s) => s.index === index) && (ctx.verdicts.refused.has(index) || (ctx.steps.length > 0 && (at < last || outcome === 'passed'))));
}

/** Records one step verdict, and remembers a refused one until the step has a verdict. */
function recordStep(args: Record<string, unknown>, ctx: VerdictContext, tool: 'report_step' | 'report_steps', clean: Clean): ReturnType<typeof validateAndRecord> {
  const r = validateAndRecord(args, ctx, tool, clean);
  const index = Number(args.index);
  if ('error' in r) {
    if (ctx.tc.steps.some((s) => s.index === index)) ctx.verdicts.refused.add(index);
  } else ctx.verdicts.refused.delete(index);
  return r;
}

/**
 * Validates and records one step verdict (report_step, or one entry of report_steps).
 *
 * Two corrections keep the verdicts honest without costing model turns:
 * - A failure after an earlier step was blocked for missing data or a missing page is recorded as blocked: it is
 *   almost always the consequence (the record that could not be saved is then not found), not a product defect.
 *   The model can still record a defect of its own with `independent: true`.
 * - A step blocked for missing data blocks every not-yet-reported step that uses the same placeholder.
 */
function validateAndRecord(
  args: Record<string, unknown>,
  ctx: VerdictContext,
  tool: 'report_step' | 'report_steps',
  clean: Clean,
): { error: string; refused?: boolean; needsRead?: boolean } | { reply: Record<string, unknown>; stop?: RunStop } {
  const validIndexes = ctx.tc.steps.map((s) => s.index);
  const index = typeof args.index === 'string' && /^\d+$/.test(args.index) ? Number(args.index) : args.index;
  if (typeof index !== 'number' || !validIndexes.includes(index)) {
    return { error: `Invalid step index ${JSON.stringify(index)}. Use one of: ${validIndexes.join(', ')}. Nothing was recorded.` };
  }
  const status = normalizeStepStatus(args.status);
  if (!status) {
    return { error: `Invalid status ${JSON.stringify(args.status)} for step ${index}. Use one of: ${STEP_STATUSES.join(', ')}. Nothing was recorded.` };
  }
  if (ctx.progress.formOpen && args.cause === 'missing_data' && (status === 'blocked' || status === 'skipped' || status === 'failed')) {
    return { error: FORM_OPEN_MESSAGE, refused: true };
  }
  const page = ctx.verdicts.pages.get(index);
  if (status === 'passed' && page && !page.reached && !page.questioned) {
    // Asked once: F&O gives some pages another title than their menu item.
    page.questioned = true;
    return { error: `Step ${index} names the page "${page.asked}", but the page seen in it is titled "${page.title}". If that is another page, open the one the step names (search for its caption) and do the step there. If it is the same page under another title, call ${tool} again and say in \`observed\` how you know. Nothing was recorded.`, needsRead: true };
  }
  const expected = ctx.tc.steps.find((s) => s.index === index)?.expected;
  if (expected && status === 'passed' && typeof args.verified !== 'boolean') {
    return { error: `Step ${index} has an expected result (${clean(expected, 200)}). Check it against a fresh browser_snapshot, then call ${tool} again with verified=true (quote what you saw in \`observed\`), or verified=false if you could not check it. Nothing was recorded.` };
  }
  if (expected && status === 'passed' && args.verified === true) {
    const problem = ctx.evidence?.check(index, typeof args.observed === 'string' ? args.observed : '');
    if (problem) return { error: `Step ${index} was not recorded as verified. ${problem}, then call ${tool} again. If the page does not show the expected result, report the step failed, or verified=false if you could not check it. Nothing was recorded.`, needsRead: true };
  }
  const step: StepResult = {
    index,
    status,
    ...((ctx.tc.sourceSteps ?? ctx.tc.steps).find((s) => s.index === index)?.actionPath ? { actionPath: (ctx.tc.sourceSteps ?? ctx.tc.steps).find((s) => s.index === index)!.actionPath } : {}),
    ...(typeof args.verified === 'boolean' ? { verified: args.verified } : {}),
    ...((status === 'failed' || status === 'blocked') && STEP_CAUSES.includes(args.cause as StepCause) ? { cause: args.cause as StepCause } : {}),
    observed: typeof args.observed === 'string' ? clean(args.observed, LIMITS.observed) : undefined,
    errorMessage: typeof args.errorMessage === 'string' ? clean(args.errorMessage, LIMITS.error) : undefined,
    durationMs: 0,
  };
  const reply: Record<string, unknown> = { ok: true, recorded: index };
  const v = ctx.verdicts;
  // The model now speaks for this step itself: it is no longer derived from another one.
  v.derived.delete(index);

  // A sign-in failure is never a consequence of missing data: it must stop the run as it always did.
  const original = { ...step };
  if (step.status === 'failed' && args.independent !== true && step.cause !== 'sign_in') {
    const blocker = blockerFor(index, ctx);
    if (blocker) {
      convertToBlocked(step, original, blocker, clean);
      v.derived.set(index, { from: blocker.index, original });
      v.converted.push(index);
      reply.recordedAs = 'blocked';
      reply.note = `Recorded as blocked, not failed: step ${blocker.index} before it was blocked (${blocker.cause}), and a failure after that is usually its consequence (a record that was never saved cannot be found). If this step failed for a reason of its own, a product defect, report it again with independent: true.`;
    }
  }

  const existing = ctx.steps.findIndex((s) => s.index === index);
  if (existing >= 0) ctx.steps[existing] = step;
  else ctx.steps.push(step);
  finishRecordingStep(ctx.recording, index, step.status, step.observed ?? step.errorMessage);

  // Only a block the model reported itself says which placeholder is missing.
  if (step.status === 'blocked' && step.cause === 'missing_data' && reply.recordedAs === undefined) {
    const also = blockSharedPlaceholders(step, ctx, clean);
    if (also.length) {
      reply.alsoBlocked = also;
      reply.alsoBlockedNote = `Step ${also.join(', ')} ${also.length > 1 ? 'use' : 'uses'} the same placeholder and ${also.length > 1 ? 'were' : 'was'} recorded as blocked too: do not run ${also.length > 1 ? 'them' : 'it'}.`;
    }
  }

  // A step that is no longer blocked releases the steps recorded because of it.
  if (!(step.status === 'blocked' && step.cause && DEPENDENCY_CAUSES.has(step.cause))) {
    const { released, restored } = releaseDependents(index, ctx, clean);
    if (released.length) {
      reply.released = released;
      reply.releasedNote = `Step ${released.join(', ')} ${released.length > 1 ? 'were' : 'was'} only blocked because of step ${index} and ${released.length > 1 ? 'are' : 'is'} open again: run ${released.length > 1 ? 'them' : 'it'}.`;
    }
    if (restored.length) reply.restoredAsFailed = restored;
  }

  if ((step.status === 'failed' || step.status === 'blocked') && step.cause === 'sign_in') {
    const stop = ctx.guard.authStop({ kind: 'mfa', evidence: step.observed ?? 'reported by the model' });
    if (stop) return { reply, stop };
  }
  return { reply };
}

/** The closest earlier step blocked for missing data, a missing page or missing access. Preflight's blocks do not count. */
function blockerFor(index: number, ctx: VerdictContext, except?: number): StepResult | undefined {
  return ctx.steps
    .filter((s) => s.index < index && s.index !== except && !ctx.verdicts.preflight.has(s.index) && s.status === 'blocked' && s.cause && DEPENDENCY_CAUSES.has(s.cause))
    .sort((a, b) => b.index - a.index)[0];
}

function convertToBlocked(step: StepResult, original: StepResult, blocker: StepResult, clean: Clean): void {
  step.status = 'blocked';
  step.cause = blocker.cause;
  const reported = original.errorMessage ?? original.observed ?? 'no details were given';
  step.errorMessage = clean(`Depends on step ${blocker.index}, which was blocked (${blocker.cause}). Reported failure${original.cause ? ` (${original.cause})` : ''}: ${reported}`, LIMITS.error);
}

/**
 * After step `from` was recorded as not blocked: steps blocked on its placeholder count as not reported again, and
 * failures recorded as blocked because of it are failures again, unless another earlier step still blocks them.
 */
function releaseDependents(from: number, ctx: VerdictContext, clean: Clean): { released: number[]; restored: number[] } {
  const released: number[] = [];
  const restored: number[] = [];
  // Released steps are sources too: a failure converted because of a step that was itself only blocked on step
  // `from`'s placeholder is released with it.
  const sources = [from];
  for (let i = 0; i < sources.length; i++) {
    for (const [index, d] of [...ctx.verdicts.derived]) {
      if (d.from !== sources[i] || d.original) continue;
      const at = ctx.steps.findIndex((s) => s.index === index);
      ctx.verdicts.derived.delete(index);
      if (at >= 0) ctx.steps.splice(at, 1);
      released.push(index);
      sources.push(index);
    }
  }
  for (const [index, d] of [...ctx.verdicts.derived]) {
    if (!d.original || !sources.includes(d.from)) continue;
    const at = ctx.steps.findIndex((s) => s.index === index);
    const other = blockerFor(index, ctx, from);
    if (other && at >= 0) {
      const step = { ...d.original };
      convertToBlocked(step, d.original, other, clean);
      ctx.steps[at] = step;
      ctx.verdicts.derived.set(index, { from: other.index, original: d.original });
    } else {
      ctx.verdicts.derived.delete(index);
      if (at >= 0) ctx.steps[at] = { ...d.original };
      restored.push(index);
    }
  }
  return { released: released.sort((a, b) => a - b), restored: restored.sort((a, b) => a - b) };
}

/**
 * Blocks the unreported steps that use the placeholder `step` was blocked on, and returns their indexes. Only a
 * placeholder the agent named in its reason counts (rule 3 asks it to), so another one in the same step is not
 * taken for the missing value.
 */
function blockSharedPlaceholders(step: StepResult, ctx: VerdictContext, clean: Clean): number[] {
  const said = placeholderKey(`${step.errorMessage ?? ''} ${step.observed ?? ''}`);
  const own = (ctx.placeholders.get(step.index) ?? []).filter((p) => isDescriptive(p.text) && said.includes(placeholderKey(p.text)));
  if (!own.length) return [];
  const keys = new Set(own.map((p) => placeholderKey(p.text)));
  const reported = new Set(ctx.steps.map((s) => s.index));
  const blocked: number[] = [];
  for (const [index, list] of ctx.placeholders) {
    if (index === 0 || reported.has(index)) continue;
    const shared = list.find((p) => keys.has(placeholderKey(p.text)));
    if (!shared) continue;
    ctx.steps.push({
      index, status: 'blocked', cause: 'missing_data', durationMs: 0, observed: 'Not run.',
      errorMessage: clean(`Uses the placeholder "${shared.text}", which step ${step.index} was blocked on: the test case leaves it unset.`, LIMITS.error),
    });
    ctx.verdicts.derived.set(index, { from: step.index });
    blocked.push(index);
  }
  return blocked.sort((a, b) => a - b);
}
