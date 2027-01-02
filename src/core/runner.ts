import { createHash } from 'node:crypto';
import { selectPoints } from './points.js';
import { RunArchive, runCost } from '../reporting/archive.js';
import { formatUsd } from '../llm/pricing.js';
import { replayDir } from '../replay/spec.js';
import type { RunMeta } from '../ui/history.js';
import { resolve } from 'node:path';
import { requireMigratedSettings } from '../config/load-env.js';
import type { AppConfig } from '../config/index.js';
import { createLlmProvider } from '../llm/index.js';
import { ensurePlaywrightBrowser } from '../mcp/playwright-browser.js';
import { activeSessionFile } from '../d365fo/session.js';
import { assertSafeEnvironment, hostOf } from '../d365fo/environment.js';
import { buildDefaultManager } from '../mcp/registry.js';
import { AgentOrchestrator } from '../agent/orchestrator.js';
import { ODataClient, odataEnabled } from '../d365fo/odata.js';
import { OpenedPages } from '../d365fo/opened-pages.js';
import { EvalRecorder, writeCapture } from '../eval/record.js';
import { RecordingWriter } from '../replay/writer.js';
import type { LlmProvider } from '../llm/types.js';
import type { McpTools } from '../mcp/manager.js';
import { givenValues, priorValuesFor } from './carry.js';
import { loadLocalTestCases } from '../testing/loader.js';
import { writeReports } from '../reporting/reporters.js';
import { readEarlierRuns } from '../reporting/saved.js';
import type { TestCase, TestResult } from '../testing/types.js';
import { AzureDevOpsClient } from '../devops/client.js';
import { LlmUnavailableError } from '../llm/errors.js';
import { FAILURE_CATEGORY_HINTS, summarizeFailures } from '../testing/triage.js';
import { CaseSelectionError, iterationCount, iterationPlan, testCaseForIteration, type IterationOptions } from './iterations.js';

export interface RunExecutionOptions extends IterationOptions {
  plan?: string;
  suite?: string;
  local?: string;
  /** One id, or several separated by commas. */
  caseId?: string;
  /** Only cases with at least one of these tags (case-insensitive). */
  tags?: string[];
  /** Only cases whose module or area contains one of these (case-insensitive). */
  modules?: string[];
  /** Only cases with this priority or a more urgent one (1 = highest). Cases without a priority are kept. */
  maxPriority?: number;
  /** Run the most urgent cases first instead of in discovered order. Ignored when `caseId` lists the order. */
  sortByPriority?: boolean;
  /** Stops the run (Ctrl+C): the case in flight is marked interrupted, the rest are not run, reports are still written. */
  signal?: AbortSignal;
  dryRun?: boolean;
  upload?: boolean;
  casePoints?: string[];
  /** results.json files of earlier runs whose passed cases supply values to this one, as if they had run first. */
  valuesFrom?: string[];
  /** `Name=Value` pairs every case of the run may use like a value an earlier case recorded. */
  values?: string[];
  history?: Pick<RunMeta, 'profile' | 'args' | 'origin' | 'model' | 'modelId' | 'startedAt'>;
  onSaved?: (id: string) => void;
  /**
   * Also save each case's recording (what the model, browser and F&O returned) to this folder, for the offline
   * verdict check. The files hold business data: scrub them with `eval-scrub` before sharing.
   */
  capture?: string;
}

export type RunSource = { source: 'local'; local: string } | { source: 'devops'; plan: string; suite: string; casePoints?: string[] };

export interface RunExecutionResult {
  source: RunSource;
  cases: TestCase[];
  results: TestResult[];
  reportPaths: { html: string; json: string; junit: string };
  upload?: { runId: number; url: string; warnings: string[] };
  /** Set when the run stopped early because the LLM provider was unavailable; remaining cases were not run. */
  aborted?: string;
  /** Set when `signal` stopped the run before every case had finished. */
  interrupted?: boolean;
}

type SourceOptions = Pick<RunExecutionOptions, 'plan' | 'suite' | 'local'>;

/** Resolve defaults once so history records the exact suite that was read. */
export function resolveRunSource(cfg: AppConfig, opts: SourceOptions): RunSource {
  if (opts.local) return { source: 'local', local: resolve(opts.local) };
  const plan = opts.plan ?? cfg.AZDO_TEST_PLAN_ID;
  const suite = opts.suite ?? cfg.AZDO_TEST_SUITE_ID;
  if (!plan || !suite) {
    throw new Error('Either --local, or --plan+--suite (or AZDO_TEST_PLAN_ID+AZDO_TEST_SUITE_ID) must be provided');
  }
  return { source: 'devops', plan, suite };
}

function loadCases(cfg: AppConfig, source: RunSource, onInvalid?: (reason: string) => void): Promise<TestCase[]> {
  if (source.source === 'local') return loadLocalTestCases(source.local, onInvalid);
  return new AzureDevOpsClient(cfg).listTestCases(source.plan, source.suite);
}

export async function discoverTestCases(cfg: AppConfig, opts: SourceOptions): Promise<TestCase[]> {
  return loadCases(cfg, resolveRunSource(cfg, opts));
}

// Both processes use the same loader and selection order. Include every action, parameter and test point.
export function approvalDigest(cfg: AppConfig, cases: TestCase[], diagnostic: boolean): string {
  return createHash('sha256').update(JSON.stringify([
    cfg.PROFILE_ID, cfg.D365_BASE_URL, cfg.D365_COMPANY, cfg.AZDO_ORG_URL, cfg.AZDO_PROJECT,
    cfg.LLM_PROVIDER, cfg.LLM_API_FORMAT, cfg.ANTHROPIC_BASE_URL, cfg.LLM_MODEL, diagnostic, cases,
  ])).digest('hex');
}

export async function executeTestRun(cfg: AppConfig, opts: RunExecutionOptions): Promise<RunExecutionResult> {
  requireMigratedSettings();
  if (opts.dryRun) cfg = { ...cfg, AGENT_DRY_RUN: true };
  if (cfg.AGENT_DRY_RUN && opts.upload) throw new CaseSelectionError('Diagnostics stay local. Remove --upload.');
  const startedAt = opts.history?.startedAt ?? new Date().toISOString();
  if (opts.caseRows?.length && !splitList(opts.caseId).length) throw new CaseSelectionError('--case-row requires --case to select the cases to run.');

  assertSafeEnvironment(cfg);

  const source = resolveRunSource(cfg, opts);
  // A directory run cannot prove coverage if any candidate is invalid. Explicit selections
  // may still run valid cases in that directory, provided every requested ID is available.
  const cases = await loadCases(cfg, source, opts.caseId === undefined ? (reason) => {
    throw new CaseSelectionError(`Cannot run the folder because of ${reason} Fix the file or select valid cases with --case.`);
  } : undefined);
  const unknown = unknownCaseIds(cases, opts.caseId);
  if (unknown.length) throw new CaseSelectionError(`Unavailable case IDs: ${unknown.join(', ')}. Check --case and the source. Nothing was run.`);
  const filtered = selectCases(cases, opts);
  const approved = process.env.D365FO_APPROVED_CASES;
  if (approved && approved !== approvalDigest(cfg, filtered, Boolean(cfg.AGENT_DRY_RUN))) {
    throw new CaseSelectionError('The cases or environment changed after approval. Review them again before running.');
  }
  // A recording and its data live outside the reviewed case snapshot.
  if (approved) cfg = { ...cfg, AGENT_REPLAY_FIRST: false };
  // Validate requested rows before provider setup, browser downloads or report writes.
  const points = selectPoints(filtered, opts.casePoints);
  if (opts.upload && source.source === 'devops' && filtered.some(tc => !tc.testPointId)) {
    throw new CaseSelectionError('A selected case has no Azure test point. Check suite configurations or remove --upload.');
  }
  if (points.length && source.source === 'devops') source.casePoints = points;
  const plan = iterationPlan(filtered, opts);
  const given = givenValues(opts.values);
  const baseMeta = {
    args: [], ...opts.history, startedAt, source,
    destination: cfg.AZDO_ORG_URL && cfg.AZDO_PROJECT ? cfg.AZDO_ORG_URL.replace(/\/$/, '') + '/' + encodeURIComponent(cfg.AZDO_PROJECT) : undefined,
    company: cfg.D365_COMPANY, environment: hostOf(cfg.D365_BASE_URL), profileId: cfg.PROFILE_ID ?? null,
    mode: (cfg.AGENT_DRY_RUN ? 'dry-run' : 'live') as 'dry-run' | 'live',
  };
  const earlier = await readEarlierRuns(opts.valuesFrom ?? [], baseMeta, new Set(filtered.map((tc) => tc.id)));
  if (opts.valuesFrom?.length) console.log(`Values from ${earlier.length} passed case(s) of earlier runs are available.`);
  if (filtered.length === 0) {
    // Same archive as a normal finish, so latest.json and the compatibility copies agree. No model, browser, or upload.
    const archive = await RunArchive.start(cfg.REPORT_DIR, startedAt);
    await archive.hold();
    let savedArchive = false;
    try {
      const reportPaths = await archive.finish([], {
        ...baseMeta,
        finishedAt: new Date().toISOString(),
        // Nothing ran, so the run neither passed nor failed.
        status: 'empty',
      });
      savedArchive = true;
      opts.onSaved?.(archive.id);
      return { source, cases: filtered, results: [], reportPaths };
    } catch (err) {
      if (!savedArchive && await archive.fail([], { ...baseMeta, finishedAt: new Date().toISOString(), status: 'error' })) {
        opts.onSaved?.(archive.id);
      }
      throw err;
    } finally {
      await archive.release();
    }
  }

  const llm = createLlmProvider(cfg);
  // After the LLM check so missing credentials fail before a large download.
  await ensurePlaywrightBrowser(cfg);
  const archive = await RunArchive.start(cfg.REPORT_DIR, startedAt);
  // Held before metadata exists so a full history cannot delete this run between save and upload.
  await archive.hold();
  const partialResults: TestResult[] = [];
  let savedArchive = false;
  let execution: Awaited<ReturnType<typeof runPlan>>;
  let reportPaths: Awaited<ReturnType<typeof writeReports>>;
  try {
    try {
      const session = activeSessionFile(cfg);
      // A captured case must run as its replay will: from the model, without learned pages or a recorded script.
      const runCfg = {
        ...cfg, REPORT_DIR: archive.dir, AGENT_REPLAY_DIR: replayDir(cfg),
        ...(opts.capture ? { AGENT_LEARN_PAGES: false, AGENT_REPLAY_FIRST: false } : {}),
      };
      const mcp = buildDefaultManager(runCfg, session);
      const mcpServers = ['playwright', 'learn', ...(mcp.has('d365') ? ['d365'] : [])];
      const orchestrator = opts.capture
        ? capturingOrchestrator(runCfg, llm, mcp, mcpServers, resolve(opts.capture))
        : new AgentOrchestrator({ cfg: runCfg, llm, mcp, mcpServers });

      try {
        execution = await runPlan(orchestrator, plan, console.log, opts.signal, archive, partialResults, earlier, cfg.D365_COMPANY, given);
      } finally {
        await mcp.closeAll();
      }

      reportPaths = await archive.finish(execution.results, {
        ...baseMeta,
        finishedAt: new Date().toISOString(),
        status: execution.interrupted ? 'stopped' : execution.aborted ? 'error' : cfg.AGENT_DRY_RUN ? 'diagnostic'
          : execution.results.some(r => r.outcome === 'failed' || r.outcome === 'blocked') ? 'failed' : 'passed',
      });
      savedArchive = true;
      opts.onSaved?.(archive.id);
    } catch (err) {
      if (!savedArchive) {
        if (await archive.fail(partialResults, { ...baseMeta, finishedAt: new Date().toISOString(), status: 'error' })) {
          opts.onSaved?.(archive.id);
        }
      }
      throw err;
    }

    const { results, aborted } = execution;
    let upload: RunExecutionResult['upload'];
    // An outage is not a test result, so an aborted run is never published.
    if (opts.upload && !aborted && !execution.interrupted) {
      if (source.source === 'devops' && results.some(row => !row.testPointId)) throw new Error('A planned result is missing its Azure test point.');
      if (!cfg.AZDO_ORG_URL || !cfg.AZDO_PROJECT) {
        throw new Error('--upload requires AZDO_ORG_URL and AZDO_PROJECT');
      }
      const planId = opts.plan ?? cfg.AZDO_TEST_PLAN_ID;
      if (!planId) {
        throw new Error('--plan or AZDO_TEST_PLAN_ID is required to upload');
      }
      const client = new AzureDevOpsClient(cfg);
      upload = await client.publishResults(planId, results, archive.dir);
    }

    return { source, cases: filtered, ...execution, reportPaths, upload };
  } finally {
    await archive.release();
  }
}

/**
 * Runs each case with its own orchestrator (so no case starts from what an earlier one cached) and saves its
 * recording. An interrupted case is not saved: it has no verdict to check.
 */
export function capturingOrchestrator(cfg: AppConfig, llm: LlmProvider, mcp: McpTools, mcpServers: string[], dir: string): Pick<AgentOrchestrator, 'runTestCase'> {
  // One writer for the whole run, as without --capture: the data rows of a case's iterations add up in its recording.
  const recordings = new RecordingWriter(cfg);
  // The cases share one browser: a form one case leaves open is not the next one's.
  const opened = new OpenedPages(cfg.D365_BASE_URL);
  return {
    async runTestCase(tc, signal) {
      const recorder = new EvalRecorder();
      const odata = odataEnabled(cfg) ? recorder.odata(() => new ODataClient(cfg)) : undefined;
      const orchestrator = new AgentOrchestrator({ cfg, llm: recorder.llm(llm), mcp: recorder.mcp(mcp), mcpServers, recordings, opened, ...(odata ? { odata } : {}) });
      const result = await orchestrator.runTestCase(tc, signal);
      if (!result.interrupted) {
        const file = await writeCapture(dir, await recorder.capture(tc, result, cfg, mcpServers), tc.parameters?.row);
        console.log(`  captured to ${file} (holds business data: run eval-scrub before sharing it)`);
      }
      return result;
    },
  };
}

/**
 * Apply filters in discovered order unless explicit IDs or priority ordering are requested.
 */
export function selectCases(cases: TestCase[], opts: Pick<RunExecutionOptions, 'caseId' | 'tags' | 'modules' | 'maxPriority' | 'sortByPriority'>): TestCase[] {
  const ids = new Set(splitList(opts.caseId));
  if (opts.caseId !== undefined && !ids.size) throw new CaseSelectionError('Choose at least one case ID with --case.');
  const tags = (opts.tags ?? []).flatMap((t) => splitList(t)).map((t) => t.toLowerCase());
  const modules = (opts.modules ?? []).flatMap((m) => splitList(m)).map((m) => m.toLowerCase());
  const selected = cases.filter((c) => {
    if (ids.size && !ids.has(c.id)) return false;
    if (tags.length && !(c.tags ?? []).some((t) => tags.includes(t.toLowerCase()))) return false;
    if (modules.length) {
      const where = `${c.module ?? ''} ${c.area ?? ''}`.toLowerCase();
      if (!modules.some((m) => where.includes(m))) return false;
    }
    if (opts.maxPriority !== undefined && c.priority !== undefined && c.priority > opts.maxPriority) return false;
    return true;
  });
  if (ids.size) {
    const byId = new Map(selected.map((tc) => [tc.id, tc]));
    return [...ids].flatMap((id) => byId.get(id) ?? []);
  }
  if (opts.sortByPriority) selected.sort((a, b) => (a.priority ?? 99) - (b.priority ?? 99));
  return selected;
}

/** Ids asked for with `caseId` that no discovered case has. */
export function unknownCaseIds(cases: TestCase[], caseId: string | undefined): string[] {
  const known = new Set(cases.map((c) => c.id));
  return [...new Set(splitList(caseId))].filter((id) => !known.has(id));
}

function splitList(s: string | undefined): string[] {
  return (s ?? '').split(',').map((x) => x.trim()).filter(Boolean);
}

/**
 * Runs the cases one after another. If the LLM provider becomes unavailable (rate limit, auth, outage) the run
 * stops there: continuing would only record a bogus `blocked` verdict for every remaining case.
 */
export async function runCases(
  orchestrator: Pick<AgentOrchestrator, 'runTestCase'>,
  cases: TestCase[],
  log: (line: string) => void = console.log,
  signal?: AbortSignal,
  options: IterationOptions = {},
): ReturnType<typeof runPlan> {
  return runPlan(orchestrator, iterationPlan(cases, options), log, signal);
}

async function runPlan(
  orchestrator: Pick<AgentOrchestrator, 'runTestCase'>,
  plan: ReturnType<typeof iterationPlan>,
  log: (line: string) => void,
  signal?: AbortSignal,
  archive?: RunArchive,
  results: TestResult[] = [],
  earlier: readonly TestResult[] = [],
  company?: string,
  given: NonNullable<TestCase['priorValues']> = [],
): Promise<Pick<RunExecutionResult, 'results' | 'aborted' | 'interrupted'>> {
  const total = plan.reduce((n, entry) => n + entry.rows.length, 0);
  const unit = total > plan.length ? 'iteration(s)' : 'case(s)';
  const remaining = () => `${total - results.length} further ${unit} were not run`;
  log(`Running ${plan.length} test case(s), ${total} iteration(s).`);
  for (const { tc: original, rows } of plan) {
    for (const row of rows) {
      if (signal?.aborted) {
        log(`\nRun interrupted: ${total - results.length} ${unit} were not run.`);
        logTriage(results, log);
        return { results, aborted: 'Run interrupted', interrupted: true };
      }
      const base = testCaseForIteration(original, row);
      const prior = [...given, ...priorValuesFor(base, [...earlier, ...results], row + 1, base.legalEntity ?? company)];
      const tc = prior.length ? { ...base, priorValues: prior } : base;
      const iteration = { row: row + 1, count: iterationCount(original) };
      log(`\n▶ Running [${tc.id}] ${tc.title}${iteration.count > 1 ? ` (row ${iteration.row}/${iteration.count})` : ''}`);
      try {
        const result = await orchestrator.runTestCase(tc, signal);
        result.iteration = iteration;
        await archive?.capture(result);
        results.push(result);
        if (result.interrupted) {
          log(`  → interrupted before it finished; recorded as not a test result`);
          log(`\nRun interrupted: ${remaining()}.`);
          logTriage(results.filter((r) => !r.interrupted), log);
          return { results, aborted: 'Run interrupted', interrupted: true };
        }
        const attempts = result.attemptCount ?? 1;
        const cost = result.usage?.costUsd !== undefined ? `, ${formatUsd(result.usage.costUsd)}` : '';
        log(`  → ${result.outcome} (${attempts} attempt${attempts > 1 ? 's' : ''}) in ${(result.durationMs / 1000).toFixed(1)}s${cost}`);
        if (result.outcome !== 'passed' && result.outcome !== 'skipped' && result.errorMessage) {
          log(`    reason: ${result.errorMessage.replace(/\s+/g, ' ').slice(0, 300)}`);
        }
        if (result.failureCategory) log(`    category: ${result.failureCategory} — ${FAILURE_CATEGORY_HINTS[result.failureCategory]}`);
      } catch (e) {
        if (!(e instanceof LlmUnavailableError)) throw e;
        const now = new Date().toISOString();
        results.push({
          runId: archive?.id, executionState: 'error',
          testCaseId: tc.id,
          title: tc.title,
          ...(tc.rev !== undefined ? { rev: tc.rev } : {}),
          ...(tc.testPointId !== undefined ? { testPointId: tc.testPointId } : {}),
          iteration,
          outcome: 'blocked',
          runState: 'blocked',
          startedAt: now,
          finishedAt: now,
          durationMs: 0,
          steps: [],
          artifacts: [],
          errorMessage: `Run aborted, not a test result: ${e.message}`,
          failureCategory: 'infrastructure',
        });
        log(`  ✖ ${e.message}`);
        log(`\nRun aborted: ${remaining()}.`);
        return { results, aborted: e.message };
      }
    }
  }
  logTriage(results, log);
  return { results };
}

/** The run's estimated model cost, and which prices it used. */
function logCost(results: TestResult[], log: (line: string) => void): void {
  const { costUsd, unpricedCases, priceSource } = runCost(results);
  if (costUsd === undefined && !unpricedCases) return;
  const basis = priceSource === 'configured' ? 'at LLM_PRICE' : priceSource === 'mixed' ? 'at list prices and LLM_PRICE' : 'at Anthropic list prices';
  const unpriced = unpricedCases ? `${costUsd === undefined ? '' : '; '}${unpricedCases} case(s) without a price for this model (set LLM_PRICE)` : '';
  log(`\nEstimated model cost: ${costUsd === undefined ? 'unknown' : `${formatUsd(costUsd)} ${basis}`}${unpriced}`);
}

function logTriage(results: TestResult[], log: (line: string) => void): void {
  logCost(results, log);
  const counts = summarizeFailures(results);
  if (!counts.length) return;
  log(`\nWhy cases did not pass: ${counts.map(([c, n]) => `${c} ${n}`).join(', ')}`);
}
