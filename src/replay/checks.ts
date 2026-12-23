/** Stands for a browser call whose code was not kept: the step is not complete without it. */
export const NOT_RECORDED = '// TODO: an action could not be recorded as a test statement – add it.';
const NOTHING_RECORDED = /^\/\/ (?:TODO: (?:no browser actions were recorded|an action could not be recorded)|Step was skipped during recording)/;
/** A statement that checks the page: an assertion from a browser_verify_* call, or a wait for text to appear. */
const CHECK = /\bexpect\(|\.waitFor\(\{\s*state:\s*'visible'/;

export const hasCode = (lines: string[]): boolean => lines.some((l) => l.trim() && !l.trim().startsWith('//'));

export const incompleteLines = (lines: string[]): boolean => lines.some((l) => NOTHING_RECORDED.test(l.trim()));

/**
 * The step-level gate: a step is only replayed when its recording has code, and, when the step has an expected
 * result, a recorded check of it. Otherwise "the actions ran" would be reported as a verified result.
 */
export function replayableStep(lines: string[] | undefined, expected: string | undefined): { ok: true } | { ok: false; reason: string } {
  if (!lines || !hasCode(lines) || incompleteLines(lines)) return { ok: false, reason: 'the recording has no actions for this step' };
  if (expected?.trim() && !lines.some((l) => !l.trim().startsWith('//') && CHECK.test(l))) return { ok: false, reason: 'the recording has no check of this step\'s expected result' };
  return { ok: true };
}
