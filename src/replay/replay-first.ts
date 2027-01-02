import { hasCode, incompleteLines, replayableStep } from './checks.js';
import { checkRecordedLines } from './statement.js';
export { replayableStep } from './checks.js';
import { caseFingerprint } from '../core/verdict.js';
import fs from 'node:fs';
import path from 'node:path';
import { FORMS_IN_PAGE, readForms, type PageForm } from '../d365fo/opened-pages.js';
import type { StepResult, TestCase } from '../testing/types.js';
import { iterationCount } from '../core/iterations.js';
import { allowedHosts, hostOf } from '../d365fo/environment.js';
import { dataFileFor, needsLookup, readSpecFingerprint, replayDataKeys, specFileName, type ReplayProjectConfig } from './spec.js';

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
const COMMENT = /^\/\/ (?:Action|Expected): /;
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

/** The block to run, or undefined when it holds a statement the app does not record. A block marked incomplete stays as it is. */
function runnable(lines: string[]): string[] | undefined {
  const checked = checkRecordedLines(lines);
  return !checked.ok ? undefined : incompleteLines(lines) ? lines : checked.lines;
}

/** The generated specs of a replay project that hold statements the app does not record, such as ones edited by hand. */
export function unknownStatements(testsDir: string): string[] {
  const dir = path.join(testsDir, 'tests');
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter((name) => /^TC-.*\.spec\.ts$/.test(name)).filter((name) => {
    const parsed = parseRecordedSpec(fs.readFileSync(path.join(dir, name), 'utf8'));
    return !parsed || [parsed.setup, ...parsed.steps.values()].some((lines) => !runnable(lines));
  });
}

/** Why a case cannot start from its recording, if it cannot. */
export function replayFirstSkipReason(tc: TestCase): string | undefined {
  // A value made by an earlier case of this run would replay as the literal the recording saw, which is a different record.
  // (Where a case uses one it does not name, its recording leaves that step to the agent.)
  if (tc.priorValues?.some((v) => v.named)) return 'it uses values recorded by earlier cases of this run';
  if (tc.priorValues?.some((v) => v.given)) return 'values were given for this run';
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
  if (readSpecFingerprint(source) !== caseFingerprint(tc, cfg.D365_COMPANY)) {
    return { skip: 'the case changed or this recording predates compatibility checks' };
  }
  const parsed = parseRecordedSpec(source);
  if (!parsed) return { skip: 'the recording is not in the generated format' };
  const setup = runnable(parsed.setup);
  const steps = new Map([...parsed.steps].map(([index, lines]) => [index, runnable(lines)] as const));
  if (!setup || [...steps.values()].some((lines) => !lines)) return { skip: 'the recording has a statement the app does not record' };
  if (incompleteLines(setup)) return { skip: 'the recording does not hold everything that opened the application' };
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
  return { plan: { specFile, setup, steps: steps as Map<number, string[]>, data } };
}

/** The generated helper waitForD365, inlined: the run-code sandbox has only `page`. */
const WAIT_FOR_D365 = `const __wait = async (page, timeout = 120000) => {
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
 * Stops a step on a page outside the allowed hosts, asked from the browser before the step, after each navigation and
 * around each wait. Written without the URL global, which the sandbox may not expose.
 */
const ON_SITE = `const __onSite = (address = page.url()) => {
  const href = String(address).replace(/^blob:/i, '');
  if (/^(?:about|chrome-error):/i.test(href)) return;
  const authority = /^https?:\\/\\/([^\\/\\\\?#]*)/i.exec(href);
  const host = authority ? authority[1].slice(authority[1].lastIndexOf('@') + 1).replace(/:\\d*$/, '').replace(/\\.$/, '').toLowerCase() : '';
  if (!host || !hosts.some((h) => h.startsWith('*.') ? host === h.slice(2) || host.endsWith(h.slice(1)) : host === h)) {
    throw new Error("The browser is on '" + host + "', which this run may not use.");
  }
  if (company && host === fno) {
    const address = href.split('#')[0];
    const query = address.indexOf('?');
    if (query >= 0) for (const pair of address.slice(query + 1).split('&')) {
      const eq = pair.indexOf('=');
      const key = decodeURIComponent(eq === -1 ? pair : pair.slice(0, eq));
      if (key.toLowerCase() !== 'cmp') continue;
      const value = eq === -1 ? '' : decodeURIComponent(pair.slice(eq + 1).split('+').join(' '));
      if (value.toLowerCase() !== company.toLowerCase()) throw new Error('Replay stopped outside approved legal entity ' + company);
    }
  }
};
const pages = [];
/** Notes the page for the list of opened menu items and forms. A page this run may not use is not looked at. */
const seePage = async (navigated) => {
  try { __onSite(); } catch { return; }
  pages.push({ url: page.url(), title: await page.title().catch(() => ''), forms: await page.evaluate(${FORMS_IN_PAGE}).catch(() => null), ...(navigated ? { navigated } : {}) });
};
const waitForD365 = async (p, timeout) => { __onSite(); await __wait(p, timeout); __onSite(); await seePage(); };`;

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
 * address. It returns the captured variables, which later steps read, and the page after each action (every recorded
 * action is followed by waitForD365), also when the step fails. See `readStepResult`.
 */
export function replayStepCode(lines: string[], data: Record<string, string>, vars: Record<string, string>, baseUrl: string, hosts = allowedHosts({ D365_BASE_URL: baseUrl }), company?: string): string {
  const base = baseUrl.split(/[?#]/)[0].replace(/\/?$/, '/');
  const body = lines.join('\n__onSite();\n').replace(/\bpage\.goto\(/g, '__goto(');
  return `async (page) => {
const data = ${JSON.stringify(data)};
const vars = ${JSON.stringify(vars)};
const hosts = ${JSON.stringify(hosts)};
const company = ${JSON.stringify(company ?? '')};
const fno = ${JSON.stringify(hostOf(baseUrl) ?? '')};
const __goto = async (url, options) => { const target = /^[a-z][a-z0-9+.-]*:/i.test(String(url)) ? String(url) : ${JSON.stringify(base)} + String(url).replace(/^\\.?\\//, ''); if (company) __onSite(target); await page.goto(target, options); __onSite(); await seePage(true); };
const setTimeout = (fn, ms) => { page.waitForTimeout(ms || 0).then(fn); };
${WAIT_FOR_D365}
${ON_SITE}
${EXPECT}
try {
__onSite();
${body}
__onSite();
await seePage();
return { vars, pages };
} catch (e) {
await seePage();
return { vars, pages, error: String(e && e.message || e) };
}
}`;
}

/** What `replayStepCode` returned: captured variables, the pages it went through, and the error that stopped it. */
export function readStepResult(value: unknown): { vars: Record<string, string>; pages: Array<{ url: string; title?: string; forms?: PageForm[]; navigated: boolean }>; error?: string } {
  const r = (value && typeof value === 'object' ? value : {}) as { vars?: unknown; pages?: unknown; error?: unknown };
  const vars = r.vars && typeof r.vars === 'object' ? Object.fromEntries(Object.entries(r.vars).filter((e): e is [string, string] => typeof e[1] === 'string')) : {};
  const pages = (Array.isArray(r.pages) ? r.pages : []).filter((p) => p && typeof p.url === 'string')
    .map((p) => ({ url: p.url as string, ...(typeof p.title === 'string' && p.title ? { title: p.title as string } : {}), forms: readForms(p.forms), navigated: p.navigated === true }));
  return { vars, pages, ...(typeof r.error === 'string' ? { error: r.error } : {}) };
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
export async function replayRecordedSteps(tc: TestCase, plan: ReplayPlan, baseUrl: string, runCode: RunCode, signal?: AbortSignal, hosts?: string[], company = tc.legalEntity): Promise<ReplayOutcome> {
  const replayed: StepResult[] = [];
  let vars: Record<string, string> = {};
  let changed = false;
  const run = async (lines: string[]): Promise<string | undefined> => {
    signal?.throwIfAborted();
    changed = true;
    const res = await runCode(replayStepCode(lines, plan.data, vars, baseUrl, hosts, company));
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
