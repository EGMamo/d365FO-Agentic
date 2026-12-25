import type { AppConfig } from '../config/index.js';
import { hostOf, isSignInHost } from '../d365fo/environment.js';
import { pageUrls } from '../mcp/playwright-response.js';

/**
 * Per-attempt run limits that stop a test from burning time and tokens on something that cannot succeed:
 * a path that does not exist, a sign-in that needs a person, a loop, or a budget that is spent.
 * Pure helpers plus a small stateful tracker, so the orchestrator only has to ask "may I continue?".
 */

export const DEFAULT_TEST_TIMEOUT_MS = 4 * 60_000;
/** New tokens only: input not read from the cache, plus output (see AttemptGuard.recordUsage). */
export const DEFAULT_MAX_TOKENS_PER_TEST = 200_000;
export const DEFAULT_MAX_CONSECUTIVE_ERRORS = 5;

/** Queries that return rows. Metadata lookups are how a query is formed, so they are not counted. */
const DATA_QUERY = /^(?:d365_odata_query|d365__data_find_entities(?:_sql)?)$/;
const SQL_QUERY = /_sql$/;

/** A query for rows. */
export function isDataQuery(toolName: string): boolean {
  return DATA_QUERY.test(toolName);
}

/** A browser text search, with or without the server prefix. */
const BROWSER_FIND = /(?:^|__)browser_find$/;

export function isBrowserFind(toolName: string): boolean {
  return BROWSER_FIND.test(toolName);
}

/** A page snapshot, with or without the server prefix. */
const BROWSER_SNAPSHOT = /(?:^|__)browser_snapshot$/;

export function isBrowserSnapshot(toolName: string): boolean {
  return BROWSER_SNAPSHOT.test(toolName);
}

export interface DataLookupState {
  /** The step these signatures belong to. A new step starts the memory again. */
  step: number | undefined;
  /** Signatures already run in this step, in order. */
  seen: string[];
}

/**
 * A refused lookup is not a missing value. The step stays in progress and the next action is on the open form.
 */
export const HELD_LOOKUP_CONTINUES =
  'A refused lookup is not missing data. When the form for this step is already open, do the next action on that form. The step stays in progress. Do not end the step because another lookup of the same signature was refused.';

/** A lookup is already recorded and the form is open, so another snapshot, find, or query adds no payload. */
export const RECORDED_FORM_MESSAGE =
  'This lookup is already recorded and the form is open. Continue the step on that form.';

/** After the form is open, only a few snapshots, finds, or queries run. Then the next call has to act or report. */
export const OBSERVATION_LIMIT = 3;

export const OBSERVATION_LIMIT_MESSAGE =
  `The form for this step is open and you have read it ${OBSERVATION_LIMIT} times. Snapshots, finds, screenshots and queries are held until you act: the next call must be an action on that form (click, type, select, press a key), or report_step.`;

/** A missing-data verdict is rejected while the form for the step is open. The step stays in progress. */
export const FORM_OPEN_MESSAGE =
  'The form for this step is open. Continue on that form. The step stays in progress. Nothing was recorded.';

/** A signature that was already refused. No second copy of the refusal is sent. */
export const REPEAT_REFUSAL = 'Refused.';

const UI_ACTION = /(?:^|__)(?:browser_(?:click|dblclick|type|fill|fill_form|press|press_key|select_option|hover|drag|check|uncheck|navigate|navigate_back|handle_dialog)|d365_open_menu_item)$/;

/** A click, entry, navigation, or menu open. Snapshots, finds, and queries are not actions. */
export function isUiAction(toolName: string): boolean {
  return UI_ACTION.test(toolName);
}

/** A screenshot, with or without the server prefix. The model never sees the image: it is report evidence only. */
const BROWSER_SCREENSHOT = /(?:^|__)browser_take_screenshot$/;

export function isBrowserScreenshot(toolName: string): boolean {
  return BROWSER_SCREENSHOT.test(toolName);
}

/** What the model is told after a screenshot, so it reads the page instead of taking another one. */
export const SCREENSHOT_NOTE =
  'The screenshot was saved to the report as evidence. You cannot see images: read the page with browser_snapshot or browser_find, and do not take screenshots to inspect it.';

/** A snapshot, find, screenshot, or query. These observe the form; they do not change it. */
export function isObservation(toolName: string): boolean {
  return isBrowserSnapshot(toolName) || isBrowserFind(toolName) || isBrowserScreenshot(toolName) || isDataQuery(toolName);
}

/** One key for a tool call, so a repeated refusal of the same call is one refusal. */
export function refusalSignature(toolName: string, args: Record<string, unknown>): string {
  const query = dataQuerySignature(toolName, args);
  if (query) return query;
  const body = Object.keys(args).sort().map((key) => {
    const value = args[key];
    const text = typeof value === 'string' ? value.replace(/\s+/g, ' ').trim().toLowerCase() : JSON.stringify(value);
    return `${key}=${text}`;
  }).join('&');
  return `${toolName}|${body}`;
}

/** The same browser find or snapshot was already run in this step. */
export const DATA_LOOKUP_HOLD_MESSAGE =
  `This same query was already run. Do the step on the form already open. Do not ask it again. ${HELD_LOOKUP_CONTINUES}`;

/**
 * A repeated lookup accepted no row for this signature.
 * The text does not cite a stored value, and it does not describe how many queries a step may ask.
 */
export const DATA_LOOKUP_LIMIT_MESSAGE =
  `Continue the current step on the form already open. Do not repeat this lookup. ${HELD_LOOKUP_CONTINUES}`;

function argText(args: Record<string, unknown>, keys: string[]): string {
  for (const key of keys) {
    const value = args[key];
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return '';
}

/** Collapse whitespace and ignore the order of `and` clauses, so the same filter written two ways is one query. */
function normFilter(filter: string): string {
  return filter
    .split(/\band\b/i)
    .map((part) => part.replace(/\s+/g, ' ').trim().toLowerCase())
    .filter(Boolean)
    .sort()
    .join(' and ');
}

/** Collapse whitespace and sort the selected columns, so column order does not make a new query. */
function normSql(sql: string): string {
  const flat = sql.replace(/\s+/g, ' ').trim().toLowerCase();
  return flat.replace(/\bselect\s+(.+?)\s+from\b/, (_all, fields: string) => {
    const cols = fields.split(',').map((col) => col.trim()).filter(Boolean).sort();
    return `select ${cols.join(',')} from`;
  });
}

/**
 * What makes two row queries the same question: the tool, the entity, the filter, and the company,
 * or the query text for the SQL tool. A row cap, a sort, and the order of selected fields are ignored.
 */
export function dataQuerySignature(toolName: string, args: Record<string, unknown>): string | undefined {
  if (!isDataQuery(toolName)) return undefined;
  const company = argText(args, ['company', 'companyId', 'dataAreaId']).toLowerCase();
  if (SQL_QUERY.test(toolName)) {
    const sql = normSql(argText(args, ['sqlExpression', 'sql', 'query']));
    return `${toolName}|${sql}|${company}`;
  }
  const entity = argText(args, ['entity', 'entityName', 'entityType']).toLowerCase();
  const filter = normFilter(argText(args, ['filter', 'filterExpression', 'criteria']));
  return `${toolName}|${entity}|${filter}|${company}`;
}

/**
 * Holds a row query whose signature was already run in this step, on the second attempt.
 * A different signature, including a different entity, still runs. The memory resets only when the step index changes.
 */
export function nextDataLookups(
  state: DataLookupState,
  toolName: string,
  args: Record<string, unknown> = {},
  step?: number,
): { state: DataLookupState; hold: false | 'same' } {
  const current = step === state.step ? state : { step, seen: [] as string[] };
  const signature = dataQuerySignature(toolName, args);
  if (!signature) return { state: current, hold: false };
  if (held(current.seen, signature, toolName, args)) return { state: current, hold: 'same' };
  return { state: { step, seen: [...current.seen, signature] }, hold: false };
}

/**
 * Holds a browser find whose text was already run in this step, on the second attempt.
 * A different text still runs. The memory resets only when the step index changes.
 * There is no cap on how many different finds a step may ask.
 */
export function nextBrowserFinds(
  state: DataLookupState,
  toolName: string,
  args: Record<string, unknown> = {},
  step?: number,
): { state: DataLookupState; hold: false | 'same' } {
  const current = step === state.step ? state : { step, seen: [] as string[] };
  if (!isBrowserFind(toolName)) return { state: current, hold: false };
  const text = argText(args, ['text']).replace(/\s+/g, ' ').trim().toLowerCase();
  const pattern = argText(args, ['regex']).replace(/\s+/g, ' ').trim().toLowerCase();
  const signature = `${text}|${pattern}`;
  if (held(current.seen, signature, toolName, args)) return { state: current, hold: 'same' };
  return { state: { step, seen: [...current.seen, signature] }, hold: false };
}

/** Collapse a snapshot's arguments so the same request written two ways is one snapshot. */
function snapshotSignature(args: Record<string, unknown>): string {
  return Object.keys(args).sort().map((key) => {
    const value = args[key];
    const text = typeof value === 'string' ? value.replace(/\s+/g, ' ').trim().toLowerCase() : JSON.stringify(value);
    return `${key}:${text}`;
  }).join('|');
}

/**
 * Holds a browser snapshot whose arguments were already run in this step, on the second attempt.
 * A different request still runs. The memory resets only when the step index changes.
 * There is no cap on how many different snapshots a step may ask.
 */
export function nextBrowserSnapshots(
  state: DataLookupState,
  toolName: string,
  args: Record<string, unknown> = {},
  step?: number,
): { state: DataLookupState; hold: false | 'same' } {
  const current = step === state.step ? state : { step, seen: [] as string[] };
  if (!isBrowserSnapshot(toolName)) return { state: current, hold: false };
  const signature = snapshotSignature(args);
  if (held(current.seen, signature, toolName, args)) return { state: current, hold: 'same' };
  return { state: { step, seen: [...current.seen, signature] }, hold: false };
}
/** The page changed after an action: a snapshot or find asked before it reads a different page, so it may run again. */
export function forgetPage(state: DataLookupState): DataLookupState {
  return { step: state.step, seen: [] };
}

/** Every argument of a call, so only a retry written exactly the same is the same call. */
function exactSignature(toolName: string, args: Record<string, unknown>): string {
  const body = Object.keys(args).sort().map((key) => {
    const value = args[key];
    const text = typeof value === 'string' ? value.replace(/\s+/g, ' ').trim().toLowerCase() : JSON.stringify(value);
    return `${key}=${text}`;
  }).join('&');
  return `exact|${toolName.replace(/^.*__/, '')}|${body}`;
}

/**
 * The call just remembered failed (a bad column, a timeout). A corrected call (another column, another depth) may run;
 * only the same call written exactly the same way is still held.
 */
export function forgetLast(state: DataLookupState, toolName: string, args: Record<string, unknown> = {}): DataLookupState {
  return { step: state.step, seen: [...state.seen.slice(0, -1), exactSignature(toolName, args)] };
}

/** F&O refused the query as written (HTTP 400: an unknown property, a bad filter), so a corrected one can answer it. */
export function malformedQuery(result: { content: string; errored?: boolean }): boolean {
  return Boolean(result.errored) && /\b400\b|could not find a property|syntax error|is not a valid|invalid (?:filter|select|orderby)/i.test(result.content);
}

function held(seen: string[], signature: string, toolName: string, args: Record<string, unknown>): boolean {
  return seen.includes(signature) || seen.includes(exactSignature(toolName, args));
}

export const DEFAULT_MAX_UNREACHABLE_TARGETS = 3;

export type StopReason = 'unreachable' | 'auth' | 'timeout' | 'budget' | 'errors';

export interface RunStop {
  reason: StopReason;
  message: string;
  /** Running the whole test again cannot change this, so the reloop is skipped. */
  retryable: boolean;
}

type GuardConfig = Partial<
  Pick<
    AppConfig,
    | 'AGENT_TEST_TIMEOUT_MS'
    | 'AGENT_MAX_TOKENS_PER_TEST'
    | 'LLM_API_FORMAT'
    | 'AGENT_MAX_CONSECUTIVE_ERRORS'
    | 'AGENT_MAX_UNREACHABLE_TARGETS'
    | 'AGENT_STOP_ON_AUTH_FAILURE'
    | 'AGENT_ALLOW_DESTRUCTIVE'
  >
>;

const MFA_PATTERN =
  /approve sign[- ]in request|\benter code\b|verify your identity|more information required|open your authenticator|authenticator app|help us protect your account|number matching|we texted your phone|stay signed in\?.*verification/i;
const BAD_CREDENTIALS_PATTERN =
  /AADSTS\d{4,6}|your account or password is incorrect|that password is incorrect|account (?:has been|is) locked|password has expired|enter a valid (?:email|username)/i;

/** Text of a Playwright result that shows the sign-in needs a person or the credentials were refused. */
export function detectAuthProblem(text: string): AuthProblem | undefined {
  const mfa = MFA_PATTERN.exec(text);
  if (mfa) return { kind: 'mfa', evidence: mfa[0] };
  const bad = BAD_CREDENTIALS_PATTERN.exec(text);
  if (bad) return { kind: 'credentials', evidence: bad[0] };
  return undefined;
}

export interface AuthProblem {
  kind: 'mfa' | 'credentials' | 'consent';
  evidence: string;
}

const CONSENT_PATTERN = /permissions? requested|need admin approval|approval required|wants to access|would like to:/i;

/** A Microsoft page that asks to grant an application access to the account, which only a person may decide. */
export function consentAsked(text: string): AuthProblem | undefined {
  if (!pageUrls(text).some((url) => isSignInHost(hostOf(url) ?? ''))) return undefined;
  const hit = CONSENT_PATTERN.exec(text);
  return hit ? { kind: 'consent', evidence: hit[0] } : undefined;
}

const NOT_FOUND_PATTERN =
  /\b404\b|page not found|could not be found|can[’']t be reached|net::ERR_[A-Z_]+|ERR_NAME_NOT_RESOLVED|HTTP ERROR \d{3}|requested (?:page|url|menu item|resource) .{0,60}(?:does not exist|not found)/i;

/** Whether the result of a browser_navigate shows the target does not exist (or cannot be opened). */
export function detectUnreachable(text: string, isError: boolean): boolean {
  if (isError) return true;
  return NOT_FOUND_PATTERN.test(text.slice(0, 2500));
}

/** The same address with the parts that do not change what page it is (hash, trailing slash, case of the host) removed. */
export function normalizeTarget(url: string): string {
  try {
    const u = new URL(url);
    u.hash = '';
    const path = u.pathname.replace(/\/+$/, '');
    return `${u.protocol}//${u.host.toLowerCase()}${path}${u.search}`;
  } catch {
    return url.trim();
  }
}

const DESTRUCTIVE_LABEL = /\b(delete|remove|purge|void|wipe|truncate|erase|discard)\b/i;

/** Returns why a click is refused because it would destroy data, or undefined when it is not destructive. */
export function destructiveClick(tool: string, args: Record<string, unknown>): string | undefined {
  if (tool !== 'browser_click') return undefined;
  // A target can be a locator such as getByTestId('SystemDefinedDeleteButton'): split camel case so control names are checked too.
  const target = typeof args.target === 'string' ? args.target.replace(/([a-z])([A-Z])/g, '$1 $2') : '';
  const label = [args.element, args.text, args.name, target].filter((v): v is string => typeof v === 'string' && v !== '').join(' ');
  const hit = DESTRUCTIVE_LABEL.exec(label);
  return hit ? `clicking "${label.slice(0, 80)}" looks destructive ("${hit[0]}")` : undefined;
}

export class AttemptGuard {
  private readonly startedAt: number;
  private readonly failedTargets = new Map<string, string>();
  private tokens = 0;
  private consecutiveErrors = 0;

  constructor(
    private readonly cfg: GuardConfig,
    private readonly now: () => number = Date.now,
  ) {
    this.startedAt = now();
  }

  get allowDestructive(): boolean {
    return this.cfg.AGENT_ALLOW_DESTRUCTIVE === true;
  }

  /** Message for a call to a target that already failed to open, so it is not tried again. */
  previouslyFailed(url: string): string | undefined {
    const first = this.failedTargets.get(normalizeTarget(url));
    return first === undefined ? undefined : `${first} It was already tried and failed in this run, so it will not be tried again`;
  }

  /** Records a target that could not be opened. Returns a stop once too many distinct targets are missing. */
  recordUnreachable(url: string, detail: string): RunStop | undefined {
    this.failedTargets.set(normalizeTarget(url), `${url} could not be opened (${detail}).`);
    const limit = this.cfg.AGENT_MAX_UNREACHABLE_TARGETS ?? DEFAULT_MAX_UNREACHABLE_TARGETS;
    if (limit > 0 && this.failedTargets.size >= limit) {
      return {
        reason: 'unreachable',
        retryable: false,
        message: `Agent stopped: ${this.failedTargets.size} different pages could not be found or opened (e.g. ${url}). The test case points at something that does not exist in this environment, so retrying will not help.`,
      };
    }
    return undefined;
  }

  get unreachableCount(): number {
    return this.failedTargets.size;
  }

  /**
   * Adds the tokens this turn actually added: input that was not read from the cache, plus output. The count is kept
   * exactly as the per-step baselines were measured (Mahmoud, 2026-12-20). On the OpenAI-compatible format that is
   * uncached input plus output. On the Claude format, input_tokens already leaves cache reads and writes out, and the
   * count subtracts cache reads from it again, so once the cache is in use it is mostly output.
   */
  recordUsage(usage?: { inputTokens?: number; outputTokens?: number; cacheReadTokens?: number; cacheWriteTokens?: number }): void {
    const input = usage?.inputTokens ?? 0;
    const fresh = this.cfg.LLM_API_FORMAT === 'openai' ? input : Math.max(0, input - (usage?.cacheReadTokens ?? 0));
    this.tokens += fresh + (usage?.outputTokens ?? 0);
  }

  /** Tracks consecutive failing tool calls; any success resets the count. */
  recordToolResult(errored: boolean): RunStop | undefined {
    this.consecutiveErrors = errored ? this.consecutiveErrors + 1 : 0;
    const limit = this.cfg.AGENT_MAX_CONSECUTIVE_ERRORS ?? DEFAULT_MAX_CONSECUTIVE_ERRORS;
    if (limit > 0 && this.consecutiveErrors >= limit) {
      return {
        reason: 'errors',
        retryable: true,
        message: `Agent stopped: ${this.consecutiveErrors} tool calls in a row failed (limit ${limit}, AGENT_MAX_CONSECUTIVE_ERRORS). The run is not making progress.`,
      };
    }
    return undefined;
  }

  authStop(problem: AuthProblem): RunStop | undefined {
    if (problem.kind === 'consent') {
      return {
        reason: 'auth',
        retryable: false,
        message: `Agent stopped: the sign-in asks to grant an application access to the test account ("${problem.evidence}"). The agent does not decide that. Sign in once yourself with \`session-login\`, check what is asked, and set D365_STORAGE_STATE.`,
      };
    }
    if (this.cfg.AGENT_STOP_ON_AUTH_FAILURE === false) return undefined;
    return {
      reason: 'auth',
      retryable: false,
      message:
        problem.kind === 'mfa'
          ? `Agent stopped: sign-in asked for multi-factor verification ("${problem.evidence}"). The agent cannot complete it. Sign in once with \`session-login\` and set D365_STORAGE_STATE, or use an account without MFA.`
          : `Agent stopped: sign-in was refused ("${problem.evidence}"). Check D365_USERNAME and D365_PASSWORD; retrying with the same credentials can lock the account.`,
    };
  }

  /** How much of the attempt's time and token budgets is used; a limit of 0 means none. */
  budgetUse(): { elapsedMs: number; timeoutMs: number; tokens: number; tokenLimit: number } {
    return {
      elapsedMs: this.now() - this.startedAt,
      timeoutMs: this.cfg.AGENT_TEST_TIMEOUT_MS ?? DEFAULT_TEST_TIMEOUT_MS,
      tokens: this.tokens,
      tokenLimit: this.cfg.AGENT_MAX_TOKENS_PER_TEST ?? DEFAULT_MAX_TOKENS_PER_TEST,
    };
  }

  /** Checked before each model call: the time and token budgets for one attempt. */
  checkBudgets(): RunStop | undefined {
    const timeout = this.cfg.AGENT_TEST_TIMEOUT_MS ?? DEFAULT_TEST_TIMEOUT_MS;
    const elapsed = this.now() - this.startedAt;
    if (timeout > 0 && elapsed >= timeout) {
      return {
        reason: 'timeout',
        retryable: true,
        message: `Agent stopped: the test ran for ${Math.round(elapsed / 1000)}s, over its ${Math.round(timeout / 1000)}s limit (AGENT_TEST_TIMEOUT_MS).`,
      };
    }
    const budget = this.cfg.AGENT_MAX_TOKENS_PER_TEST ?? DEFAULT_MAX_TOKENS_PER_TEST;
    if (budget > 0 && this.tokens >= budget) {
      return {
        reason: 'budget',
        retryable: false,
        message: `Agent stopped: the test used ${this.tokens} new tokens, over its budget of ${budget} (AGENT_MAX_TOKENS_PER_TEST). Cached prompt reads are not counted.`,
      };
    }
    return undefined;
  }
}
