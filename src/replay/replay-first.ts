import fs from 'node:fs';
import path from 'node:path';
import type { StepResult, TestCase } from '../testing/types.js';
import { iterationCount } from '../core/iterations.js';
import { dataFileFor, needsLookup, replayDataKeys, specFileName, type ReplayProjectConfig } from './spec.js';

/**
 * Replay first, agent on a miss: a case with a passing recorded spec is run from that spec inside the agent's own
 * browser, one step per trusted run-code call and with no model. The first step that throws, has no recorded code,
 * or has an expected result but no recorded check is handed to the agent with the page as the replay left it.
 */

/** The recorded spec of one case, read back from the file the app generated. */
export interface ReplayPlan {
  specFile: string;
  setup: string[];
  /** Recorded statements per step index (lines as saved, indentation removed). Empty: nothing was recorded. */
  steps: Map<number, string[]>;
  /** The saved data row the recording reads as `data.*`. */
  data: Record<string, string>;
}

export type ReplayPlanResult = { plan: ReplayPlan } | { skip: string };

const STEP_OPEN = /^ {4}await test\.step\((.+), async \(\) => \{$/;
const STEP_CLOSE = '    });';
const NOTHING_RECORDED = /^\/\/ (?:TODO: no browser actions were recorded|Step was skipped during recording)/;
const COMMENT = /^\/\/ (?:Action|Expected): /;
/** A statement that checks the page: an assertion from a browser_verify_* call, or a wait for text to appear. */
const CHECK = /\bexpect\(|\.waitFor\(\{\s*state:\s*'visible'/;

/** Splits a generated spec into its setup block and step blocks. Returns undefined for a file the app did not write. */
export function parseRecordedSpec(source: string): { setup: string[]; steps: Map<number, string[]> } | undefined {
  const lines = source.split(/\r?\n/);
  const steps = new Map<number, string[]>();
  let setup: string[] = [];
  let current: string[] | undefined;
  for (const line of lines) {
    if (!current) {
      const open = STEP_OPEN.exec(line);
      if (!open) continue;
      let title: string;
      try { title = JSON.parse(open[1].replace(/^'(.*)'$/, '"$1"')); } catch { return undefined; }
      current = [];
      if (title === 'Open application') setup = current;
      else {
        const index = /^Step (\d+):/.exec(title)?.[1];
        if (!index) return undefined;
        steps.set(Number(index), current);
      }
      continue;
    }
    if (line === STEP_CLOSE) { current = undefined; continue; }
    current.push(line.startsWith('      ') ? line.slice(6) : line);
  }
  if (current) return undefined; // an unclosed block: not a file this app wrote
  for (const [index, code] of steps) steps.set(index, code.filter((l) => !COMMENT.test(l.trim())));
  return { setup, steps };
}

/** Why a case cannot start from its recording, if it cannot. */
export function replayFirstSkipReason(tc: TestCase): string | undefined {
  // A value made by an earlier case of this run would replay as the literal the recording saw, which is a different record.
  if (tc.priorValues?.length) return 'it uses values recorded by earlier cases of this run';
  // Older recordings could contain values copied from a different row. Let preflight handle gaps.
  if (tc.parameters?.unresolved.length) return 'the selected row still has unresolved parameters';
  const text = [tc.preconditions ?? '', ...(tc.sourceSteps ?? tc.steps).map((s) => `${s.action}\n${s.expected ?? ''}`)].join('\n');
  if (/\bTC-[A-Z0-9]*\d[A-Z0-9-]*\b/i.test(text)) return 'its steps name another test case, whose values change every run';
  return undefined;
}

/** Loads the passing recorded spec of a case, or says why there is none to start from. */
export function loadReplayPlan(cfg: ReplayProjectConfig & { testsDir: string }, tc: TestCase, row: Record<string, string> = {}): ReplayPlanResult {
  const skip = replayFirstSkipReason(tc);
  if (skip) return { skip };
  const specFile = path.join(cfg.testsDir, 'tests', specFileName(tc));
  if (!fs.existsSync(specFile)) return { skip: 'no recording yet' };
  const source = fs.readFileSync(specFile, 'utf8');
  if (source.includes('test.fixme(`TC ')) return { skip: 'the recording did not pass (fixme)' };
  const parsed = parseRecordedSpec(source);
  if (!parsed) return { skip: 'the recording is not in the generated format' };
  const index = (tc.parameters?.row ?? 1) - 1;
  let saved: Record<string, string>;
  try {
    const rows = JSON.parse(fs.readFileSync(dataFileFor(cfg, tc), 'utf8')) as Array<Record<string, string>>;
    if (!Array.isArray(rows) || rows.length !== iterationCount(tc) || !rows[index] ||
        typeof rows[index] !== 'object' || Array.isArray(rows[index])) {
      return { skip: 'the recording does not match the current parameter rows' };
    }
    saved = rows[index];
  } catch {
    return { skip: 'the recorded data file is missing or unreadable' };
  }
  const data = { ...saved, ...row };
  if (replayDataKeys(source).some((key) => needsLookup(data[key]))) {
    return { skip: 'the selected row is missing a recorded parameter' };
  }
  return { plan: { specFile, ...parsed, data } };
}

const hasCode = (lines: string[]): boolean => lines.some((l) => l.trim() && !l.trim().startsWith('//'));

/**
 * The step-level gate: a step is only replayed when its recording has code, and, when the step has an expected
 * result, a recorded check of it. Otherwise "the actions ran" would be reported as a verified result.
 */
export function replayableStep(lines: string[] | undefined, expected: string | undefined): { ok: true } | { ok: false; reason: string } {
  if (!lines || !hasCode(lines) || lines.some((l) => NOTHING_RECORDED.test(l.trim()))) return { ok: false, reason: 'the recording has no actions for this step' };
  if (expected?.trim() && !lines.some((l) => CHECK.test(l))) return { ok: false, reason: 'the recording has no check of this step\'s expected result' };
  return { ok: true };
}

/** The generated helper waitForD365, inlined: the run-code sandbox has only `page`. */
const WAIT_FOR_D365 = `const waitForD365 = async (page, timeout = 120000) => {
  const busy = ['#ShellBlockingDiv', '#ShellProcessingDiv', '.processingDialog', '.busyIndicator', '.progress-indicator'];
  const deadline = Date.now() + timeout;
  await page.waitForLoadState('domcontentloaded').catch(() => undefined);
  await page.waitForTimeout(200);
  let idle = 0;
  while (Date.now() < deadline) {
    const isBusy = await page.evaluate((selectors) => selectors.some((s) => Array.from(document.querySelectorAll(s)).some((el) => {
      const r = el.getBoundingClientRect(); const st = getComputedStyle(el);
      return r.width > 0 && r.height > 0 && st.visibility !== 'hidden' && st.display !== 'none';
    })), busy).catch(() => false);
    if (!isBusy && ++idle >= 2) return;
    if (isBusy) idle = 0;
    await page.waitForTimeout(250);
  }
};`;

/**
 * The subset of Playwright's expect() that recorded checks use. Any other matcher throws, so the step goes to the
 * agent instead of passing unchecked.
 */
const EXPECT = `const expect = (target) => {
  const text = (s) => String(s ?? '').replace(/\\s+/g, ' ').trim();
  const same = (actual, wanted, partial) => wanted instanceof RegExp ? wanted.test(actual) : partial ? text(actual).includes(text(wanted)) : text(actual) === text(wanted);
  const matchers = (negate) => {
    const poll = async (name, check, options) => {
      // Counted in waits, not wall time: about the spec's 30 s expect timeout in a live browser.
      for (let left = Math.ceil((options && options.timeout || 30000) / 250); ; left--) {
        let result;
        try { result = await check(); } catch (e) { result = { ok: false, detail: String(e && e.message || e) }; }
        if (result.ok !== negate) return;
        if (left <= 0) throw new Error('Replay check failed: expect(' + target + ')' + (negate ? '.not' : '') + '.' + name + (result.detail ? ' (' + result.detail + ')' : ''));
        await page.waitForTimeout(250);
      }
    };
    const known = {
      toBeVisible: (o) => poll('toBeVisible', async () => ({ ok: await target.isVisible() }), o),
      toBeHidden: (o) => poll('toBeHidden', async () => ({ ok: !(await target.isVisible()) }), o),
      toBeChecked: (o) => poll('toBeChecked', async () => ({ ok: await target.isChecked({ timeout: 1000 }) }), o),
      toBeEnabled: (o) => poll('toBeEnabled', async () => ({ ok: await target.isEnabled({ timeout: 1000 }) }), o),
      toBeDisabled: (o) => poll('toBeDisabled', async () => ({ ok: await target.isDisabled({ timeout: 1000 }) }), o),
      toHaveValue: (v, o) => poll('toHaveValue', async () => { const a = await target.inputValue({ timeout: 1000 }); return { ok: same(a, v), detail: 'value ' + JSON.stringify(a) }; }, o),
      toHaveText: (v, o) => poll('toHaveText', async () => { const a = await target.innerText({ timeout: 1000 }); return { ok: same(a, v), detail: 'text ' + JSON.stringify(text(a)).slice(0, 200) }; }, o),
      toContainText: (v, o) => poll('toContainText', async () => { const a = await target.innerText({ timeout: 1000 }); return { ok: same(a, v, true), detail: 'text ' + JSON.stringify(text(a)).slice(0, 200) }; }, o),
      toHaveCount: (n, o) => poll('toHaveCount', async () => { const a = await target.count(); return { ok: a === n, detail: 'count ' + a }; }, o),
    };
    return new Proxy(known, { get: (t, k) => {
      if (k === 'not') return matchers(!negate);
      if (k === 'then' || typeof k === 'symbol') return undefined;
      if (k in t) return t[k];
      return () => { throw new Error('Replay cannot check expect(...).' + String(k) + '; the agent takes this step.'); };
    } });
  };
  return matchers(false);
};`;

/**
 * The function sent to Playwright MCP's trusted run-code tool for one block of recorded statements. The sandbox only
 * has `page`, so the spec's helpers are defined here. Recorded relative URLs are resolved against the configured F&O
 * address. It returns the captured variables, which later steps read.
 */
export function replayStepCode(lines: string[], data: Record<string, string>, vars: Record<string, string>, baseUrl: string): string {
  const base = baseUrl.replace(/\/?$/, '/');
  const body = lines.join('\n').replace(/\bpage\.goto\(/g, '__goto(');
  return `async (page) => {
const data = ${JSON.stringify(data)};
const vars = ${JSON.stringify(vars)};
const __goto = (url, options) => page.goto(/^[a-z][a-z0-9+.-]*:/i.test(String(url)) ? String(url) : ${JSON.stringify(base)} + String(url).replace(/^\\.?\\//, ''), options);
const setTimeout = (fn, ms) => { page.waitForTimeout(ms || 0).then(fn); };
${WAIT_FOR_D365}
${EXPECT}
${body}
return vars;
}`;
}

/** What the trusted run-code call returned: the vars on success, the error text otherwise. */
export type RunCode = (code: string) => Promise<{ ok: true; vars: Record<string, string> } | { ok: false; error: string }>;

export interface ReplayOutcome {
  /** Steps the replay ran with their checks, as passed and verified. */
  replayed: StepResult[];
  /** The first step the agent must take, and why. Absent: every step replayed. */
  handoff?: { index: number; reason: string };
  /** Values captured on the way (document numbers and the like). */
  vars: Record<string, string>;
  /** The replay changed the page (any block ran). */
  changed: boolean;
}

/** Runs the recorded setup and steps in order until a step cannot be replayed. Never calls a model. */
export async function replayRecordedSteps(tc: TestCase, plan: ReplayPlan, baseUrl: string, runCode: RunCode, signal?: AbortSignal): Promise<ReplayOutcome> {
  const replayed: StepResult[] = [];
  let vars: Record<string, string> = {};
  let changed = false;
  const run = async (lines: string[]): Promise<string | undefined> => {
    signal?.throwIfAborted();
    changed = true;
    const res = await runCode(replayStepCode(lines, plan.data, vars, baseUrl));
    if (!res.ok) return res.error;
    vars = { ...vars, ...res.vars };
    return undefined;
  };
  const first = tc.steps[0]?.index ?? 1;
  if (hasCode(plan.setup)) {
    const error = await run(plan.setup);
    if (error) return { replayed, handoff: { index: first, reason: `Opening the application from the recording failed: ${error}` }, vars, changed };
  }
  for (const step of tc.steps) {
    const lines = plan.steps.get(step.index);
    const gate = replayableStep(lines, step.expected);
    if (!gate.ok) return { replayed, handoff: { index: step.index, reason: gate.reason }, vars, changed };
    const started = Date.now();
    const error = await run(lines!);
    if (error) return { replayed, handoff: { index: step.index, reason: `The recorded actions failed: ${error}` }, vars, changed };
    replayed.push({
      index: step.index, status: 'passed', durationMs: Date.now() - started,
      ...(step.expected?.trim() ? { verified: true } : {}),
      observed: `Replayed from the recording with no model: ${lines!.filter((l) => l.trim() && !l.trim().startsWith('//')).length} statement(s)${step.expected?.trim() ? ', recorded checks passed' : ''}.`,
      ...((tc.sourceSteps ?? tc.steps).find((s) => s.index === step.index)?.actionPath ? { actionPath: (tc.sourceSteps ?? tc.steps).find((s) => s.index === step.index)!.actionPath } : {}),
    });
  }
  return { replayed, vars, changed };
}
