import type { LlmToolCall } from '../llm/types.js';
import { openFormCaption } from '../mcp/playwright-response.js';
import type { StepResult } from '../testing/types.js';
import { recordedRowNote, repeatsAcceptedLookup, type RecordedRow } from './query-match.js';
import {
  DATA_LOOKUP_HOLD_MESSAGE,
  DATA_LOOKUP_LIMIT_MESSAGE,
  OBSERVATION_LIMIT,
  OBSERVATION_LIMIT_MESSAGE,
  RECORDED_FORM_MESSAGE,
  REPEAT_REFUSAL,
  forgetLast,
  forgetPage,
  isBrowserFind,
  isBrowserSnapshot,
  isDataQuery,
  isObservation,
  isUiAction,
  malformedQuery,
  nextBrowserFinds,
  nextBrowserSnapshots,
  nextDataLookups,
  refusalSignature,
  type DataLookupState,
} from './run-guard.js';

/** Told once, when the same call was made too often in a row. */
export const REPEATED_CALL_MESSAGE =
  'Not run: this same call was just made several times in a row, and once more ends the test. What you are waiting for is not coming this way. If the step in progress already did what it asks, report it now. Then act on what the page shows, or report the step that cannot go on as blocked, saying what it is waiting for.';

/** A call held back instead of run: the signature it is remembered by, and what the model is told. */
export interface Hold {
  signature: string;
  content: string;
}

/** What a call that ran returned, as far as the holds need it. */
export interface RanCall {
  content: string;
  errored?: boolean;
  recorded?: RecordedRow;
}

/**
 * Within one attempt, decides which tool calls run and which are held: identical calls repeated in a row, page reads
 * and data queries after a step already succeeded or its row was found, and reads past the limit for an open form.
 * A held call does not run and does not use a turn; the model is told why instead.
 */
export class CallHolds {
  /** Whether a form is already open, and how many snapshots, finds, or queries have run since then. */
  readonly progress = { step: undefined as number | undefined, formOpen: false, observations: 0 };
  /** Calls held since the last one that ran. */
  refusedInARow = 0;
  private lastCallKey?: string;
  private repeats = 0;
  /** The attempt was told once that repeating a call gets it nowhere. The next time ends it. */
  private warned = false;
  private dataLookups: DataLookupState = { step: undefined, seen: [] };
  private browserFinds: DataLookupState = { step: undefined, seen: [] };
  private browserSnapshots: DataLookupState = { step: undefined, seen: [] };
  private recordedRows: Array<RecordedRow & { step: number | undefined }> = [];
  /** A step was just reported succeeded. Snapshots and queries wait until the next step starts. */
  private stepSucceeded = false;
  /** A verdict was refused because nothing it quotes was read: the next read runs, whatever was read before. */
  private readNeeded = false;
  /** Signatures already refused. A second refusal of the same signature adds no payload. */
  private refused = new Set<string>();

  constructor(
    private readonly maxRepeats: number,
    private readonly metrics: { repeated: number; held: number },
  ) {}

  /**
   * Counts identical calls in a row. When one other than a read repeats past the limit, the first is held with a
   * warning, so that finished work can still be reported, and the next one gives why the attempt stops.
   */
  repeat(call: LlmToolCall): { stop: string } | { hold: Hold } | undefined {
    const callKey = `${call.name}:${JSON.stringify(call.arguments)}`;
    this.repeats = callKey === this.lastCallKey ? this.repeats + 1 : 1;
    if (this.repeats > 1) this.metrics.repeated++;
    this.lastCallKey = callKey;
    // A repeated data query, browser find, or browser snapshot is held and pointed at the open form. It does not end the case.
    if (this.maxRepeats > 0 && this.repeats > this.maxRepeats && !isDataQuery(call.name) && !isBrowserFind(call.name) && !isBrowserSnapshot(call.name)) {
      if (!this.warned) {
        this.warned = true;
        return { hold: { signature: `repeat:${callKey}`, content: REPEATED_CALL_MESSAGE } };
      }
      return { stop: `Agent stopped: ${call.name} was called ${this.repeats} times in a row with identical arguments (limit ${this.maxRepeats}, AGENT_MAX_REPEATED_CALLS). The run is not making progress.` };
    }
    return undefined;
  }

  /** The hold for a call about to run in `step` (the step the recording is on), or undefined when it may run. */
  hold(name: string, args: Record<string, unknown>, step: number | undefined, steps: StepResult[]): Hold | undefined {
    const progress = this.progress;
    if (progress.step !== step) {
      progress.step = step;
      progress.formOpen = false;
      progress.observations = 0;
    }
    if (name === 'begin_step') {
      const index = typeof args.index === 'string' && /^\d+$/.test(args.index) ? Number(args.index) : args.index;
      if (typeof index === 'number' && !steps.some((s) => s.index === index && s.status === 'passed')) this.stepSucceeded = false;
    }
    if (this.readNeeded && (isBrowserSnapshot(name) || isBrowserFind(name) || isDataQuery(name))) {
      this.readNeeded = false;
      return undefined;
    }
    if (this.stepSucceeded && (isBrowserSnapshot(name) || isDataQuery(name) || isBrowserFind(name))) {
      return { signature: `succeeded:${refusalSignature(name, args)}`, content: 'This step already succeeded. Start the next step. Do not snapshot or query the finished step.' };
    }
    const recorded = this.recordedRows.find((row) => row.step === step && repeatsAcceptedLookup(name, args, row.signature));
    if (recorded) return { signature: `recorded:${recorded.signature}`, content: recordedRowNote(recorded) };
    const stepRecorded = this.recordedRows.some((row) => row.step === step);
    if (stepRecorded && progress.formOpen && isObservation(name)) {
      return { signature: `recorded-form:${refusalSignature(name, args)}`, content: RECORDED_FORM_MESSAGE };
    }
    const lookup = nextDataLookups(this.dataLookups, name, args, step);
    this.dataLookups = lookup.state;
    const find = lookup.hold ? { state: this.browserFinds, hold: false as const } : nextBrowserFinds(this.browserFinds, name, args, step);
    this.browserFinds = find.state;
    const shot = lookup.hold || find.hold ? { state: this.browserSnapshots, hold: false as const } : nextBrowserSnapshots(this.browserSnapshots, name, args, step);
    this.browserSnapshots = shot.state;
    if (lookup.hold || find.hold || shot.hold) {
      return {
        signature: refusalSignature(name, args),
        content: lookup.hold ? DATA_LOOKUP_LIMIT_MESSAGE : DATA_LOOKUP_HOLD_MESSAGE,
      };
    }
    if (progress.formOpen && isObservation(name) && progress.observations >= OBSERVATION_LIMIT) {
      return { signature: `observation:${step ?? ''}`, content: OBSERVATION_LIMIT_MESSAGE };
    }
    return undefined;
  }

  /**
   * Lets the next page read or data query run, so that a refused verdict can be checked. The check can take more than
   * one page, so what follows is held only as a repeat, no longer because a step succeeded.
   */
  needRead(): void {
    this.readNeeded = true;
    this.stepSucceeded = false;
  }

  /** Counts a held call. Returns what the model is told: the reason the first time, a short note on a repeat. */
  refuse(signature: string, content: string): string {
    const first = !this.refused.has(signature);
    this.metrics.held++;
    this.refused.add(signature);
    this.refusedInARow += 1;
    // An observation hold covers every reading tool, so a different one tried next is told why, not just refused.
    return first || signature.startsWith('observation:') ? content : REPEAT_REFUSAL;
  }

  /** Updates the holds after a call ran. `passedBefore`: the steps that had passed before it. */
  ran(name: string, args: Record<string, unknown>, result: RanCall, step: number | undefined, passedBefore: Set<number>, steps: StepResult[]): void {
    const progress = this.progress;
    this.refusedInARow = 0;
    if (isUiAction(name)) {
      // The page changed: reading it again is not a repeat.
      progress.observations = 0;
      this.browserFinds = forgetPage(this.browserFinds);
      this.browserSnapshots = forgetPage(this.browserSnapshots);
    } else if (isDataQuery(name) && malformedQuery(result)) {
      // F&O rejected how the query was written (a column it does not have): the corrected query may run, and the
      // rejected one answered nothing, so it is not counted.
      this.dataLookups = forgetLast(this.dataLookups, name, args);
    } else if (result.errored && (isBrowserSnapshot(name) || isBrowserFind(name))) {
      // A target that did not resolve showed nothing: a corrected one may run, and this one is not counted.
      if (isBrowserSnapshot(name)) this.browserSnapshots = forgetLast(this.browserSnapshots, name, args);
      else this.browserFinds = forgetLast(this.browserFinds, name, args);
    } else if (progress.formOpen && isObservation(name)) progress.observations += 1;
    if (openFormCaption(result.content)) progress.formOpen = true;
    if (result.recorded) this.recordedRows.push({ step, ...result.recorded });
    if (steps.some((s) => s.status === 'passed' && !passedBefore.has(s.index))) this.stepSucceeded = true;
  }
}
