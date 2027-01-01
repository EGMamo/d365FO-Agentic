import { caseFingerprint, rollupOutcome, verifiedCaseVerdict } from '../core/verdict.js';
export { rollupOutcome, unverifiedSteps, verifiedCaseVerdict } from '../core/verdict.js';
import { mkdir, writeFile } from 'node:fs/promises';
import { discardTrace, finishTrace, snapshotFiles, traceOutputDir, tracingEnabled } from '../mcp/playwright-trace.js';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { AppConfig } from '../config/index.js';
import type { LlmProvider } from '../llm/index.js';
import { withoutProviderContent, type LlmCompleteResponse, type LlmMessage, type LlmTool, type LlmToolCall } from '../llm/types.js';
import type { McpTools, McpToolDescriptor } from '../mcp/manager.js';
import { allowedHosts, hostOf } from '../d365fo/environment.js';
import { signInReturnHosts } from '../d365fo/sign-in.js';
import { mergeMenuItems, PageMap, pageKey, type ControlAction } from '../knowledge/page-map.js';
import { blankPageTitle, formCaption, isFnoLoading, isMissingTarget, isSnapshotRef, navigationSearchRef, openDialog, pageInfo, pageUrls, ranLocators, refFor, refLabels, responseText, resultJson, slimSnapshot, slimToolResult, withoutSnapshot } from '../mcp/playwright-response.js';
import type { CaseUsage, RunState, StepResult, StepStatus, TestCase, TestResult } from '../testing/types.js';
import { classifyFailure } from '../testing/triage.js';
import { CREDENTIAL_TOOL, CREDENTIAL_TOOL_NAME, browserTypeArgs, credentialEntryCode, credentialFor, mcpErrorText, onSignInPage, redactSecrets, staySignedInCode, trustedRunCodeTool } from '../d365fo/login.js';
import { captionsMatch, isMenuItemName, loadMenuItems, menuItemUrl, navigationOptions, navigationSearchPhrases, normalizeCaption, openMenuItemTool, OPEN_MENU_ITEM_TOOL_NAME, pickNavigationOption, resolveMenuItem, ukWording, type MenuItem } from '../d365fo/navigation.js';
import type { OpenedPages } from '../d365fo/opened-pages.js';
import { fillFromErpEnabled, ODATA_TOOL_NAME, ODataClient, odataEnabled, odataTool, RECORD_PARAMETER_TOOL, RECORD_PARAMETER_TOOL_NAME } from '../d365fo/odata.js';
import { ODataSignInError } from '../d365fo/odata-auth.js';
import { matchingRow, recordedRowNote, type RecordedRow } from './query-match.js';
import { PENDING_APPROVAL_NOTE, asksToReassign, baseSystemPrompt, dialogTitleHasStepWords, isLineStep, namesForm, pathPages, stepActionLine, stepModulePath, stepNamesDialog, stepSearchWords, testCaseUserPrompt, titleNamesPage } from './prompts.js';
import { compactHistory } from './context.js';
import { Guardrails, modelInputSchema } from './guardrails.js';
import { toUnavailable } from '../llm/errors.js';
import { planBudget, type CaseBudget } from './budget.js';
import { AttemptGuard, DEFAULT_MAX_TOKENS_PER_TEST, DEFAULT_TEST_TIMEOUT_MS, SCREENSHOT_NOTE, consentAsked, detectAuthProblem, detectUnreachable, isBrowserScreenshot, isDataQuery, type RunStop } from './run-guard.js';
import { describeMissing, findPlaceholders, placeholdersByStep, preflightCase, preflightSteps, splitMissing, type PreflightReport } from './preflight.js';
import { HANDS_OVER, UNREADABLE, offersReassign } from './destructive.js';
import { appendRecording, recordGap, beginRecordingStep, captureExpression, captureToolCode, extractPlaywrightCode, newRecording, RECORDABLE_BROWSER_TOOLS, recordingStep, validCaptureRequest, picksByPosition, usesValue } from '../replay/recording.js';
import { addOpenedToSpec, replayProjectConfig } from '../replay/spec.js';
import { loadReplayPlan, readStepResult, replayRecordedSteps, type ReplayOutcome } from '../replay/replay-first.js';
import { valuesForRow } from '../devops/parameters.js';
import { RecordingWriter } from '../replay/writer.js';
import { addCall, priceFor } from '../llm/pricing.js';
import { CallHolds } from './call-holds.js';
import { LOCAL_TOOLS, PAGE_NOTE_TOOL, PAGE_NOTE_TOOL_NAME } from './local-tools.js';
import { finishTest, reportStep, reportSteps, type VerdictContext } from './step-verdicts.js';
import { LIMITS, MAX_DATA_KEYS } from './text-limits.js';
import { meterLine } from './usage-meter.js';
import { PageEvidence, readable } from './evidence.js';
import { ToolDispatcher, withCancellation, isMutatingBrowserTool } from './tool-dispatch.js';

export { PAGE_NOTE_TOOL_NAME } from './local-tools.js';

const DEFAULT_MAX_REPEATED_CALLS = 3;
/** How often the navigation search list is read, a second apart, before a caption counts as not found. */
const NAV_SEARCH_LOOKS = 5;
const DEFAULT_CONTEXT_KEEP_RECENT = 3;
/** An attempt that keeps hitting the guardrails is stopped instead of probing for a way around them. */
const MAX_POLICY_BLOCKS = 5;
/** Refused calls do not use a turn. A model that keeps asking for what is refused would otherwise run until the timeout. */
export const MAX_REFUSALS_IN_A_ROW = 8;
/** Text F&O shows on its blocking overlay while a form loads or a request is processed. */
const FNO_BUSY_TEXT = 'Please wait';

/** The F&O shell for a company, with no menu item, so the navigation search is on the page. */
function companyHomeUrl(baseUrl: string, company: string): string {
  const url = new URL(/^[a-z][a-z0-9+.-]*:/i.test(baseUrl.trim()) ? baseUrl.trim() : `https://${baseUrl.trim()}`);
  if (company) {
    for (const key of [...url.searchParams.keys()]) if (key.toLowerCase() === 'cmp') url.searchParams.delete(key);
    url.searchParams.set('cmp', company);
  }
  url.searchParams.delete('mi');
  return url.toString();
}
/** Model turns a long case gets per test step when that is more than AGENT_MAX_STEPS: a step takes a few calls (act, snapshot, check, report). */
/** A passing case took about six to ten turns a step on a strong model (open, act, check, report); leave room for a retry. */
const TURNS_PER_STEP = 14;
/** Live F&O steps took 35 to 60 seconds each on a strong model; leave room for a slow page. */
const SECONDS_PER_STEP = 90;
/** New tokens (input minus cache reads, plus output) a step may use; live cases used 60,000 to 90,000 a step. */
const TOKENS_PER_STEP = 120_000;
/** How often a page still on the F&O splash is checked, and the longest wait before it is reloaded once. */
const SPLASH_POLL_MS = 1000;
const SPLASH_RELOAD_AFTER_MS = 30000;
/**
 * F&O shortcuts (learn.microsoft.com, "Keyboard shortcuts"): Ctrl+Shift+F5 reverts the record (also a new, unsaved
 * grid row), then Alt+Shift+Q closes the page discarding any unsaved changes. Never Esc or Back: a plain close may save.
 */
const DISCARD_KEYS = ['Control+Shift+F5', 'Alt+Shift+Q'];
const DISCARD_TIMEOUT_MS = 10000;
/** One recorded step replayed in the agent's browser: F&O posting can take minutes, but a stuck step must not hold the run. */
const REPLAY_STEP_TIMEOUT_MS = 5 * 60_000;



/** Actions after which F&O typically shows its busy overlay while the server processes the change. */
const FNO_SETTLE_TOOLS = new Set(['browser_click', 'browser_type', 'browser_fill_form', 'browser_select_option', 'browser_press_key', 'browser_handle_dialog']);

/** Browser tools whose resolved locator is worth learning, and the action it is learned as. */
const LEARNABLE: Record<string, ControlAction> = {
  browser_click: 'click',
  browser_type: 'fill',
  browser_fill_form: 'fill',
  browser_select_option: 'select',
  browser_hover: 'hover',
};

interface RunOptions {
  cfg: AppConfig;
  llm: LlmProvider;
  mcp: McpTools;
  mcpServers: string[];
  /** Reads F&O data for `d365_odata_query`. Built from the configuration when not given; tests pass a fake. */
  odata?: Pick<ODataClient, 'query'>;
  /** Writes the standalone recordings. Shared when one run uses several orchestrators, so data rows add up. */
  recordings?: RecordingWriter;
  /** Which menu items are opened in the browser. Shared when several orchestrators drive the same browser. */
  opened?: OpenedPages;
  /** The clock the case's time budget is measured with. A replay passes the recorded run's time. */
  clock?: () => number;
}

/** Starts with "Run interrupted" so triage files it under infrastructure, not as a test failure. */
export const INTERRUPTED_MESSAGE = 'Run interrupted, not a test result: stopped (Ctrl+C or SIGTERM) before the case finished.';

interface AttemptResult {
  replay?: TestResult['replay'];
  interrupted?: boolean;
  outcome: StepStatus;
  runState: RunState;
  startedAt: string;
  finishedAt: string;
  durationMs: number;
  steps: StepResult[];
  artifacts: string[];
  learnings: string[];
  policyBlocks: string[];
  timeouts: string[];
  data: Record<string, string>;
  suggestedParameters?: NonNullable<TestResult['suggestedParameters']>;
  specFile?: string;
  dataFile?: string;
  usage: CaseUsage;
  errorMessage?: string;
}

/** What the agent found in F&O for values the case leaves unset, and what F&O returned (to tell where a value came from). */
interface FillState {
  values: Map<string, { value: string; source: 'odata' | 'agent'; how?: string }>;
  seen: string[];
}


interface DispatchResult {
  content: string;
  done?: boolean;
  outcome?: StepStatus;
  errorMessage?: string;
  policyBlocked?: boolean;
  /** The call failed, for the consecutive-error limit. */
  errored?: boolean;
  /** A run limit was hit: the attempt ends here. */
  stop?: RunStop;
  /** A query row matched the lookup as a whole and was saved for this case. */
  recorded?: RecordedRow;
  /** The call was refused. It does not count as a step and a repeat adds no payload. */
  refused?: boolean;
  /** A verdict was refused for want of a quote: the next page read is not held as a repeat. */
  needsRead?: boolean;
}

/** Browser tools that are not form input, but leave the page the step was reading. */
const PAGE_CHANGING_TOOLS = new Set(['browser_navigate', 'browser_navigate_back', 'browser_tabs']);

/** The browser could not say what a call would press, so the call was not made. */
class UncheckedTarget extends Error {}

/** What a tool call can read and change: the attempt's results so far and its bookkeeping. */
interface DispatchContext extends VerdictContext {
  artifactsDir: string;
  artifacts: string[];
  policyBlocks: string[];
  timeouts: string[];
  data: Record<string, string>;
  /**
   * The F&O form the browser is on, the forms whose learned hints were already shown this attempt, and what a dialog
   * said that was closed as the page opened.
   */
  page: { key?: string; hinted: Set<string>; dialogSaid?: string };
  /**
   * `changed`: a browser action that can change data was sent to the page. `acted`: something was pressed or typed since
   * the page was opened, so a dialog on it may be one the agent opened.
   */
  browser: { changed: boolean; acted: boolean };
  fill: FillState;
  signal?: AbortSignal;
}

/** One attempt at a case: the conversation, what the calls change, and how the attempt ends so far. */
interface Attempt {
  tc: TestCase;
  signal?: AbortSignal;
  messages: LlmMessage[];
  ctx: DispatchContext;
  holds: CallHolds;
  outcome: StepStatus;
  error?: string;
  /** The outcome is the model's own finish_test verdict, not a stop the run imposed. */
  modelVerdict: boolean;
  stopped: boolean;
}

const TRACE_NOT_PAUSED = 'the browser did not confirm that its trace is off, and a trace would record the password. Run again, or set PW_TRACE=off.';

export class AgentOrchestrator {
  private cfg: AppConfig;
  private llm: LlmProvider;
  private mcp: McpTools;
  private mcpServers: string[];
  private guardrails: Guardrails;
  private odata?: Pick<ODataClient, 'query'>;
  private reportedHiddenTools = false;
  private menuItems?: MenuItem[];
  private pageMap?: PageMap;
  /** MCP tool lists do not change during a run; listing them once saves a round trip per attempt. */
  private toolCache = new Map<string, McpToolDescriptor[]>();
  /**
   * The attempt's Playwright trace: on, paused while the app signs in, or unsafe (could not be paused, so no credential
   * is typed; deleted at the end). `answered`: the browser answered the last start. Without an answer it may still begin.
   */
  private trace?: { before: Set<string>; state: 'on' | 'paused' | 'unsafe'; answered: boolean };
  /** The control each snapshot ref named, so an action on a ref F&O re-rendered can find the control again. */
  private seenRefs = new Map<string, string>();
  /** The model use of the case in progress, so a case stopped part-way still reports what it spent. */
  private spent?: CaseUsage;
  /** Keep earlier captures when a later iteration rewrites the same case's data file. */
  private recordings: RecordingWriter;
  private tools: ToolDispatcher;
  private clock?: () => number;

  constructor(opts: RunOptions) {
    this.cfg = opts.cfg;
    this.llm = opts.llm;
    this.mcp = opts.mcp;
    this.recordings = opts.recordings ?? new RecordingWriter(opts.cfg);
    this.clock = opts.clock;
    this.tools = new ToolDispatcher(opts.cfg, opts.mcp, () => trustedRunCodeTool(this.toolCache.get('playwright')), opts.opened);
    this.mcpServers = opts.mcpServers;
    this.guardrails = new Guardrails(opts.cfg, opts.mcpServers);
    this.odata = opts.odata;
  }

  private odataEnabled(): boolean {
    return odataEnabled(this.cfg);
  }

  private fillEnabled(): boolean {
    return fillFromErpEnabled(this.cfg);
  }

  /** Cancellation stops in-flight requests and prevents dispatching any subsequent action. */
  async runTestCase(tc: TestCase, signal?: AbortSignal): Promise<TestResult> {
    const startedAt = new Date().toISOString();
    this.tools.startCase(tc.legalEntity);
    this.seenRefs.clear();
    this.spent = undefined;
    let result: AttemptResult;
    try {
      const replay = tc.problems?.length ? undefined : await this.replayFirst(tc, signal);
      // The recording passed before, so its data was complete: a hand-off skips the placeholder check.
      const preflight = tc.problems?.length || replay || this.cfg.AGENT_PREFLIGHT === 'off' ? undefined : await this.preflight(tc, signal);
      if (preflight?.usage.turns) this.spent = { ...preflight.usage };
      result = tc.problems?.length && !signal?.aborted
        ? this.dependencyBlocked(tc, startedAt)
        : replay && !replay.handoff
          ? this.replayPassed(tc, replay, startedAt)
          : preflight && this.cfg.AGENT_PREFLIGHT !== 'partial' && preflight.missing.length
            ? this.preflightBlocked(tc, preflight, startedAt)
            : await this.runAttempt(tc, signal, preflight, await this.caseBudget(tc, signal), replay);
      if (replay) result.replay = replay.handoff
        ? { outcome: 'failed', step: replay.handoff.index, error: this.clean(replay.handoff.reason, LIMITS.error) }
        : { outcome: 'passed' };
    } catch (e) {
      if (!signal?.aborted) throw e;
      result = {
        interrupted: true, outcome: 'blocked', runState: 'blocked', startedAt, finishedAt: new Date().toISOString(),
        durationMs: Date.now() - Date.parse(startedAt), steps: [], artifacts: [], learnings: [], policyBlocks: [], timeouts: [], data: {},
        usage: this.spent ?? { turns: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, modelMs: 0 }, errorMessage: INTERRUPTED_MESSAGE,
      };
    }
    const category = classifyFailure(result);
    return {
      ...result, testCaseId: tc.id, title: tc.title,
      metrics: this.tools.metrics, ...this.tools.opened.list(), caseFingerprint: caseFingerprint(tc, this.cfg.D365_COMPANY),
      executionMode: this.cfg.AGENT_DRY_RUN ? 'diagnostic' : result.replay?.outcome === 'passed' ? 'replay' : 'live',
      executionState: result.interrupted ? 'interrupted' : 'completed',
      ...(this.cfg.AGENT_DRY_RUN && result.outcome === 'passed' ? { outcome: 'skipped' as const } : {}),
      verification: {
        required: tc.steps.filter(s => s.expected?.trim()).map(s => s.index),
        verified: result.steps.filter(s => s.verified && s.status === 'passed').map(s => s.index),
      },
      company: tc.legalEntity ?? this.cfg.D365_COMPANY, profileId: this.cfg.PROFILE_ID,
      configurationId: tc.configurationId,
      ...(tc.rev !== undefined ? { rev: tc.rev } : {}),
      ...(tc.testPointId !== undefined ? { testPointId: tc.testPointId } : {}),
      ...(category ? { failureCategory: category } : {}),
      ...(result.policyBlocks.length ? {} : { policyBlocks: undefined }),
      ...(result.timeouts.length ? {} : { timeouts: undefined }),
      attemptCount: 1,
    };
  }

  /**
   * Replay first (AGENT_REPLAY_FIRST): runs the case's passing recording in the agent's own browser, step by step,
   * through the trusted run-code tool and with no model. Returns undefined when the case has no usable recording;
   * otherwise what was replayed and, if the recording could not finish, the step the agent takes over at.
   */
  private async replayFirst(tc: TestCase, signal?: AbortSignal): Promise<ReplayOutcome | undefined> {
    if (this.cfg.AGENT_REPLAY_FIRST !== true || this.cfg.AGENT_DRY_RUN || !this.mcpServers.includes('playwright') || !this.cfg.D365_BASE_URL) return undefined;
    const row = valuesForRow(tc.parameterData ?? [], Math.max(0, (tc.parameters?.row ?? 1) - 1));
    const loaded = loadReplayPlan(replayProjectConfig(this.cfg), tc, row);
    if ('skip' in loaded) {
      if (this.cfg.AGENT_VERBOSE) this.log(`replay-first: agent runs case ${tc.id} (${loaded.skip})`);
      return undefined;
    }
    let tools = this.toolCache.get('playwright');
    if (!tools) {
      tools = await withCancellation(signal, () => this.mcp.listTools('playwright', signal));
      this.toolCache.set('playwright', tools);
    }
    const runCode = trustedRunCodeTool(tools);
    if (!runCode) {
      console.warn('[agent] replay-first is off for this run: the browser does not expose the trusted run-code tool');
      return undefined;
    }
    const baseUrl = this.cfg.D365_BASE_URL;
    const company = tc.legalEntity?.trim() || this.cfg.D365_COMPANY;
    // Establish the approved company before the first trusted replay block in a reused browser.
    if (this.mcp.liveBrowser && company) {
      const home = companyHomeUrl(baseUrl, company);
      const navigation = await this.tools.call('playwright', 'browser_navigate', { url: home }, this.cfg.AGENT_NAV_TIMEOUT_MS, signal);
      if (navigation.isError) return undefined;
    }
    const outcome = await replayRecordedSteps(tc, loaded.plan, baseUrl, async (code) => {
      try {
        const res = await this.tools.call('playwright', runCode, { code }, REPLAY_STEP_TIMEOUT_MS, signal);
        if (res.isError) return { ok: false, error: this.clean(redactSecrets(this.cfg, mcpErrorText(res.content).replace(/^\s*#+\s*Error\s*/i, '')), LIMITS.error) };
        const ran = readStepResult(resultJson(responseText(res.content)));
        for (const { navigated, forms, ...page } of ran.pages) {
          this.tools.opened.see(page, navigated);
          this.tools.opened.seeForms(forms);
        }
        if (ran.error !== undefined) return { ok: false, error: this.clean(redactSecrets(this.cfg, ran.error), LIMITS.error) };
        return { ok: true, vars: Object.fromEntries(Object.entries(ran.vars).map(([k, v]) => [k, this.clean(v, LIMITS.dataValue)])) };
      } catch (e) {
        signal?.throwIfAborted();
        return { ok: false, error: this.clean(redactSecrets(this.cfg, (e as Error).message), LIMITS.error) };
      }
    }, signal, allowedHosts(this.cfg), company);
    if (!outcome.handoff && this.cfg.AGENT_RECORD_TESTS !== false) {
      try {
        addOpenedToSpec(loaded.plan.specFile, this.tools.opened.list());
      } catch (e) {
        console.warn(`[agent] could not add the opened menu items to the saved test: ${(e as Error).message}`);
      }
    }
    if (this.cfg.AGENT_VERBOSE) {
      this.log(outcome.handoff
        ? `replay-first: replayed ${outcome.replayed.length} step(s) of case ${tc.id}; agent takes over at step ${outcome.handoff.index} (${outcome.handoff.reason.slice(0, 200)})`
        : `replay-first: case ${tc.id} replayed in full from ${loaded.plan.specFile}, no model calls`);
    }
    return outcome;
  }

  /** A case its recording ran from start to end, every expected result checked by a recorded assertion. */
  private replayPassed(tc: TestCase, replay: ReplayOutcome, startedAt: string): AttemptResult {
    const finishedAt = new Date().toISOString();
    const verdict = verifiedCaseVerdict(tc, replay.replayed);
    return {
      outcome: verdict.outcome, runState: verdict.outcome === 'passed' ? 'completed' : 'blocked', startedAt, finishedAt,
      durationMs: Date.parse(finishedAt) - Date.parse(startedAt), steps: replay.replayed,
      artifacts: [], learnings: ['Replayed from the saved recording; no model calls.'], policyBlocks: [], timeouts: [], data: { ...replay.vars },
      usage: { turns: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, modelMs: 0 },
      ...(verdict.errorMessage ? { errorMessage: verdict.errorMessage } : {}),
    };
  }

  /** The placeholder check, unless it is off (AGENT_PREFLIGHT=off). A check that could not be made does not stop the case. */
  /**
   * The turns, time and tokens this case may use: sized by the model from the case itself, within bounds. An explicit
   * AGENT_TEST_TIMEOUT_MS or AGENT_MAX_TOKENS_PER_TEST is used exactly as set; AGENT_MAX_STEPS stays the turn minimum.
   * AGENT_AUTO_BUDGET=false keeps the fixed per-step defaults.
   */
  /** Prices for this run's cost estimate: LLM_PRICE, or the model's list price. */
  private price() {
    return priceFor(this.cfg.LLM_MODEL, this.cfg.LLM_PRICE);
  }

  private async caseBudget(tc: TestCase, signal?: AbortSignal): Promise<CaseBudget | undefined> {
    if (this.cfg.AGENT_AUTO_BUDGET !== true || this.cfg.AGENT_DRY_RUN) return undefined;
    const budget = await planBudget(tc, this.llm, { timeMs: this.cfg.AGENT_TEST_TIMEOUT_MS, tokens: this.cfg.AGENT_MAX_TOKENS_PER_TEST }, signal);
    this.log(`budget (${budget.source}): ${budget.turns} turns, ${Math.round(budget.timeMs / 1000)}s, ${budget.tokens.toLocaleString('en')} tokens${budget.reason ? ` — ${budget.reason}` : ''}`);
    return budget;
  }

  private async preflight(tc: TestCase, signal?: AbortSignal): Promise<PreflightReport | undefined> {
    if (this.cfg.AGENT_PREFLIGHT === 'off') return undefined;
    try {
      const report = await withCancellation(signal, () => preflightCase(tc, this.llm, signal, { ignoreUserRole: this.cfg.AGENT_IGNORE_USER_ROLE === true, fillFromErp: this.fillEnabled(), judge: this.cfg.AGENT_JUDGE_UNSET === true, price: this.price() }));
      if (report.error) console.warn(`[agent] preflight skipped: ${report.error}`);
      else if (this.cfg.AGENT_VERBOSE && report.placeholders.length) {
        this.log(`preflight: ${report.placeholders.length} placeholder(s), ${report.missing.length} missing${report.missing.length ? `: ${describeMissing(report.missing)}` : ''}`);
      }
      return report;
    } catch (e) {
      signal?.throwIfAborted();
      // An outage stops the run as it would on the first agent turn; anything else only costs the check.
      const unavailable = toUnavailable(e);
      if (unavailable) throw unavailable;
      console.warn(`[agent] preflight skipped: ${(e as Error).message}`);
      return undefined;
    }
  }

  /** A case with unreadable or recursive shared dependencies is not a shorter test: stop before any model/browser work. */
  private dependencyBlocked(tc: TestCase, startedAt: string): AttemptResult {
    const finishedAt = new Date().toISOString();
    const error = `Test case dependencies are incomplete: ${tc.problems!.join(' ')} No browser steps were run.`;
    return {
      outcome: 'blocked', runState: 'blocked', startedAt, finishedAt, durationMs: Date.parse(finishedAt) - Date.parse(startedAt),
      steps: tc.steps.map((s) => ({ index: s.index, status: 'blocked', cause: 'missing_data', durationMs: 0, ...((tc.sourceSteps ?? tc.steps).find((source) => source.index === s.index)?.actionPath ? { actionPath: (tc.sourceSteps ?? tc.steps).find((source) => source.index === s.index)!.actionPath } : {}), observed: 'Not run: shared test-case dependencies could not be loaded completely.', errorMessage: this.clean(error, LIMITS.error) })),
      artifacts: [], learnings: [], policyBlocks: [], timeouts: [], data: {},
      usage: { turns: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, modelMs: 0 },
      errorMessage: this.clean(error, LIMITS.error),
    };
  }

  /** The result of a case preflight stopped: no browser was opened. */
  private preflightBlocked(tc: TestCase, report: PreflightReport, startedAt: string): AttemptResult {
    const finishedAt = new Date().toISOString();
    const n = report.missing.length;
    return {
      outcome: 'blocked', runState: 'blocked', startedAt, finishedAt, durationMs: Date.parse(finishedAt) - Date.parse(startedAt),
      steps: preflightSteps(tc, report.missing), artifacts: [], learnings: [], policyBlocks: [], timeouts: [], data: {}, usage: report.usage,
      errorMessage: this.clean(
        `Missing test data: the case was not run because ${n} placeholder${n > 1 ? 's' : ''} stand${n > 1 ? '' : 's'} for existing data or setup that the test case does not name: ${describeMissing(report.missing)}.${report.missing.some((p) => p.text.startsWith('@')) ? ' A value this case did not create, and that the step does not contain, stays unset. Do not look it up.' : ''} Fill ${n > 1 ? 'them' : 'it'} in, or run with --preflight partial to run the other steps.`,
        LIMITS.error,
      ),
    };
  }

  private async runAttempt(tc: TestCase, signal?: AbortSignal, preflight?: PreflightReport, budget?: CaseBudget, replay?: ReplayOutcome): Promise<AttemptResult> {
    try {
      return await this.attempt(tc, signal, preflight, budget, replay);
    } finally {
      // The attempt ended without finishing (the model became unavailable, or the run was stopped): nothing will
      // collect its trace, which can hold the browser's session, so it is deleted here.
      const left = this.trace;
      this.trace = undefined;
      if (left) await discardTrace(this.cfg, left.before).catch((e: Error) => console.warn(`[agent] could not delete the Playwright trace: ${e.message}`));
    }
  }

  private async attempt(tc: TestCase, signal?: AbortSignal, preflight?: PreflightReport, budget?: CaseBudget, replay?: ReplayOutcome): Promise<AttemptResult> {
    signal?.throwIfAborted();
    const startedAt = new Date();
    const artifactsDir = join(this.cfg.REPORT_DIR, 'artifacts', tc.id, tc.parameters && tc.parameters.rows > 1 ? `row-${tc.parameters.row}` : '');
    await mkdir(artifactsDir, { recursive: true });
    signal?.throwIfAborted();
    const tools = await this.attemptTools(signal);
    await this.startTrace(signal);
    const a = this.newAttempt(tc, artifactsDir, signal, preflight, budget, replay);
    const { messages, ctx } = a;
    const guard = ctx.guard;
    const maxTurns = budget ? Math.max(this.cfg.AGENT_MAX_STEPS, budget.turns) : turnBudget(this.cfg.AGENT_MAX_STEPS, tc.steps.length);
    let turns = 0;
    let finished = false;
    /** One chance to recover when a model returns neither tools nor a verdict (common with weak local gateways). */
    let emptyResponseNudge = false;
    // The preflight call counts toward the case's usage and token budget, but not toward its agent turns.
    const usage: CaseUsage = preflight ? { ...preflight.usage } : { turns: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, modelMs: 0 };
    this.spent = usage;
    if (preflight?.usage.turns) guard.recordUsage(preflight.usage);
    const price = this.price();
    // The sizing call shows in usage and cost; it stays out of the token budget, which never counted it.
    if (budget?.usage) addCall(usage, budget.usage, price);

    try {
      for (let iter = 0; iter < maxTurns && !a.stopped && !signal?.aborted; iter++) {
        turns = iter + 1;
        ctx.verdicts.converted = [];
        // Waiting only pays when old results are really read from the cache; it can be off, or a gateway may not have one.
        const cachePrice = usage.cacheReadTokens > 0 ? price : undefined;
        const compacted = compactHistory(messages, this.cfg.AGENT_CONTEXT_KEEP_RECENT ?? DEFAULT_CONTEXT_KEEP_RECENT, cachePrice);
        if (this.cfg.AGENT_VERBOSE && compacted > 0) this.log(`context: collapsed ${compacted} older tool result(s)`);
        const overBudget = guard.checkBudgets();
        if (overBudget) {
          a.outcome = 'blocked';
          a.error = overBudget.message;
          break;
        }
        const askedAt = Date.now();
        const response = await withCancellation(signal, () => this.llm.complete({
          system: baseSystemPrompt(this.cfg),
          messages,
          tools,
          signal,
        }));
        usage.modelMs += Date.now() - askedAt;
        // The provider refused the kept reasoning; drop it from the history so later turns do not hit the same refusal.
        if (response.reasoningReset) messages.splice(0, messages.length, ...withoutProviderContent(messages));
        addCall(usage, response.usage, price);
        guard.recordUsage(response.usage);
        if (this.cfg.AGENT_VERBOSE && response.usage) {
          const u = response.usage;
          this.log(`tokens: in=${u.inputTokens ?? '?'} out=${u.outputTokens ?? '?'}${u.cacheReadTokens ? ` cached=${u.cacheReadTokens}` : ''}`);
        }

        if (response.stopReason === 'refusal') {
          if (response.text || response.toolCalls.length) messages.push(assistantTurn(response));
          a.error = this.clean(`The model declined to continue this case (safety refusal)${response.text?.trim() ? `: ${response.text.trim()}` : '.'} No verdict was reached.`, LIMITS.error);
          a.outcome = 'blocked';
          break;
        }

        if (response.toolCalls.length === 0) {
          if (!emptyResponseNudge) {
            emptyResponseNudge = true;
            if (response.text?.trim()) messages.push(assistantTurn(response));
            if (this.cfg.AGENT_VERBOSE) this.log('model returned no tool call; nudging once to continue with a tool');
            messages.push({
              role: 'user',
              content:
                'Continue by calling a tool now (for example report_step, a playwright__browser_* tool, or finish_test). Do not answer with prose only.',
            });
            continue;
          }
          messages.push(assistantTurn(response));
          a.error = this.clean(response.text || 'Model produced no tool calls and no final verdict.', LIMITS.error);
          a.outcome = 'blocked';
          break;
        }

        messages.push(assistantTurn(response));
        if (this.cfg.AGENT_VERBOSE && response.text) this.log(`model: ${response.text}`);
        const acted = await this.runCalls(response.toolCalls, a);

        if (!a.stopped && a.holds.refusedInARow >= MAX_REFUSALS_IN_A_ROW) {
          a.outcome = 'blocked';
          a.error = `Agent stopped: ${a.holds.refusedInARow} tool calls in a row were refused (repeated page reads or queries with no action between them). The run is not making progress.`;
          a.stopped = true;
        }
        if (!acted && response.toolCalls.length > 0 && !a.stopped) iter -= 1;
        if (!a.stopped && this.cfg.AGENT_USAGE_METER === true) this.showMeter(messages, guard, iter + 1, maxTurns, usage);

        if (response.stopReason === 'end_turn' && !a.stopped) {
          finished = true;
          break;
        }
      }
      // The loop ran out of turns with the model still working: say so instead of "ended without a reason".
      if (!a.stopped && !finished && !a.error && turns >= maxTurns && !signal?.aborted) {
        const reported = new Set(ctx.steps.map((s) => s.index));
        const left = tc.steps.map((s) => s.index).filter((i) => !reported.has(i));
        a.error = `Agent stopped: the test used all ${maxTurns} model turns (AGENT_MAX_STEPS) before it finished${left.length ? `; step ${left.join(', ')} ${left.length > 1 ? 'were' : 'was'} not reported` : ''}. Raise AGENT_MAX_STEPS for long cases, or split the case.`;
      }
    } catch (e) {
      const unavailable = signal?.aborted ? undefined : toUnavailable(e);
      if (unavailable) throw unavailable;
      a.outcome = 'blocked';
      a.error = this.clean(`Transient orchestration failure: ${(e as Error).message}`, LIMITS.error);
    }
    return this.finishAttempt(a, startedAt, usage);
  }

  /**
   * Appends the usage meter to the newest tool result, so the model sees what it has used against its budget. The
   * message is new this turn, so the history stays append-only and the prompt cache holds.
   */
  private showMeter(messages: LlmMessage[], guard: AttemptGuard, turns: number, maxTurns: number, usage: CaseUsage): void {
    // A message of its own after the tool results: the results stay byte-identical (repeat collapsing and JSON replies
    // keep working) and the history stays append-only, so the prompt cache is kept.
    if (messages.at(-1)?.role !== 'tool') return;
    messages.push({ role: 'user', content: meterLine({ turns, maxTurns, ...guard.budgetUse(), ...(usage.costUsd !== undefined ? { costUsd: usage.costUsd } : {}) }) });
  }

  /**
   * The tools the model is offered for this attempt: the allowed MCP tools, the local ones, and the F&O helpers this run
   * can use. Also loads the learned pages and menu items those helpers need.
   */
  private async attemptTools(signal?: AbortSignal): Promise<LlmTool[]> {
    const mcpTools: McpToolDescriptor[] = [];
    for (const server of this.mcpServers) {
      try {
        let tools = this.toolCache.get(server);
        if (!tools) {
          tools = await withCancellation(signal, () => this.mcp.listTools(server, signal));
          this.toolCache.set(server, tools);
        }
        mcpTools.push(...tools);
      } catch (e) {
        signal?.throwIfAborted();
        console.warn(`[agent] failed to list tools for MCP server '${server}': ${(e as Error).message}${server === 'd365' ? ' The agent carries on without it (browser and OData). Is the sign-in client listed under Allowed MCP clients in F&O? See docs/d365fo.md.' : ''}`);
        // An optional data source that is not reachable is not asked again for every case of the run.
        if (server === 'd365') this.toolCache.set(server, []);
      }
    }
    const { allowed: allowedTools, blocked: hiddenTools } = this.guardrails.splitTools(mcpTools);
    if (this.cfg.AGENT_VERBOSE && hiddenTools.length && !this.reportedHiddenTools) {
      this.reportedHiddenTools = true;
      this.log(`hiding ${hiddenTools.length} tool(s) not on the allowlist: ${hiddenTools.map((t) => `${t.server}__${t.name}`).join(', ')}`);
    }
    const canOpenPages = this.mcpServers.includes('playwright') && Boolean(this.cfg.D365_BASE_URL);
    const fnoHost = hostOf(this.cfg.D365_BASE_URL);
    if (this.mcpServers.includes('playwright') && this.cfg.AGENT_LEARN_PAGES !== false && !this.pageMap && fnoHost) {
      try {
        this.pageMap = await withCancellation(signal, () => PageMap.load(this.cfg.KB_DIR ?? './knowledge', fnoHost));
      } catch (e) {
        signal?.throwIfAborted();
        console.warn(`[agent] page learning is off for this run: ${(e as Error).message}`);
      }
    }
    // Reloaded per case. A form learned on an earlier visit can be opened by its caption.
    if (canOpenPages) this.menuItems = mergeMenuItems(await withCancellation(signal, () => loadMenuItems(this.cfg.KB_DIR ?? './knowledge')), this.pageMap?.menuItems() ?? []);
    return [
      ...allowedTools.map((t) => ({
        name: `${t.server}__${t.name}`,
        description: `[${t.server}] ${t.description}`,
        inputSchema: modelInputSchema(t.server, t.inputSchema),
      })),
      ...LOCAL_TOOLS,
      CREDENTIAL_TOOL,
      ...(canOpenPages && this.menuItems ? [openMenuItemTool()] : []),
      ...(this.odataEnabled() ? [odataTool(this.fillEnabled())] : []),
      ...(this.fillEnabled() ? [RECORD_PARAMETER_TOOL] : []),
      ...(this.pageMap ? [PAGE_NOTE_TOOL] : []),
    ];
  }

  /** Starts the attempt's Playwright trace when tracing is on. */
  private async startTrace(signal?: AbortSignal): Promise<void> {
    if (!tracingEnabled(this.cfg) || !this.mcpServers.includes('playwright')) return;
    let before: Set<string>;
    try {
      before = await withCancellation(signal, () => snapshotFiles(traceOutputDir(this.cfg)));
    } catch (e) {
      signal?.throwIfAborted();
      console.warn(`[agent] could not start a Playwright trace (${(e as Error).message}); continuing without one`);
      return;
    }
    // Set before the call: a start that fails or gets no answer may still have begun, and is treated as recording.
    this.trace = { before, state: 'on', answered: false };
    await this.beginTracing(this.trace, signal);
  }

  private async beginTracing(trace: { state: string; answered: boolean }, signal?: AbortSignal): Promise<void> {
    trace.state = 'on';
    trace.answered = false;
    try {
      const res = await this.tools.call('playwright', 'browser_start_tracing', {}, this.cfg.AGENT_TOOL_TIMEOUT_MS, signal);
      trace.answered = true;
      if (res.isError) console.warn(`[agent] the browser reported a problem starting the Playwright trace: ${mcpErrorText(res.content).slice(0, 200)}`);
    } catch (e) {
      signal?.throwIfAborted();
      console.warn(`[agent] could not confirm that the Playwright trace started (${(e as Error).message})`);
    }
  }

  /**
   * Stops the trace and deletes what it wrote so far, before the app types the test account's user name or password.
   * A trace records script arguments and request bodies, so the password would otherwise be in a file that is kept for
   * a failed case. Returns false when the browser did not confirm that nothing is recorded: then nothing may be typed.
   */
  private async pauseTraceForSignIn(signal?: AbortSignal): Promise<boolean> {
    const trace = this.trace;
    if (!trace || trace.state === 'paused') return true;
    try {
      // The tool reports a failure in its result instead of throwing, and tracing may then still be on.
      const stopped = await this.tools.call('playwright', 'browser_stop_tracing', {}, this.cfg.AGENT_TOOL_TIMEOUT_MS, signal);
      const problem = stopped.isError ? mcpErrorText(stopped.content).slice(0, 200) || 'the browser reported an error' : undefined;
      // "Not started" settles it only when the start was answered; one still on its way could begin after this.
      if (problem && !(trace.answered && /tracing is not started/i.test(problem))) throw new Error(problem);
    } catch (e) {
      signal?.throwIfAborted();
      trace.state = 'unsafe';
      console.warn(`[agent] could not pause the Playwright trace for sign-in (${(e as Error).message}), so no user name or password is typed and this attempt's trace will be deleted`);
      return false;
    }
    trace.state = 'paused';
    await withCancellation(signal, () => discardTrace(this.cfg, trace.before)).catch((e: Error) => {
      signal?.throwIfAborted();
      console.warn(`[agent] could not delete the Playwright trace from before the sign-in: ${e.message}`);
    });
    return true;
  }

  /** Starts the trace again once the browser has left the Microsoft sign-in page. */
  private async resumeTraceAfterSignIn(urls: string[], signal?: AbortSignal): Promise<void> {
    const trace = this.trace;
    if (!trace || trace.state !== 'paused' || !urls.length || urls.some(onSignInPage)) return;
    await this.beginTracing(trace, signal);
  }

  /** The state of a new attempt: the first prompt, the steps already settled (by preflight or replay), and the limits. */
  private newAttempt(tc: TestCase, artifactsDir: string, signal?: AbortSignal, preflight?: PreflightReport, budget?: CaseBudget, replay?: ReplayOutcome): Attempt {
    // In partial mode the steps preflight found missing data for are recorded as blocked up front, so the agent
    // runs only the others instead of working out, step by step, what it already cannot do. A step that only lacks
    // its expected result is still done (later steps may need what it creates); it just cannot be checked.
    const split = preflight?.missing.length ? splitMissing(preflight.missing) : { cannotRun: [], cannotCheck: [] };
    const preBlocked = split.cannotRun.length ? preflightSteps(tc, split.cannotRun).filter((s) => s.status === 'blocked') : [];
    const messages: LlmMessage[] = [{ role: 'user', content: testCaseUserPrompt(tc, preBlocked, split.cannotCheck, preflight?.lookup ?? [], (this.fillEnabled() || this.cfg.AGENT_JUDGE_UNSET === true) && (!preflight || preflight.error) ? { company: tc.legalEntity ?? this.cfg.D365_COMPANY, ignoreUserRole: this.cfg.AGENT_IGNORE_USER_ROLE === true, judge: this.cfg.AGENT_JUDGE_UNSET === true } : undefined, this.cfg.AGENT_IGNORE_USER_ROLE === true, replay?.handoff ? { replayed: replay.replayed.map((s) => s.index), next: replay.handoff.index, reason: replay.handoff.reason } : undefined, this.cfg.AGENT_REASSIGN_APPROVALS === true) }];
    // Placeholders a step blocked on can block the other steps that use them; never ones preflight found to be
    // values the agent may generate or the configuration covers.
    const notMissing = new Set((preflight?.error ? [] : preflight?.placeholders ?? []).filter((p) => p.kind !== 'missing').map((p) => `${p.step}|${p.text}`));
    const holds = new CallHolds(this.cfg.AGENT_MAX_REPEATED_CALLS ?? DEFAULT_MAX_REPEATED_CALLS, this.tools.metrics);
    const guard = new AttemptGuard({
      ...this.cfg,
      AGENT_TEST_TIMEOUT_MS: budget?.timeMs ?? timeBudget(this.cfg.AGENT_TEST_TIMEOUT_MS, tc.steps.length),
      AGENT_MAX_TOKENS_PER_TEST: budget?.tokens ?? tokenBudget(this.cfg.AGENT_MAX_TOKENS_PER_TEST, tc.steps.length),
    }, this.clock);
    const ctx: DispatchContext = {
      tc,
      steps: [...preBlocked, ...(replay?.replayed ?? [])],
      learnings: [],
      artifactsDir,
      artifacts: [],
      policyBlocks: [],
      timeouts: [],
      data: { ...(replay?.vars ?? {}) },
      recording: newRecording(tc),
      guard,
      page: { key: undefined, hinted: new Set<string>() },
      progress: holds.progress,
      placeholders: placeholdersByStep(findPlaceholders(tc).filter((p) => !notMissing.has(`${p.step}|${p.text}`))),
      browser: { changed: Boolean(replay?.changed), acted: false },
      verdicts: { preflight: new Set([...preBlocked.map((s) => s.index), ...split.cannotCheck.map((p) => p.step)]), derived: new Map(), converted: [], confirmAsked: false, refused: new Set(), unreportedAsked: false, pages: new Map() },
      fill: { values: new Map(), seen: [] },
      ...(this.cfg.AGENT_DRY_RUN ? {} : { evidence: new PageEvidence() }),
      signal,
    };
    return { tc, signal, messages, ctx, holds, outcome: 'blocked', modelVerdict: false, stopped: false };
  }

  /**
   * Runs one model response's tool calls in order, each unless it is held, until one ends the attempt (a verdict or a
   * run limit). Returns whether any call ran.
   */
  private async runCalls(calls: LlmToolCall[], a: Attempt): Promise<boolean> {
    const { tc, ctx, holds, messages, signal } = a;
    let acted = false;
    const refuse = (call: LlmToolCall, signature: string, content: string): void => {
      const reply = holds.refuse(signature, content);
      if (this.cfg.AGENT_VERBOSE) this.log(`→ ${call.name} held (${signature})`);
      messages.push({ role: 'tool', content: reply, toolCallId: call.id, toolName: call.name });
    };
    for (const call of calls) {
      signal?.throwIfAborted();
      const repeated = holds.repeat(call);
      if (repeated && 'hold' in repeated) {
        refuse(call, repeated.hold.signature, repeated.hold.content);
        continue;
      }
      if (repeated) {
        a.outcome = 'blocked';
        a.error = repeated.stop;
        a.stopped = true;
        break;
      }
      const callArgs = call.arguments && typeof call.arguments === 'object' && !Array.isArray(call.arguments) ? call.arguments : {};
      const stepIndex = recordingStep(ctx.recording, tc, ctx.steps);
      const held = holds.hold(call.name, callArgs, stepIndex, ctx.steps);
      if (held) {
        refuse(call, held.signature, held.content);
        continue;
      }
      if (this.cfg.AGENT_VERBOSE) this.log(`→ ${call.name} ${JSON.stringify(call.arguments)}`);
      const passedBefore = new Set(ctx.steps.filter((s) => s.status === 'passed').map((s) => s.index));
      const dispatched = await this.dispatch(call, ctx);
      await this.noteForms(signal);
      signal?.throwIfAborted();
      if (dispatched.refused) {
        refuse(call, `missing_data:${stepIndex ?? ''}`, dispatched.content);
        continue;
      }
      acted = true;
      if (dispatched.needsRead) holds.needRead();
      holds.ran(call.name, callArgs, dispatched, stepIndex, passedBefore, ctx.steps);
      if (this.cfg.AGENT_VERBOSE) this.log(`← ${dispatched.content}`);
      messages.push({
        role: 'tool',
        content: slimToolResult(dispatched.content),
        toolCallId: call.id,
        toolName: call.name,
      });
      const stop = dispatched.stop ?? (dispatched.done ? undefined : ctx.guard.recordToolResult(Boolean(dispatched.errored)));
      if (dispatched.done) {
        a.outcome = dispatched.outcome ?? 'blocked';
        a.error = dispatched.errorMessage;
        a.modelVerdict = true;
        a.stopped = true;
        break;
      } else if (stop) {
        a.outcome = 'blocked';
        a.error = stop.message;
        a.stopped = true;
        break;
      } else if (dispatched.policyBlocked && ctx.policyBlocks.length >= MAX_POLICY_BLOCKS) {
        a.outcome = 'blocked';
        const signIn = this.tools.offSite && this.tools.needsSignIn ? ctx.guard.authStop({ kind: 'session', evidence: this.tools.offSite }) : undefined;
        a.error = signIn?.message ?? `Agent stopped: ${ctx.policyBlocks.length} tool calls were refused by the guardrails (e.g. ${ctx.policyBlocks[0]}). The run was steered outside its permitted scope.`;
        a.stopped = true;
        break;
      }
    }
    return acted;
  }

  /**
   * Settles the attempt's verdict (an interruption, the model's verdict against its step verdicts, the verified-steps
   * check), leaves the browser clean, and saves the trace and the standalone recording.
   */
  private async finishAttempt(a: Attempt, startedAt: Date, usage: CaseUsage): Promise<AttemptResult> {
    const { tc, signal, ctx } = a;
    const { steps, artifacts, learnings, data, recording } = ctx;
    this.tools.opened.stop();
    let outcome = a.outcome;
    let overallError = a.error;
    // Ctrl+C also reaches the browser, so whatever this attempt reported cannot be trusted as a verdict.
    const interrupted = Boolean(signal?.aborted);
    if (interrupted) {
      outcome = 'blocked';
      overallError = INTERRUPTED_MESSAGE;
    }

    // A run limit ended the attempt in the middle of a step: say which, since F&O may already have saved what it did.
    if (a.stopped && !a.modelVerdict && !interrupted && overallError && ctx.browser.changed) {
      const open = recordingStep(recording, tc, steps);
      if (open !== undefined && !steps.some((s) => s.index === open)) {
        overallError = `${overallError} Step ${open} was in progress and has no verdict; what it did in F&O may have been saved.`;
      }
    }

    // The model's failed, blocked or skipped verdict must agree with its step verdicts: "failed" means a step failed.
    if (a.modelVerdict && !interrupted && (outcome === 'failed' || outcome === 'blocked' || (outcome === 'skipped' && !this.cfg.AGENT_DRY_RUN))) {
      const rolled = rollupOutcome(outcome, steps, overallError);
      if (rolled.outcome !== outcome) {
        outcome = rolled.outcome;
        overallError = rolled.errorMessage ? this.clean(rolled.errorMessage, LIMITS.error) : overallError;
      }
    }

    if ((outcome === 'failed' || outcome === 'blocked') && !overallError) {
      const bad = steps.find((s) => s.status === 'failed' || s.status === 'blocked');
      overallError = bad
        ? this.clean(`Step ${bad.index} ${bad.status}: ${bad.errorMessage ?? bad.observed ?? 'no details were reported'}`, LIMITS.error)
        : 'The model ended the test without a reason.';
    }

    if (outcome === 'passed' && !this.cfg.AGENT_DRY_RUN) {
      const verdict = verifiedCaseVerdict(tc, steps);
      outcome = verdict.outcome;
      overallError = verdict.errorMessage;
    }

    // A case that stopped partway through a form must not leave its half-made record to be saved later.
    if (ctx.browser.changed && outcome !== 'passed' && !signal?.aborted && this.cfg.AGENT_DISCARD_UNSAVED !== false && !this.cfg.AGENT_DRY_RUN) {
      await this.discardUnsaved(signal);
      // The clean-up may bring back a form behind: the next case starts on it, but does not open it.
      await this.noteForms(signal);
    }

    if (!signal?.aborted) await this.savePages();

    const trace = this.trace;
    this.trace = undefined;
    if (trace?.state === 'unsafe') {
      // Tracing could not be stopped for a sign-in. The files are deleted whether or not it stops now, and also when
      // the run was stopped.
      if (!signal?.aborted) {
        await this.tools.call('playwright', 'browser_stop_tracing', {}, this.cfg.AGENT_TOOL_TIMEOUT_MS, signal).catch(() => undefined);
      }
      await discardTrace(this.cfg, trace.before).catch((e: Error) => console.warn(`[agent] could not delete the Playwright trace: ${e.message}`));
    } else if (trace && !signal?.aborted) {
      try {
        // Paused for a sign-in that never finished: nothing is being traced, and what was written is already gone.
        if (trace.state !== 'paused') await this.tools.call('playwright', 'browser_stop_tracing', {}, this.cfg.AGENT_TOOL_TIMEOUT_MS, signal);
        artifacts.push(...(await withCancellation(signal, () => finishTrace(this.cfg, trace.before, outcome))));
      } catch (e) {
        console.warn(`[agent] could not finish the Playwright trace: ${(e as Error).message}`);
      }
    }

    const finishedAt = new Date();
    if (signal?.aborted) {
      outcome = 'blocked';
      overallError = INTERRUPTED_MESSAGE;
    }
    const runState: RunState = outcome === 'failed' ? 'failed' : outcome === 'blocked' ? 'blocked' : 'completed';
    let generated: { specFile: string; dataFile: string } | undefined;
    if (!interrupted && !this.cfg.AGENT_DRY_RUN && this.cfg.AGENT_RECORD_TESTS !== false && (recording.setup.length || recording.steps.some((s) => s.code.length))) {
      try {
        generated = this.recordings.save(tc, recording, data, outcome, overallError ?? learnings.at(-1) ?? `Recording finished ${outcome}.`, this.tools.opened.list());
        if (generated) artifacts.push(generated.specFile, generated.dataFile);
      } catch (e) {
        console.warn(`[agent] could not save the standalone Playwright recording: ${redactSecrets(this.cfg, (e as Error).message).slice(0, 300)}`);
      }
    }
    return {
      outcome,
      runState,
      startedAt: startedAt.toISOString(),
      finishedAt: finishedAt.toISOString(),
      durationMs: finishedAt.getTime() - startedAt.getTime(),
      steps,
      artifacts,
      errorMessage: overallError,
      learnings,
      policyBlocks: ctx.policyBlocks,
      timeouts: ctx.timeouts,
      data,
      ...(generated ?? {}),
      // Only values from a case that passed are worth saving: only then is it known that they worked.
      ...(outcome === 'passed' && ctx.fill.values.size ? { suggestedParameters: [...ctx.fill.values].map(([name, v]) => ({ name, ...v })) } : {}),
      usage,
      ...(signal?.aborted ? { interrupted: true } : {}),
    };
  }

  private async dispatch(
    call: LlmToolCall,
    ctx: DispatchContext,
    opts: { noHint?: boolean; noDismiss?: boolean } = {},
  ): Promise<DispatchResult> {
    ctx.signal?.throwIfAborted();
    const args: Record<string, unknown> =
      call.arguments && typeof call.arguments === 'object' && !Array.isArray(call.arguments) ? call.arguments : {};
    const fail = (error: string): DispatchResult => ({ content: JSON.stringify({ error }), errored: true });

    if (call.name === 'begin_step') {
      const index = typeof args.index === 'string' && /^\d+$/.test(args.index) ? Number(args.index) : args.index;
      if (typeof index !== 'number' || !beginRecordingStep(ctx.recording, ctx.tc, index)) return fail(`Invalid step index ${JSON.stringify(index)}. Use one of: ${ctx.tc.steps.map((s) => s.index).join(', ')}.`);
      return { content: JSON.stringify({ ok: true, recordingStep: index }) };
    }
    if (call.name === 'capture_value') return this.captureValue(args, ctx);
    if (call.name === 'report_step') return reportStep(args, ctx, this.clean.bind(this));
    if (call.name === 'report_steps') return reportSteps(args, ctx, this.clean.bind(this));
    if (call.name === 'record_value') {
      const key = typeof args.key === 'string' ? args.key.trim() : '';
      const value = typeof args.value === 'string' ? args.value : '';
      if (!key || !value) return fail('Both `key` and `value` are required, as non-empty strings. Nothing was recorded.');
      if (!(key in ctx.data) && Object.keys(ctx.data).length >= MAX_DATA_KEYS) return fail(`At most ${MAX_DATA_KEYS} values can be recorded per run. Nothing was recorded.`);
      ctx.data[this.clean(key, LIMITS.dataKey)] = this.clean(value, LIMITS.dataValue);
      return { content: JSON.stringify({ ok: true, recorded: key }) };
    }
    if (call.name === 'recall_values') {
      return { content: JSON.stringify(ctx.data) };
    }
    if (call.name === CREDENTIAL_TOOL_NAME) return this.enterCredential(args, ctx);
    if (call.name === OPEN_MENU_ITEM_TOOL_NAME) return this.openMenuItem(call, args, ctx);
    if (call.name === ODATA_TOOL_NAME) return this.odataQuery(args, ctx);
    if (call.name === RECORD_PARAMETER_TOOL_NAME) return this.recordParameter(args, ctx);
    if (call.name === PAGE_NOTE_TOOL_NAME) return this.savePageNote(args, ctx);
    if (call.name === 'finish_test') return finishTest(args, ctx, this.clean.bind(this));

    return this.callTool(call, args, ctx, opts);
  }

  /**
   * An MCP tool call (browser or F&O data): checks it against the guardrails, then runs it. A bare browser tool name
   * from a weak model is mapped to its playwright__ name.
   */
  private async callTool(call: LlmToolCall, args: Record<string, unknown>, ctx: DispatchContext, opts: { noHint?: boolean; noDismiss?: boolean }): Promise<DispatchResult> {
    const fail = (error: string): DispatchResult => ({ content: JSON.stringify({ error }), errored: true });
    // Weak models sometimes omit the `playwright__` prefix; map a bare allowlisted browser tool name.
    let callName = call.name;
    if (!callName.includes('__') && this.mcpServers.includes('playwright') && this.guardrails.isToolAllowed('playwright', callName)) {
      callName = `playwright__${callName}`;
    }
    const idx = callName.indexOf('__');
    if (idx < 0) return fail(`Unknown tool: ${call.name}`);
    const server = callName.slice(0, idx);
    const toolName = callName.slice(idx + 2);
    if (server === 'playwright' && toolName === 'browser_navigate' && typeof args.url === 'string') {
      const again = ctx.guard.previouslyFailed(args.url);
      if (again) {
        return {
          content: JSON.stringify({ error: `${again}. Do not look for another route to it. Report the step as blocked with cause "not_found" and continue with the next step that does not depend on it, or call finish_test.` }),
          errored: true,
        };
      }
    }
    let denied = this.guardrails.checkCall(server, toolName, args, ctx.tc.legalEntity);
    if (!denied && server === 'playwright') {
      try {
        denied = await this.destructiveCall(toolName, args, ctx);
      } catch (e) {
        if (!(e instanceof UncheckedTarget)) throw e;
        return fail(this.clean(e.message, LIMITS.error));
      }
    }
    if (denied) return this.refuseCall(call.name, denied, ctx);
    return this.runTool(call, server, toolName, args, ctx, opts);
  }

  /** Notes a call the policy refuses, and tells the model. */
  private refuseCall(name: string, denied: string, ctx: DispatchContext): DispatchResult {
    const note = this.clean(`${name}: ${denied}`, LIMITS.blockNote);
    ctx.policyBlocks.push(note);
    console.warn(`[guardrail] blocked ${note}`);
    return {
      content: JSON.stringify({
        error: `Blocked by policy: ${this.clean(denied, LIMITS.error)}. Retrying will not help; use a permitted approach or mark the step BLOCKED.`,
      }),
      policyBlocked: true,
    };
  }

  /**
   * Why a browser call may not run because it looks destructive on the page, or would hand work to another user, unless
   * the run (or, for the second, the step) asks for that.
   * Throws UncheckedTarget when the browser could not say what the call would press: that is a failed call, which can
   * be put right (a mistyped selector), and not one the policy refuses.
   */
  private async destructiveCall(toolName: string, args: Record<string, unknown>, ctx: DispatchContext): Promise<string | undefined> {
    const active = ctx.tc.steps.find((s) => s.index === recordingStep(ctx.recording, ctx.tc, ctx.steps));
    const refused = { destructive: !ctx.guard.allowDestructive, reassign: !asksToReassign(active?.action ?? '') };
    if (!refused.destructive && !refused.reassign) return undefined;
    let unread = '';
    const look = async (target?: string): Promise<{ text: string; isError: boolean }> => {
      try {
        const res = await this.tools.call('playwright', 'browser_snapshot', target ? { target } : {}, this.cfg.AGENT_TOOL_TIMEOUT_MS, ctx.signal);
        const text = responseText(res.content);
        if (res.isError) unread = text;
        return { text, isError: res.isError };
      } catch (e) {
        ctx.signal?.throwIfAborted();
        unread = (e as Error).message;
        return { text: unread, isError: true };
      }
    };
    // A diagnostic sends no action to the page, so there is nothing to look up.
    const why = await this.tools.destructive.check(toolName, args, this.cfg.AGENT_DRY_RUN ? undefined : look, refused);
    if (!why) return undefined;
    if (this.tools.offSite) return `${this.tools.refusalReason}. Go back to F&O with browser_navigate, browser_navigate_back or browser_tabs`;
    if (why === UNREADABLE && unread) throw new UncheckedTarget(`Nothing was done: ${UNREADABLE}. The browser said: ${unread}`);
    if (why.endsWith(HANDS_OVER) && this.cfg.AGENT_REASSIGN_APPROVALS) {
      // A replay runs saved code without this check, also in a run that does not take over approvals: leave the step to the agent.
      if (this.cfg.AGENT_RECORD_TESTS !== false && !this.cfg.AGENT_DRY_RUN) recordGap(ctx.recording, ctx.tc, ctx.steps);
      return undefined;
    }
    if (why.endsWith(HANDS_OVER)) return `${why}; reassigning work is off (set AGENT_REASSIGN_APPROVALS=true to allow it)`;
    return `${why}; destructive actions are off (set AGENT_ALLOW_DESTRUCTIVE=true to allow them)`;
  }

  /** Runs an allowed MCP tool call, waits for F&O where needed, and shapes what the model is shown. */
  private async runTool(call: LlmToolCall, server: string, toolName: string, args: Record<string, unknown>, ctx: DispatchContext, opts: { noHint?: boolean; noDismiss?: boolean }): Promise<DispatchResult> {
    try {
      if (this.cfg.AGENT_DRY_RUN && server === 'playwright' && isMutatingBrowserTool(toolName)) {
        return { content: JSON.stringify({ dryRun: true, note: `Skipped mutating browser tool ${toolName}` }) };
      }
      const fno = server === 'playwright';
      const autoWait = fno && this.cfg.AGENT_FNO_AUTO_WAIT !== false;
      // Before the call: one that errors or times out may still have filled part of a form.
      if (fno && isMutatingBrowserTool(toolName)) ctx.browser.changed = ctx.browser.acted = true;
      else if (fno && PAGE_CHANGING_TOOLS.has(toolName)) ctx.browser.acted = false;
      if (fno && (isMutatingBrowserTool(toolName) || PAGE_CHANGING_TOOLS.has(toolName))) this.pageChanged(ctx);
      if (fno && toolName === 'browser_verify_value' && (await this.pointsAtHidden(args.target, ctx.signal))) {
        return {
          content: JSON.stringify({ error: 'Nothing was compared: the control this target points at is not visible, so it is not on the open form. A page behind the open form can hold a control with the same name. Use the ref of the control in a fresh browser_snapshot.' }),
          errored: true,
        };
      }
      const { res, text: first, denied } = await this.callWithRetries(server, toolName, args, ctx, fno, autoWait);
      if (denied) return this.refuseCall(call.name, denied, ctx);
      if (fno && this.tools.offSite) {
        ctx.page.key = undefined;
        const note = this.clean(`${call.name}: ${this.tools.refusalReason}`, LIMITS.blockNote);
        ctx.policyBlocks.push(note);
        console.warn(`[guardrail] blocked ${note}`);
        if (RECORDABLE_BROWSER_TOOLS.has(toolName) && this.cfg.AGENT_RECORD_TESTS !== false) recordGap(ctx.recording, ctx.tc, ctx.steps);
        return { content: JSON.stringify({ error: `Blocked by policy: ${first}` }), policyBlocked: true };
      }
      let text = first;
      // Read before a sign-in replaces the text: a navigation that landed on the Microsoft sign-in is still the step's
      // navigation, and replay (with a saved session) needs it.
      const ranCode = fno && !res.isError ? extractPlaywrightCode(text) : [];
      if (fno && !res.isError) {
        const signedIn = await this.signInIfAsked(text, ctx);
        if (signedIn !== undefined) text = signedIn;
        await this.resumeTraceAfterSignIn(pageUrls(text), ctx.signal);
      }
      if (autoWait && !res.isError && FNO_SETTLE_TOOLS.has(toolName)) await this.waitForFno(ctx.signal);
      // A page load leaves F&O on its splash for a while: wait it out here rather than leave the model to
      // spend turns on waits and snapshots, or navigate again because the page looks stuck.
      const loaded = autoWait && !res.isError && toolName !== 'browser_wait_for' ? await this.waitPastSplash(text, ctx.signal) : undefined;
      ctx.signal?.throwIfAborted();
      if (fno && RECORDABLE_BROWSER_TOOLS.has(toolName) && !res.isError && !this.cfg.AGENT_DRY_RUN && this.cfg.AGENT_RECORD_TESTS !== false) {
        // Replayed later, an earlier case's value would open the record of that run, and a position in a list whatever
        // record is there by then: leave the step to the agent.
        const borrowed = ctx.tc.priorValues?.some((v) => !v.named && ranCode.some((line) => usesValue(line, v.value) || picksByPosition(line)));
        if (borrowed) recordGap(ctx.recording, ctx.tc, ctx.steps);
        else appendRecording(ctx.recording, ctx.tc, ctx.steps, ranCode);
      }
      if (fno && !res.isError) this.rememberRefs(loaded || text);
      const captured = await this.captureBinaryContent(res.content, ctx.artifactsDir);
      ctx.signal?.throwIfAborted();
      ctx.artifacts.push(...captured);
      // When the page finished loading, the first snapshot only shows the splash: the loaded one below replaces it.
      const shown = loaded ? withoutSnapshot(text) : text;
      let content = redactSecrets(this.cfg, fno && this.cfg.AGENT_SLIM_SNAPSHOTS !== false ? slimSnapshot(shown) : shown);
      if (loaded) {
        content += `\n\nThe page then finished loading:\n${redactSecrets(this.cfg, this.cfg.AGENT_SLIM_SNAPSHOTS !== false ? slimSnapshot(loaded) : loaded)}`;
      } else if (loaded === null) {
        content += `\n\nThe page was still on the F&O loading screen after ${Math.round((this.cfg.AGENT_NAV_TIMEOUT_MS ?? 60000) / 1000)}s, also after one reload.`;
      }
      if (isBrowserScreenshot(toolName) && !res.isError) content += `\n\n${SCREENSHOT_NOTE}`;
      if (fno) {
        const problem = consentAsked(loaded || text) ?? detectAuthProblem(loaded || text);
        const authStop = problem && ctx.guard.authStop(problem);
        if (authStop) return { content, errored: true, stop: authStop };
        if (toolName === 'browser_navigate' && typeof args.url === 'string' && detectUnreachable(text, Boolean(res.isError))) {
          const stop = ctx.guard.recordUnreachable(args.url, res.isError ? this.clean(mcpErrorText(res.content), 120) : 'the page reported it was not found');
          return {
            content: JSON.stringify({
              error: `${args.url} could not be opened. Do not retry it or look for another route. Report the step as blocked with cause "not_found" and continue with the next step that does not depend on it, or call finish_test.`,
            }),
            errored: true,
            stop,
          };
        }
      }
      if (!res.isError && (fno || isDataQuery(call.name))) {
        this.sawPage(ctx, fno ? readable(toolName, args, shown) : shown);
        if (loaded) this.sawPage(ctx, readable('browser_snapshot', {}, loaded));
      }
      if (fno && !res.isError) {
        this.learnFromResult(toolName, args, text, ctx);
        if (loaded) this.learnFromResult('browser_snapshot', {}, loaded, ctx);
        const closed = opts.noDismiss ? undefined : await this.dismissMismatchedDialog(loaded || text, ctx);
        if (closed) {
          const after = this.cfg.AGENT_SLIM_SNAPSHOTS !== false ? slimSnapshot(closed.snapshot) : closed.snapshot;
          content += `\n\n${redactSecrets(this.cfg, `${closed.note}\n${after}`)}`;
        }
        const hint = opts.noHint ? undefined : this.takeHint(ctx);
        if (hint) content += `\n\n${redactSecrets(this.cfg, hint)}`;
        const takeOver = opts.noHint ? undefined : this.takeOverNote(loaded || text, ctx);
        if (takeOver) content += `\n\n${takeOver}`;
      }
      // F&O's MCP data tools are a convenience: their errors never count toward the run's consecutive-error limit.
      if (!res.isError && isDataQuery(call.name)) {
        const noted = this.attachMatchingRow(content, ctx, call.name, args);
        return { content: noted.content, ...(noted.recorded ? { recorded: noted.recorded } : {}) };
      }
      return { content, ...(res.isError && server !== 'd365' ? { errored: true } : {}) };
    } catch (e) {
      ctx.signal?.throwIfAborted();
      if (server === 'd365') {
        return { content: redactSecrets(this.cfg, JSON.stringify({ error: `The F&O MCP server did not answer: ${(e as Error).message}. Use ${ODATA_TOOL_NAME} or the browser instead.` })) };
      }
      if (isTimeoutError(e)) {
        const ms = this.tools.timeoutMs(toolName, args);
        const note = this.clean(`${call.name} exceeded ${Math.round(ms / 1000)}s`, LIMITS.blockNote);
        ctx.timeouts.push(note);
        return {
          errored: true,
          content: JSON.stringify({
            error: `${call.name} timed out after ${Math.round(ms / 1000)}s. The page may still be loading or a dialog may be open: take a fresh browser_snapshot before retrying.`,
          }),
        };
      }
      return { content: redactSecrets(this.cfg, JSON.stringify({ error: (e as Error).message })), errored: true };
    }
  }

  /**
   * Whether a locator resolves to a control that is in the page but not shown. F&O keeps the forms behind the open one
   * loaded, and the browser compares the value of a hidden control as readily as a visible one.
   */
  private async pointsAtHidden(target: unknown, signal?: AbortSignal): Promise<boolean> {
    if (this.cfg.AGENT_DRY_RUN || typeof target !== 'string' || !target.trim() || isSnapshotRef(target)) return false;
    const timeout = this.cfg.AGENT_TOOL_TIMEOUT_MS ?? 60000;
    const shown = await this.tools.call('playwright', 'browser_snapshot', { target }, timeout, signal);
    // Reading a target alone leaves the browser without the refs of the rest of the page: read it all again.
    await this.tools.call('playwright', 'browser_snapshot', {}, timeout, signal);
    return !shown.isError && /```yaml\s*```/.test(responseText(shown.content));
  }

  /**
   * Makes the MCP call, and retries the cases that are safe to retry once on F&O: a snapshot ref the form re-rendered
   * (done on the same control), a locator on a form still loading (after waiting), and a find for a caption this
   * environment words the UK way.
   */
  private async callWithRetries(server: string, toolName: string, args: Record<string, unknown>, ctx: DispatchContext, fno: boolean, autoWait: boolean): Promise<{ res: Awaited<ReturnType<ToolDispatcher['call']>>; text: string; denied?: string }> {
  let res = await this.tools.call(server, toolName, args, this.tools.timeoutMs(toolName, args), ctx.signal);
  let text = responseText(res.content);
  // F&O re-renders a dialog's controls as it settles, so a ref from the snapshot the agent just read can be gone.
  // Find the same control (role and name) in a fresh snapshot and do the action on it once.
  const refKey = typeof args.target === 'string' ? 'target' : typeof args.ref === 'string' ? 'ref' : undefined;
  const staleRef = fno && refKey && isSnapshotRef(String(args[refKey])) && res.isError && /not found in the current page snapshot/i.test(text) ? String(args[refKey]) : undefined;
  const label = staleRef ? this.seenRefs.get(staleRef) : undefined;
  if (staleRef && label && refKey) {
    const fresh = refFor(await this.snapshotText(ctx, this.cfg.AGENT_TOOL_TIMEOUT_MS ?? 60000), label);
    if (fresh) {
      const denied = await this.destructiveCall(toolName, { ...args, [refKey]: fresh }, ctx);
      if (denied) return { res, text, denied };
      res = await this.tools.call(server, toolName, { ...args, [refKey]: fresh }, this.tools.timeoutMs(toolName, args), ctx.signal);
      text = responseText(res.content);
      if (!res.isError) text = `Ref ${staleRef} had been re-rendered; did this on ${fresh}, the same ${label}.\n${text}`;
    }
  }
  // A locator target is resolved at once, without waiting, so it misses controls of a form that is still
  // loading. Nothing was done in that case, so waiting for F&O and trying once more is safe.
  const locatorTarget = fno && typeof args.target === 'string' && !isSnapshotRef(args.target) ? args.target : undefined;
  if (res.isError && locatorTarget && isMissingTarget(text)) {
    if (autoWait) {
      await this.waitForFno(ctx.signal);
      // The control was not there to be checked before.
      const denied = await this.destructiveCall(toolName, args, ctx);
      if (denied) return { res, text, denied };
      res = await this.tools.call(server, toolName, args, this.tools.timeoutMs(toolName, args), ctx.signal);
      text = responseText(res.content);
    }
    if (res.isError && ctx.page.key) this.pageMap?.failControl(ctx.page.key, locatorTarget);
  }
  // The step says Vendor where this environment says Supplier: look for the UK caption too, in the same call.
  if (fno && !res.isError && toolName === 'browser_find' && typeof args.text === 'string' && /No matches found/i.test(text)) {
    const uk = ukWording(args.text);
    if (uk !== args.text) {
      const again = await this.tools.call(server, toolName, { ...args, text: uk }, this.tools.timeoutMs(toolName, args), ctx.signal);
      const found = responseText(again.content);
      if (!again.isError && !/No matches found/i.test(found)) text = `No match for "${args.text}". This environment says "${uk}":\n${found}`;
    }
  }
    return { res, text };
  }

  /** Keeps what the page or the data showed, as the AI was shown it, for checking the step it verifies next. */
  private sawPage(ctx: DispatchContext, text: string): void {
    const step = recordingStep(ctx.recording, ctx.tc, ctx.steps);
    const title = formCaption(pageInfo(text)?.title);
    const pages = pathPages(ctx.tc.steps.find((s) => s.index === step)?.action ?? '');
    if (step !== undefined && title && pages.length) {
      const before = ctx.verdicts.pages.get(step);
      const reached = before?.reached || pages.some((p) => titleNamesPage(title, p));
      ctx.verdicts.pages.set(step, { ...before, reached, title: this.clean(title, 120), asked: pages.join('" or "') });
    }
    ctx.evidence?.read(recordingStep(ctx.recording, ctx.tc, ctx.steps), redactSecrets(this.cfg, text));
  }

  /** An action was sent to the page: what the step in progress read before it is out of date. */
  private pageChanged(ctx: DispatchContext): void {
    ctx.evidence?.changed(recordingStep(ctx.recording, ctx.tc, ctx.steps));
  }

  /** Types the configured user name or password into the sign-in page through the trusted run-code tool. */
  private async enterCredential(args: Record<string, unknown>, ctx: DispatchContext): Promise<DispatchResult> {
    const fail = (error: string): DispatchResult => ({ content: JSON.stringify({ error }), errored: true });
    const field = String(args.field);
    const secret = credentialFor(this.cfg, args.field);
    if (!secret) {
      return {
        content: JSON.stringify({
          error: `No value configured for ${field}: set D365_USERNAME / D365_PASSWORD in .env. Mark the step BLOCKED.`,
        }),
      };
    }
    if (this.cfg.AGENT_DRY_RUN) return { content: JSON.stringify({ dryRun: true, note: 'Skipped credential entry' }) };
    const runCode = trustedRunCodeTool(this.toolCache.get('playwright'));
    if (!this.mcpServers.includes('playwright') || !runCode) {
      return fail('Credential entry refused: this browser does not support trusted authentication checks. Sign in with a saved browser session.');
    }
    try {
      if (!(await this.pauseTraceForSignIn(ctx.signal))) {
        return fail(`Credential entry refused: ${TRACE_NOT_PAUSED} Mark the step BLOCKED.`);
      }
      const res = await this.tools.call(
        'playwright',
        runCode,
        { code: credentialEntryCode(field as 'username' | 'password', secret, args.submit === true, signInReturnHosts(this.cfg)) },
        this.cfg.AGENT_TOOL_TIMEOUT_MS,
        ctx.signal,
      );
      const body = res.isError
        ? { error: 'The credential was configured, but typing it failed: the live page did not show a supported Microsoft sign-in field for it. Take a fresh browser_snapshot to see the page.' }
        : { ok: true, entered: args.field };
      return { content: redactSecrets(this.cfg, JSON.stringify(body)) };
    } catch (e) {
      ctx.signal?.throwIfAborted();
      return { content: redactSecrets(this.cfg, JSON.stringify({ error: `Typing the credential failed: ${isTimeoutError(e) ? 'the browser did not answer in time' : 'the browser call did not complete'}.` })) };
    }
  }

  /** Saves a reusable note about the open F&O form, shown the next time a test opens it. */
  private async savePageNote(args: Record<string, unknown>, ctx: DispatchContext): Promise<DispatchResult> {
    const fail = (error: string): DispatchResult => ({ content: JSON.stringify({ error }), errored: true });
    if (!this.pageMap) return fail('Page learning is off (AGENT_LEARN_PAGES=false). Nothing was saved.');
    if (!ctx.page.key) return fail('No F&O form is open yet. Open the form first, then save the note.');
    const note = typeof args.note === 'string' ? this.clean(args.note, 200) : '';
    if (!note.trim()) return fail('Give the note text. Nothing was saved.');
    this.pageMap.addNote(ctx.page.key, note);
    await this.savePages();
    ctx.signal?.throwIfAborted();
    return { content: JSON.stringify({ ok: true, savedFor: ctx.page.key }) };
  }

  /** Reads only an app-constructed D365 locator expression through the hidden trusted code tool. */
  private async captureValue(args: Record<string, unknown>, ctx: DispatchContext): Promise<DispatchResult> {
    const fail = (error: string): DispatchResult => ({ content: JSON.stringify({ error }), errored: true });
    if ('expression' in args || 'code' in args || 'javascript' in args) return fail('capture_value does not accept JavaScript or expressions. Pass only name, control and mode.');
    const problem = validCaptureRequest(args.name, args.control, args.mode);
    if (problem) return fail(problem);
    if (this.cfg.AGENT_DRY_RUN) return { content: JSON.stringify({ dryRun: true, note: 'Skipped dynamic value capture' }) };
    if (!this.cfg.D365_BASE_URL) return fail('Dynamic capture requires the configured D365 URL.');
    const runCode = trustedRunCodeTool(this.toolCache.get('playwright'));
    if (!this.mcpServers.includes('playwright') || !runCode) {
      return fail('Dynamic capture is unavailable: the browser does not expose the trusted internal read operation. Record the visible value with record_value instead, if it is not secret.');
    }
    const name = args.name as string;
    const control = args.control as string;
    const mode = args.mode as 'value' | 'text';
    if (!(name in ctx.data) && Object.keys(ctx.data).length >= MAX_DATA_KEYS) return fail(`At most ${MAX_DATA_KEYS} values can be recorded per run. Nothing was captured.`);
    try {
      const res = await this.tools.call('playwright', runCode, { code: captureToolCode(control, mode, this.cfg.D365_BASE_URL) }, this.cfg.AGENT_TOOL_TIMEOUT_MS, ctx.signal);
      if (res.isError) return { content: redactSecrets(this.cfg, JSON.stringify({ error: `The value could not be read: ${mcpErrorText(res.content)}` })), errored: true };
      const text = responseText(res.content);
      const block = /###\s*Result\s*\n([\s\S]*?)(?=\n###|\s*$)/.exec(text)?.[1].trim() ?? '';
      let raw = block;
      if (block) {
        try { raw = String(JSON.parse(block)); } catch { raw = block.replace(/^"|"$/g, ''); }
      }
      const value = this.clean(raw, LIMITS.dataValue);
      if (!value.trim()) return fail('The control returned an empty value. Nothing was captured.');
      if (value.includes('***')) return fail('The value looks secret-shaped and was not stored or added to the recording.');
      ctx.data[name] = value;
      this.sawPage(ctx, value);
      const step = recordingStep(ctx.recording, ctx.tc, ctx.steps) ?? -1;
      const at = step < 0 ? ctx.recording.setup.length : (ctx.recording.steps.find((s) => s.index === step)?.code.length ?? 0);
      ctx.recording.vars.push({ name, value, expression: captureExpression(control, mode), step, at });
      return { content: JSON.stringify({ ok: true, captured: name, value }) };
    } catch (e) {
      ctx.signal?.throwIfAborted();
      return { content: redactSecrets(this.cfg, JSON.stringify({ error: `The value could not be read: ${(e as Error).message}` })), errored: true };
    }
  }

  /**
   * One read-only OData query against the configured F&O address. A problem with the sign-in or the query is reported
   * to the model without counting as a failing tool call, so a missing data-access sign-in never stops a run: the
   * agent carries on in the browser.
   */
  private async odataQuery(args: Record<string, unknown>, ctx: DispatchContext): Promise<DispatchResult> {
    if (!this.odataEnabled()) return { content: JSON.stringify({ error: 'Reading F&O data over OData is off. Use the browser.' }), errored: true };
    const text = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v : undefined);
    const company = text(args.company)?.trim();
    // Same rule as for page links: a case stays inside its legal entity.
    const own = ctx.tc.legalEntity ?? this.cfg.D365_COMPANY;
    if (company && own && company.toLowerCase() !== own.toLowerCase()) {
      const note = this.clean(`${ODATA_TOOL_NAME}: company ${company} is not the test's legal entity ${own}`, LIMITS.blockNote);
      ctx.policyBlocks.push(note);
      console.warn(`[guardrail] blocked ${note}`);
      return { content: JSON.stringify({ error: `Blocked by policy: company ${company} is not this test's legal entity (${own}). Retrying will not help.` }), policyBlocked: true };
    }
    try {
      this.odata ??= new ODataClient(this.cfg);
      const top = args.top === undefined ? undefined : Number(args.top);
      const lookupStart = Date.now();
      const result = await this.odata.query({ entity: String(args.entity ?? ''), select: text(args.select), filter: text(args.filter), orderby: text(args.orderby), top, company }, ctx.signal).finally(() => { this.tools.metrics.lookupMs += Date.now() - lookupStart; });
      const answer = redactSecrets(this.cfg, JSON.stringify(result));
      this.sawPage(ctx, JSON.stringify(result.rows));
      // Remembered so a value the agent later records can be told apart: found in F&O, or chosen another way.
      ctx.fill.seen.push(answer);
      if (ctx.fill.seen.length > 40) ctx.fill.seen.shift();
      const noted = this.attachMatchingRow(answer, ctx, ODATA_TOOL_NAME, args);
      return { content: noted.content, ...(noted.recorded ? { recorded: noted.recorded } : {}) };
    } catch (e) {
      ctx.signal?.throwIfAborted();
      const usable = e instanceof ODataSignInError;
      return {
        content: redactSecrets(this.cfg, JSON.stringify({ error: `${(e as Error).message}${usable ? ' If data access is not available, check the page in the browser instead.' : ''}` })),
        ...(usable ? {} : { errored: true }),
      };
    }
  }

  /**
   * Saves the value the agent chose for a parameter the case leaves unset. Only a parameter that is still unfilled
   * in the steps can be recorded: that is what could later be suggested for the test case's parameter values.
   */
  private recordParameter(args: Record<string, unknown>, ctx: DispatchContext): DispatchResult {
    const fail = (error: string): DispatchResult => ({ content: JSON.stringify({ error }), errored: true });
    if (!this.fillEnabled()) return fail('Filling unset values from F&O is off. Nothing was recorded.');
    const name = typeof args.name === 'string' ? args.name.trim().replace(/^@/, '') : '';
    const value = typeof args.value === 'string' ? args.value.trim() : '';
    if (!name || !value) return fail('Both `name` and `value` are required, as non-empty strings. Nothing was recorded.');
    const open = ctx.tc.parameters?.unresolved ?? [];
    const match = open.find((n) => n.toLowerCase() === name.toLowerCase());
    if (!match) {
      // Not a failing call: the value can still be used in the step, it just has no parameter to be saved to.
      return { content: JSON.stringify({ error: `'${this.clean(name, 60)}' is not an unfilled parameter of this case${open.length ? ` (those are: ${open.map((n) => `@${n}`).join(', ')})` : ''}. Use the value in the step and mention it in \`observed\`. Nothing was recorded.` }) };
    }
    const clean = this.clean(value, LIMITS.dataValue);
    const how = typeof args.how === 'string' && args.how.trim() ? this.clean(args.how.trim(), 200) : undefined;
    const source = ctx.fill.seen.some((t) => t.toLowerCase().includes(clean.toLowerCase())) ? 'odata' : 'agent';
    ctx.fill.values.set(match, { value: clean, source, ...(how ? { how } : {}) });
    if (`@${match}` in ctx.data || Object.keys(ctx.data).length < MAX_DATA_KEYS) ctx.data[`@${match}`] = clean;
    return { content: JSON.stringify({ ok: true, recorded: `@${match}`, source }) };
  }

  /**
   * Opens a page by menu item through the normal `browser_navigate` path (so the URL and company
   * are policy-checked like any navigation), waits for F&O's busy overlay to clear, and returns a
   * fresh snapshot: one model turn instead of a navigate, a wait and a snapshot.
   */
  private async openMenuItem(
    call: LlmToolCall,
    args: Record<string, unknown>,
    ctx: DispatchContext,
  ): Promise<DispatchResult> {
    const fail = (error: string): DispatchResult => ({ content: JSON.stringify({ error }), errored: true });
    if (!this.cfg.D365_BASE_URL || !this.menuItems) return fail('No F&O URL is configured (D365_BASE_URL).');
    const page = typeof args.page === 'string' ? args.page.trim() : '';
    const raw = typeof args.menuItem === 'string' ? args.menuItem.trim() : '';
    let mi: string | undefined;
    let label = raw;
    if (raw) {
      const match = resolveMenuItem(this.menuItems, raw);
      if ('item' in match) ({ mi, label } = match.item);
      else if (isMenuItemName(raw)) mi = raw;
      else return fail(`'${this.clean(raw, 80)}' is not a menu item name (letters, digits and underscores only).`);
    } else if (page) {
      const match = resolveMenuItem(this.menuItems, page);
      if ('item' in match) ({ mi, label } = match.item);
      else {
        const options = match.candidates.map((m) => `${m.label} (${m.mi})`).join('; ');
        if (options) return fail(`'${this.clean(page, 80)}' matches several pages: ${options}. Call again with the right menuItem.`);
        return this.searchForStepWords(call, page, ctx);
      }
    } else {
      return fail('Pass `page` (caption or module path) or `menuItem` (menu item name).');
    }

    const company = ctx.tc.legalEntity ?? this.cfg.D365_COMPANY;
    const url = menuItemUrl(this.cfg.D365_BASE_URL, company, mi!);
    ctx.page.dialogSaid = undefined;
    const nav = await this.dispatch({ id: call.id, name: 'playwright__browser_navigate', arguments: { url } }, ctx, { noHint: true });
    if (nav.errored || nav.policyBlocked || nav.stop) return nav;
    // F&O says in a dialog why it could not open the page; the search below replaces the result that showed it.
    const why = (lead: string): string => (ctx.page.dialogSaid ? `${lead} F&O said: "${ctx.page.dialogSaid}"` : lead);
    try {
      await this.tools.call('playwright', 'browser_wait_for', { textGone: FNO_BUSY_TEXT }, this.cfg.AGENT_NAV_TIMEOUT_MS ?? 60000, ctx.signal);
      const snap = await this.tools.call('playwright', 'browser_snapshot', {}, this.cfg.AGENT_TOOL_TIMEOUT_MS ?? 60000, ctx.signal);
      if (!snap.isError) {
        const raw = responseText(snap.content);
        this.learnFromResult('browser_snapshot', {}, raw, ctx);
        this.rememberRefs(raw);
        if (blankPageTitle(pageInfo(raw)?.title)) return this.searchForStepWords(call, page || label, ctx, why('The page title is blank, so this is not an open.'));
        // F&O opens the dashboard for a menu item it does not have: that is not the page, so search for it instead.
        if (mi !== 'DefaultDashboard' && /^dashboard\b/i.test(pageInfo(raw)?.title ?? '')) {
          return this.searchForStepWords(call, page || label, ctx, why(`There is no menu item ${mi} (F&O opened the dashboard).`));
        }
        this.sawPage(ctx, readable('browser_snapshot', {}, raw));
        const closed = await this.dismissMismatchedDialog(raw, ctx);
        const seen = closed?.snapshot ?? raw;
        const body = this.cfg.AGENT_SLIM_SNAPSHOTS !== false ? slimSnapshot(seen) : seen;
        const preface = closed ? `${closed.note}\n` : ctx.page.dialogSaid ? `${why('Closed a dialog that came with the page.')}\n` : '';
        const hint = this.takeHint(ctx);
        return { content: redactSecrets(this.cfg, `${this.openedPageNote(label, mi!, company, page || raw || label, seen, ctx)}\n${preface}${body}${hint ? `\n\n${hint}` : ''}`) };
      }
    } catch {
      ctx.signal?.throwIfAborted();
      // The navigation result below still carries a snapshot; the model can wait and snapshot itself.
    }
    if (blankPageTitle(pageInfo(nav.content)?.title)) return this.searchForStepWords(call, page || label, ctx, why('The page title is blank, so this is not an open.'));
    const hint = this.takeHint(ctx);
    return { ...nav, content: `${this.openedPageNote(label, mi!, company, page || raw || label, nav.content, ctx)}\n${nav.content}${hint ? `\n\n${hint}` : ''}` };
  }

  /**
   * No exact caption matched the known list. Type the current step's words into the navigation search
   * and return that search. This does not decide the page is missing.
   */
  private async searchForStepWords(
    call: LlmToolCall,
    page: string,
    ctx: DispatchContext,
    lead = '',
  ): Promise<DispatchResult> {
    const active = ctx.tc.steps.find((s) => s.index === recordingStep(ctx.recording, ctx.tc, ctx.steps));
    const words = stepSearchWords(active?.action ?? '', page, active && ctx.verdicts.pages.get(active.index)?.reached);
    const guide = active ? stepActionLine(active.action) : '';
    const timeout = this.cfg.AGENT_TOOL_TIMEOUT_MS ?? 60000;
    this.pageChanged(ctx);
    const note = (detail: string, body = ''): DispatchResult => {
      this.sawPage(ctx, readable('browser_snapshot', {}, body));
      return { content: redactSecrets(this.cfg, `${lead ? `${lead} ` : ''}No exact caption match. ${detail}${guide ? ` ${guide}` : ''}${body ? `\n${body}` : ''}`) };
    };
    try {
      let snap = await this.snapshotText(ctx, timeout);
      if (!this.onFnoHost(snap) && this.cfg.D365_BASE_URL) {
        const company = ctx.tc.legalEntity ?? this.cfg.D365_COMPANY ?? '';
        const home = companyHomeUrl(this.cfg.D365_BASE_URL, company);
        const nav = await this.dispatch({ id: `${call.id}-home`, name: 'playwright__browser_navigate', arguments: { url: home } }, ctx, { noHint: true });
        if (nav.errored || nav.policyBlocked || nav.stop) return nav;
        await this.waitForFno(ctx.signal, timeout);
        snap = await this.snapshotText(ctx, timeout);
        const loaded = await this.waitPastSplash(snap, ctx.signal);
        if (typeof loaded === 'string') snap = loaded;
      } else if (isFnoLoading(snap, this.cfg.D365_BASE_URL)) {
        const loaded = await this.waitPastSplash(snap, ctx.signal);
        if (typeof loaded === 'string') snap = loaded;
      }
      let ref = navigationSearchRef(snap);
      if (!ref) {
        await this.tools.call('playwright', 'browser_press_key', { key: 'Alt+G' }, timeout, ctx.signal);
        await this.waitForFno(ctx.signal, timeout);
        snap = await this.snapshotText(ctx, timeout);
        ref = navigationSearchRef(snap);
      }
      if (!ref || !words) return note(`The navigation search is not on the page, so these words from the step were not typed: ${words}.`, snap);
      const schema = this.toolCache.get('playwright')?.find((t) => t.name === 'browser_type')?.inputSchema;
      const modulePath = stepModulePath(active?.action ?? '', words);
      let listed: { phrase: string; snap: string } | undefined;
      for (const phrase of navigationSearchPhrases(words)) {
        const typed = await this.tools.call(
          'playwright',
          'browser_type',
          browserTypeArgs(schema, { ref, element: 'Navigation search', text: phrase, submit: false }),
          timeout,
          ctx.signal,
        );
        if (typed.isError) return note('The navigation search did not take the words this step wrote.', responseText(typed.content));
        await this.waitForFno(ctx.signal, timeout);
        // F&O fills the list a moment after the typing, without its busy overlay, and shows the last search until then.
        let options: ReturnType<typeof navigationOptions> = [];
        let pick: ReturnType<typeof pickNavigationOption>;
        for (let look = 0, before = ''; look < NAV_SEARCH_LOOKS; look++) {
          if (look) await this.tools.call('playwright', 'browser_wait_for', { time: 1 }, timeout, ctx.signal);
          snap = await this.snapshotText(ctx, timeout);
          options = navigationOptions(snap);
          pick = pickNavigationOption(options, phrase, modulePath);
          const now = options.map((o) => o.text).join('\n');
          if (pick || (now === before && options.some((o) => dialogTitleHasStepWords(o.text, phrase)))) break;
          before = now;
        }
        if (pick) {
          const clicked = await this.tools.call('playwright', 'browser_click', { target: pick.ref, element: pick.text }, timeout, ctx.signal);
          if (!clicked.isError) {
            await this.waitForFno(ctx.signal, timeout);
            let opened = await this.snapshotText(ctx, timeout);
            const loaded = await this.waitPastSplash(opened, ctx.signal);
            if (typeof loaded === 'string') opened = loaded;
            this.sawPage(ctx, readable('browser_snapshot', {}, opened));
            const body = this.cfg.AGENT_SLIM_SNAPSHOTS !== false ? slimSnapshot(opened) : opened;
            const hint = this.takeHint(ctx);
            return { content: redactSecrets(this.cfg, `Opened "${pick.text}" from the navigation search.\n${body}${hint ? `\n\n${hint}` : ''}`) };
          }
        }
        if (options.length && !listed) listed = { phrase, snap };
      }
      const shown = listed ?? { phrase: words, snap };
      return note(`Searched for: ${shown.phrase}.`, this.cfg.AGENT_SLIM_SNAPSHOTS !== false ? slimSnapshot(shown.snap) : shown.snap);
    } catch (e) {
      ctx.signal?.throwIfAborted();
      return note(`The navigation search did not run: ${this.clean((e as Error).message, 200)}.`);
    }
  }

  /** Saves a query row that matches the lookup as a whole, and tells the step to continue. */
  private attachMatchingRow(
    content: string,
    ctx: DispatchContext,
    toolName: string,
    args: Record<string, unknown>,
  ): { content: string; recorded?: RecordedRow } {
    const active = ctx.tc.steps.find((s) => s.index === recordingStep(ctx.recording, ctx.tc, ctx.steps));
    const found = matchingRow(active?.action ?? '', toolName, args, content);
    if (!found) return { content };
    const key = this.clean(found.key, LIMITS.dataKey);
    const value = this.clean(found.value, LIMITS.dataValue);
    if (key && value && !(key in ctx.data) && Object.keys(ctx.data).length < MAX_DATA_KEYS) ctx.data[key] = value;
    return { content: `${content}\n\n${recordedRowNote({ ...found, key, value })}`, recorded: { ...found, key, value } };
  }

  /**
   * Closes a dialog that came up with the page and whose title does not contain the words of the current step, then
   * looks again. A dialog that does contain those words stays open, and so does one whose title the result does not
   * show. Once the agent has pressed or typed something, a dialog may be the one it asked for or F&O's answer to it,
   * so it is the agent's to read and close. One attempt; a dialog that remains is left for the step.
   */
  private async dismissMismatchedDialog(
    snapshot: string,
    ctx: DispatchContext,
  ): Promise<{ note: string; snapshot: string } | undefined> {
    if (this.cfg.AGENT_DRY_RUN || ctx.browser.acted) return undefined;
    const dialog = openDialog(snapshot);
    if (!dialog?.title) return undefined;
    // It may be closed below, before the call ends.
    await this.noteForms(ctx.signal);
    const active = ctx.tc.steps.find((s) => s.index === recordingStep(ctx.recording, ctx.tc, ctx.steps));
    const words = stepSearchWords(active?.action ?? '', '');
    if (dialogTitleHasStepWords(dialog.title, words)) return undefined;
    if (active && stepNamesDialog(dialog.title, `${active.action} ${active.expected ?? ''}`)) return undefined;
    const timeout = this.cfg.AGENT_TOOL_TIMEOUT_MS ?? 60000;
    try {
      if (dialog.closeRef) {
        const schema = this.toolCache.get('playwright')?.find((t) => t.name === 'browser_click')?.inputSchema;
        const props = ((schema as { properties?: Record<string, unknown> } | undefined)?.properties ?? {});
        const refKey = 'target' in props || !('ref' in props) ? 'target' : 'ref';
        const args: Record<string, unknown> = { [refKey]: dialog.closeRef };
        if (!schema || 'element' in props) args.element = 'Close';
        await this.tools.call('playwright', 'browser_click', args, timeout, ctx.signal);
      } else {
        await this.tools.call('playwright', 'browser_press_key', { key: 'Escape' }, timeout, ctx.signal);
      }
      this.pageChanged(ctx);
      const snapshot = await this.snapshotText(ctx, timeout);
      this.sawPage(ctx, readable('browser_snapshot', {}, snapshot));
      const said = this.clean(dialog.message, LIMITS.blockNote);
      const note = openDialog(snapshot)?.title === dialog.title
        ? 'The open dialog does not contain the words of this step. It was told to close and is still open.'
        : `Closed the open dialog. Its title does not contain the words of this step. It said: "${said}". Keep looking.`;
      ctx.page.dialogSaid = said;
      return { note, snapshot };
    } catch {
      ctx.signal?.throwIfAborted();
      return undefined;
    }
  }

  /** The current page snapshot, and what the page map can learn from it. */
  /**
   * The page is the Microsoft sign-in (the saved session expired). With a configured test account, the app signs in
   * itself: password or username, whichever the live page asks for, then "Stay signed in?" No. The model never sees
   * the values and spends no turns on it. Returns the page after signing in, or undefined when nothing was done.
   * MFA or a refused password stays on the page, and the result shows it.
   */
  private async signInIfAsked(text: string, ctx: DispatchContext): Promise<string | undefined> {
    if (this.cfg.AGENT_DRY_RUN || !onSignInPage(pageInfo(text)?.url)) return undefined;
    const username = credentialFor(this.cfg, 'username');
    const password = credentialFor(this.cfg, 'password');
    const runCode = trustedRunCodeTool(this.toolCache.get('playwright'));
    if (!username || !password || !runCode) return undefined;
    const timeout = this.cfg.AGENT_TOOL_TIMEOUT_MS ?? 60000;
    if (!(await this.pauseTraceForSignIn(ctx.signal))) {
      this.log(`did not sign in: ${TRACE_NOT_PAUSED}`);
      return undefined;
    }
    const attempt = async (code: string): Promise<boolean> => {
      try {
        return !(await this.tools.call('playwright', runCode, { code }, timeout, ctx.signal)).isError;
      } catch {
        ctx.signal?.throwIfAborted();
        return false;
      }
    };
    const returnTo = signInReturnHosts(this.cfg);
    let snap = text;
    let acted = false;
    // Three steps (username, password, stay signed in), and a page that is still loading shows no field yet.
    for (let round = 0, idle = 0; round < 8 && idle < 3 && onSignInPage(pageInfo(snap)?.url) && !consentAsked(snap) && !detectAuthProblem(snap); round++) {
      const done =
        (await attempt(credentialEntryCode('password', password, true, returnTo))) ||
        (await attempt(credentialEntryCode('username', username, true, returnTo))) ||
        (await attempt(staySignedInCode(returnTo)));
      if (done) acted = true;
      else idle += 1;
      await this.tools.call('playwright', 'browser_wait_for', { time: done ? 3 : 2 }, timeout, ctx.signal);
      snap = await this.snapshotText(ctx, timeout);
    }
    if (!acted) return undefined;
    if (onSignInPage(pageInfo(snap)?.url)) {
      this.log('the configured test account did not finish signing in; the sign-in page is still open');
      return snap;
    }
    this.log('signed in with the configured test account');
    return `Signed in with the configured test account (the saved session had expired).\n${snap}`;
  }

  private async snapshotText(ctx: DispatchContext, timeout: number): Promise<string> {
    const snap = await this.tools.call('playwright', 'browser_snapshot', {}, timeout, ctx.signal);
    const raw = responseText(snap.content);
    if (!snap.isError) {
      this.learnFromResult('browser_snapshot', {}, raw, ctx);
      this.rememberRefs(raw);
    }
    return raw;
  }

  /** Keeps what each ref of a page the model is shown stands for, so a ref F&O re-renders can be found again. */
  private rememberRefs(text: string): void {
    for (const [ref, label] of refLabels(text)) this.seenRefs.set(ref, label);
  }

  /** Whether the snapshot is already on the configured F&O host. */
  private onFnoHost(text: string): boolean {
    const base = this.cfg.D365_BASE_URL;
    const url = pageInfo(text)?.url;
    if (!base || !url) return false;
    try {
      const host = new URL(/^[a-z][a-z0-9+.-]*:/i.test(base.trim()) ? base.trim() : `https://${base.trim()}`).host;
      return new URL(url).host === host;
    } catch {
      return false;
    }
  }

  /**
   * Three facts after a page opens: the caption that was requested, whether the title matches it,
   * and one line for the step in progress when that step adds a line or named a different form.
   */
  private openedPageNote(
    label: string,
    mi: string,
    company: string,
    requested: string,
    snapshot: string,
    ctx: DispatchContext,
  ): string {
    const title = pageInfo(snapshot)?.title;
    const caption = formCaption(title)?.replace(/:\s*$/, '');
    const matched = captionsMatch(requested, title) || captionsMatch(label, title);
    const titleNote = caption
      ? matched
        ? `Page title: ${caption}.`
        : `Page title: ${caption}. It does not match the caption that was requested.`
      : 'The page title is not available yet.';
    const active = ctx.tc.steps.find((s) => s.index === recordingStep(ctx.recording, ctx.tc, ctx.steps));
    const opened = normalizeCaption(label);
    const other = Boolean(active && namesForm(active.action) && opened && !normalizeCaption(active.action).includes(opened));
    const guide = active && (isLineStep(active.action) || other) ? stepActionLine(active.action, { recordOpen: true }) : '';
    return `Opened ${label} (${mi}) in ${company}. ${titleNote}${guide ? ` ${guide}` : ''}`;
  }

  /**
   * Live learning from a successful browser call: notes which form the browser is on (by the URL's
   * menu item, else the page title) and stores the stable locator each control resolved to under the
   * form it was used on, so the next visit can act on it without a snapshot.
   */
  private learnFromResult(toolName: string, args: Record<string, unknown>, text: string, ctx: DispatchContext): void {
    if (!this.pageMap) return;
    // Another site can give its page the address and title of an F&O form: only what the F&O host shows is learned.
    const urls = pageUrls(text);
    if (toolName === 'browser_tabs' || urls.some((url) => hostOf(url) !== hostOf(this.cfg.D365_BASE_URL))) {
      ctx.page.key = undefined;
      return;
    }
    const before = ctx.page.key;
    const info = urls.length ? pageInfo(text) : undefined;
    const key = pageKey(info);
    if (info && key && key !== before) {
      this.pageMap.visit(info);
      ctx.page.key = key;
    }
    const action = LEARNABLE[toolName];
    const formKey = before ?? key;
    if (!action || !formKey || this.cfg.AGENT_DRY_RUN) return;
    const locators = ranLocators(text);
    if (toolName === 'browser_fill_form') {
      const fields = Array.isArray(args.fields) ? (args.fields as Array<Record<string, unknown>>) : [];
      locators.forEach((loc, i) => this.pageMap!.learnControl(formKey, String(fields[i]?.name ?? ''), loc, action));
    } else if (locators[0]) {
      this.pageMap.learnControl(formKey, typeof args.element === 'string' ? args.element : '', locators[0], action);
    }
  }

  /** Said once per step, on a page that offers to reassign work, when the run takes over approvals. */
  private takeOverNote(page: string, ctx: DispatchContext): string | undefined {
    if (!this.cfg.AGENT_REASSIGN_APPROVALS) return undefined;
    const said = `reassign:${recordingStep(ctx.recording, ctx.tc, ctx.steps) ?? ''}`;
    if (ctx.page.hinted.has(said) || !offersReassign(page)) return undefined;
    ctx.page.hinted.add(said);
    return PENDING_APPROVAL_NOTE;
  }

  /** The learned hint for the current form, once per form per attempt. */
  private takeHint(ctx: DispatchContext): string | undefined {
    const key = ctx.page.key;
    if (!key || !this.pageMap || ctx.page.hinted.has(key)) return undefined;
    ctx.page.hinted.add(key);
    const active = ctx.tc.steps.find((s) => s.index === recordingStep(ctx.recording, ctx.tc, ctx.steps));
    return this.pageMap.hint(key, active && isLineStep(active.action) ? { omitHeaderCreate: true } : undefined);
  }

  /**
   * When `text` shows the F&O splash, waits until the client has loaded (reloading once if it hangs, which is what
   * unstuck it by hand) and returns the loaded page's snapshot; null when it never loaded, undefined when the page
   * was not on the splash.
   */
  private async waitPastSplash(text: string, signal?: AbortSignal): Promise<string | null | undefined> {
    signal?.throwIfAborted();
    if (!isFnoLoading(text, this.cfg.D365_BASE_URL)) return undefined;
    const budget = this.cfg.AGENT_NAV_TIMEOUT_MS ?? 60000;
    const timeout = this.cfg.AGENT_TOOL_TIMEOUT_MS ?? 60000;
    const started = Date.now();
    let reloaded = false;
    try {
      while (Date.now() - started < budget) {
        await delay(SPLASH_POLL_MS, undefined, { signal });
        if (!this.cfg.AGENT_DRY_RUN && !reloaded && Date.now() - started >= Math.min(budget / 2, SPLASH_RELOAD_AFTER_MS)) {
          reloaded = true;
          await this.tools.call('playwright', 'browser_press_key', { key: 'F5' }, timeout, signal);
          continue;
        }
        const snap = await this.tools.call('playwright', 'browser_snapshot', {}, timeout, signal);
        const raw = responseText(snap.content);
        if (snap.isError || isFnoLoading(raw, this.cfg.D365_BASE_URL)) continue;
        await this.waitForFno(signal);
        const settled = await this.tools.call('playwright', 'browser_snapshot', {}, timeout, signal);
        return settled.isError ? raw : responseText(settled.content);
      }
    } catch {
      signal?.throwIfAborted();
      // The model sees the page state on its next snapshot.
      return undefined;
    }
    return null;
  }

  /** Discards the unsaved changes of the form the browser is on. Never saves; failures are only logged. */
  private async discardUnsaved(signal?: AbortSignal): Promise<void> {
    // Short budgets: the case is already over, possibly because the page hung.
    const timeout = Math.min(this.cfg.AGENT_TOOL_TIMEOUT_MS ?? 60000, DISCARD_TIMEOUT_MS);
    try {
      for (const key of DISCARD_KEYS) {
        const res = await this.tools.call('playwright', 'browser_press_key', { key }, timeout, signal);
        if (res.isError) {
          console.warn(`[agent] the unsaved changes of the open form may not have been discarded: ${key} failed (${this.clean(mcpErrorText(res.content), 200)})`);
          return;
        }
        await this.waitForFno(signal, timeout);
      }
      if (this.cfg.AGENT_VERBOSE) this.log('discarded the unsaved changes of the open form');
    } catch (e) {
      signal?.throwIfAborted();
      console.warn(`[agent] the unsaved changes of the open form may not have been discarded: ${(e as Error).message}`);
    }
  }

  private noteForms(signal?: AbortSignal): Promise<void> {
    return this.tools.noteForms(trustedRunCodeTool(this.toolCache.get('playwright')), signal);
  }

  /** Waits for F&O's blocking overlay to clear. Returns at once when it is not shown. */
  private async waitForFno(signal?: AbortSignal, timeoutMs?: number): Promise<void> {
    try {
      await this.tools.call('playwright', 'browser_wait_for', { textGone: FNO_BUSY_TEXT }, timeoutMs ?? this.cfg.AGENT_NAV_TIMEOUT_MS ?? 60000, signal);
    } catch {
      signal?.throwIfAborted();
      // The model sees the page state on its next snapshot.
    }
  }

  private async savePages(): Promise<void> {
    try {
      await this.pageMap?.save();
    } catch (e) {
      console.warn(`[agent] could not save the learned pages: ${(e as Error).message}`);
    }
  }

  /** Model-written text is stored in reports: scrub secrets and cap its size first. */
  private clean(text: string, max: number): string {
    const redacted = redactSecrets(this.cfg, text);
    return redacted.length > max ? `${redacted.slice(0, max)}… [truncated]` : redacted;
  }

  /** One-line, truncated, secret-free progress output so a stuck run is visible. */
  private log(line: string): void {
    const clean = redactSecrets(this.cfg, line).replace(/\s+/g, ' ');
    console.log(`[agent] ${clean.length > 300 ? `${clean.slice(0, 300)}…` : clean}`);
  }

  private async captureBinaryContent(content: unknown, dir: string): Promise<string[]> {
    const paths: string[] = [];
    const parts = Array.isArray(content) ? content : [];
    for (const p of parts) {
      if (p && typeof p === 'object' && (p as { type?: string }).type === 'image') {
        const rec = p as { data?: string; mimeType?: string };
        if (rec.data) {
          const ext = (rec.mimeType ?? 'image/png').split('/')[1] ?? 'png';
          const file = join(dir, `screenshot_${Date.now()}_${paths.length}.${ext}`);
          await writeFile(file, Buffer.from(rec.data, 'base64'));
          paths.push(file);
        }
      }
    }
    return paths;
  }
}

/** AGENT_TEST_TIMEOUT_MS when it is set; otherwise four minutes, or more for a case long enough to need it. */
/** The assistant message for a model response, keeping the provider's own blocks so its reasoning carries over. */
function assistantTurn(response: LlmCompleteResponse): LlmMessage {
  return {
    role: 'assistant',
    content: response.text,
    ...(response.toolCalls.length ? { toolCalls: response.toolCalls } : {}),
    ...(response.providerContent ? { providerContent: response.providerContent } : {}),
  };
}

export function timeBudget(timeoutMs: number | undefined, stepCount: number): number {
  return timeoutMs ?? Math.max(DEFAULT_TEST_TIMEOUT_MS, stepCount * SECONDS_PER_STEP * 1000);
}

/** AGENT_MAX_TOKENS_PER_TEST when it is set; otherwise 200,000 new tokens, or more for a case long enough to need it. */
export function tokenBudget(maxTokens: number | undefined, stepCount: number): number {
  return maxTokens ?? Math.max(DEFAULT_MAX_TOKENS_PER_TEST, stepCount * TOKENS_PER_STEP);
}

/** AGENT_MAX_STEPS, or more for a case long enough to need it. */
export function turnBudget(maxSteps: number, stepCount: number): number {
  return Math.max(maxSteps, stepCount * TURNS_PER_STEP);
}

/** Also bounds fake/third-party providers that do not themselves honor AbortSignal. */
function isTimeoutError(e: unknown): boolean {
  const err = e as { code?: unknown; message?: unknown };
  return err?.code === -32001 || /request timed out|timed out/i.test(String(err?.message ?? ''));
}
