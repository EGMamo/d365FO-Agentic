import { FAILURE_CATEGORY_HINTS, type FailureCategory } from '../testing/triage.js';
import type { TestResult } from '../testing/types.js';
import type { RunSource } from '../core/runner.js';
import { argvValue } from '../utils/argv.js';
import { totals, type RunMeta } from './history.js';

/**
 * Optional OpenAPI integration endpoint: list profiles, read test cases, browse Azure DevOps test plans,
 * start and stop runs, read results with their triage and upload them to Azure DevOps. The app-owned Chat uses
 * the same operation catalog and executor directly; this HTTP adapter adds no second implementation.
 * Bearer authentication is separate from the browser cookie, so integration credentials can be rotated without
 * signing the browser out. Profile values are never returned.
 */
export const TOOLS_PREFIX = '/tools';
/**
 * Longest get_run wait. API clients and Node's fetch can give up on a call after about 300 s, so a wait stays
 * under that; a long run is followed with a few calls of this length, each told by `next` what to do.
 */
export const MAX_WAIT_SECONDS = 240;

const str = { type: 'string' } as const;
const int = { type: 'integer' } as const;
const bool = { type: 'boolean' } as const;
const obj = (properties: Record<string, unknown>, required: string[] = []) => ({ type: 'object', properties, ...(required.length ? { required } : {}) });
const ok = (description: string) => ({ 200: { description, content: { 'application/json': { schema: { type: 'object' } } } } });
const query = (name: string, description: string, schema: unknown = str, required = false) => ({ name, in: 'query', required, description, schema });
const jsonBody = (schema: unknown) => ({ required: true, content: { 'application/json': { schema } } });

const DIR = query('dir', 'Test-case folder inside the project, for example "examples/testcases".', str, true);
/** The application's operation catalog. It drives both the OpenAPI integration endpoint and Chat's tool schemas. */
export function openApiSpec(serverUrl: string): Record<string, unknown> {
  return {
    openapi: '3.1.0',
    info: {
      title: 'D365FO test runner',
      version: '1.0.0',
      description:
        'Run Dynamics 365 Finance & Operations regression tests with the D365FO agent: pick a profile (environment), read test cases, start runs from a local folder or an Azure DevOps test plan, read results and upload them to Azure DevOps. Only one run happens at a time.',
    },
    servers: [{ url: serverUrl }],
    components: { securitySchemes: { bearer: { type: 'http', scheme: 'bearer' } } },
    security: [{ bearer: [] }],
    paths: {
      '/profiles': {
        get: { operationId: 'list_profiles', summary: 'List the saved environment profiles and which one is in use. Setting values are never returned.', responses: ok('Profiles') },
      },
      '/profiles/active': {
        post: {
          operationId: 'use_profile',
          summary: 'Choose the profile (environment) that later runs and uploads use. The user is asked to confirm it.',
          requestBody: jsonBody(obj({ name: { ...str, description: 'Profile name exactly as listed by list_profiles.' } }, ['name'])),
          responses: ok('The profile now in use'),
        },
      },
      '/testcases': {
        get: { operationId: 'list_test_cases', summary: 'List the local test-case files in a folder or the Azure DevOps cases in a plan and suite, with id, title, step count and available Azure test points (configurations).', parameters: [query('dir', 'Local test-case folder.'), query('plan', 'Azure DevOps plan ID.'), query('suite', 'Azure DevOps suite ID, required with plan.')], responses: ok('Test cases') },
      },
      '/testcases/file': {
        get: {
          operationId: 'read_test_case',
          summary: 'Read one local test case with all of its steps.',
          parameters: [DIR, query('file', 'File name as listed by list_test_cases.', str, true)],
          responses: ok('Test case'),
        },
      },
      '/devops/plans': {
        get: {
          operationId: 'list_devops_plans',
          summary: 'List the Azure DevOps test plans of the profile in use, newest first, with the id start_run takes and the root suite id.',
          responses: ok('Test plans'),
        },
      },
      '/devops/plans/{plan}/suites': {
        get: {
          operationId: 'list_devops_suites',
          summary: 'List the suites of one Azure DevOps test plan, each with its parent suite, to pick the suite id start_run takes.',
          parameters: [{ name: 'plan', in: 'path', required: true, description: 'Test plan id from list_devops_plans.', schema: str }],
          responses: ok('Test suites'),
        },
      },
      '/runs': {
        post: {
          operationId: 'start_run',
          summary:
            'Start a test run with the profile in use after the user confirms a real run. Use source "local" with a folder, or source "devops" with a plan id and suite id from list_devops_plans and list_devops_suites. When list_test_cases returns multiple points (configurations) for an Azure DevOps case, pass casePoints as "<caseId>:<pointId>" to choose each configuration. Returns at once; then call get_run with waitSeconds 240 and do what its "next" field says until the run has finished.',
          requestBody: jsonBody(
            obj(
              {
                source: { type: 'string', enum: ['local', 'devops'] },
                local: { ...str, description: 'Test-case folder for source "local".' },
                plan: { ...str, description: 'Azure DevOps test plan id for source "devops".' },
                suite: { ...str, description: 'Azure DevOps test suite id (optional).' },
                caseId: { ...str, description: 'Run only this test case id (optional).' },
                cases: { type: 'array', items: { type: 'string' }, description: 'Run only these test case ids (optional).' },
                casePoints: { type: 'array', items: { type: 'string' }, description: 'Azure DevOps test point selections for cases with multiple configurations, formatted as "<caseId>:<pointId>" from list_test_cases (optional).' },
                dryRun: { ...bool, description: 'Diagnostic only: skip clicks and typing; does not verify the business workflow.' },
              },
              ['source'],
            ),
          ),
          responses: ok('The run that started'),
        },
      },
      '/runs/current': {
        get: {
          operationId: 'get_run',
          summary:
            'Status of the current or last run or upload: progress per case, an estimate of the time left, the end of its log and, once a run has finished, its results with triage. Set waitSeconds to wait for it to finish first. Always do what the "next" field says.',
          parameters: [
            query('waitSeconds', `Wait up to this many seconds (max ${MAX_WAIT_SECONDS}) for a running job to finish; it returns as soon as the job ends.`, { ...int, minimum: 0, maximum: MAX_WAIT_SECONDS }),
            query('tail', 'How many log lines to return (default 40, max 400).', { ...int, minimum: 0, maximum: 400 }),
          ],
          responses: ok('Run status'),
        },
      },
      '/runs/current/stop': {
        post: { operationId: 'stop_run', summary: 'Stop the run that is in progress, after the user confirms it.', responses: ok('Whether a run was stopped') },
      },
      '/results': {
        get: {
          operationId: 'get_results',
          summary:
            'Results of the latest run, or of a run from the history: totals, why cases did not pass (triage category with what to do), and each test case with its outcome, failure reason, category and hint.',
          parameters: [query('run', 'Run id from list_runs. Leave out for the latest run.')],
          responses: ok('Results'),
        },
      },
      '/setup/check': {
        post: {
          operationId: 'check_setup',
          summary: 'Check the profile in use: LLM, F&O URL and sign-in, saved session, Azure DevOps and the browser. Takes up to a minute. Secrets are masked.',
          responses: ok('Check output'),
        },
      },
      '/history': {
        get: {
          operationId: 'list_runs',
          summary: 'List earlier runs kept in the history, newest first, with totals and Azure DevOps upload links.',
          parameters: [query('limit', 'How many runs to return (default 20).', { ...int, minimum: 1, maximum: 200 })],
          responses: ok('Runs'),
        },
      },
      '/history/{id}/rerun': {
        post: {
          operationId: 'rerun_failed',
          summary:
            'Repeat only failed, blocked or interrupted cases and data rows from a saved run, using the same source in the active environment. Live runs need user approval. Follow with get_run.',
          parameters: [{ name: 'id', in: 'path', required: true, description: 'Run id from list_runs.', schema: str }],
          requestBody: { required: false, content: { 'application/json': { schema: obj({ dryRun: { ...bool, description: 'Diagnostic only.' } }) } } },
          responses: ok('The run that started'),
        },
      },
      '/history/{id}/compare': {
        get: {
          operationId: 'compare_runs',
          summary: 'Compare a run with the previous run of the same environment: cases that were fixed, regressed, still fail, or are new.',
          parameters: [
            { name: 'id', in: 'path', required: true, description: 'Run id from list_runs.', schema: str },
            query('with', 'Run id to compare against (optional; defaults to the previous run of the same environment).'),
          ],
          responses: ok('Comparison'),
        },
      },
      '/history/{id}/upload': {
        post: {
          operationId: 'upload_run',
          summary: 'Upload a selected run to Azure DevOps using the environment that run belongs to, after user confirmation. Call get_run to follow it.',
          parameters: [{ name: 'id', in: 'path', required: true, description: 'Run id from list_runs.', schema: str }],
          requestBody: jsonBody(obj({ plan: { ...str, description: 'Azure DevOps test plan id (optional; defaults to the profile setting).' } })),
          responses: ok('The upload that started'),
        },
      },
    },
  };
}

export interface RunProgress {
  finished: number;
  /** Cases the run will run, once its log has said so. */
  total?: number;
  current?: string;
  /** Rough time left, from the average time of the finished cases. */
  remainingSeconds?: number;
  cases: Array<{ id: string; title: string; outcome?: string }>;
}

/** Tracks progress independently of the bounded display log. */
export class RunProgressTracker {
  private readonly cases: RunProgress['cases'] = [];
  private total: number | undefined;
  private finished = 0;
  private elapsedSeconds = 0;
  private timedCases = 0;

  /** Returns true when this line changes the progress shown in the app. */
  addLine(line: string): boolean {
    const text = line.trim();
    const count = /^Running (\d+) test case\(s\)(?:, (\d+) iteration\(s\))?\.$/.exec(text);
    if (count) {
      this.total = Number(count[2] ?? count[1]);
      return true;
    }
    const start = /^▶ Running \[(.+?)\] (.*)$/.exec(text);
    if (start) {
      this.cases.push({ id: start[1], title: start[2] });
      return true;
    }
    const done = /^→ (passed|failed|blocked|skipped|interrupted)\b(?:.* in (\d+(?:\.\d+)?)s$)?/.exec(text);
    const current = this.cases.at(-1);
    if (!done || !current || current.outcome) return false;
    current.outcome = done[1];
    if (current.outcome === 'interrupted') return true;
    this.finished++;
    if (done[2]) {
      this.elapsedSeconds += Number(done[2]);
      this.timedCases++;
    }
    return true;
  }

  snapshot(): RunProgress {
    const current = this.cases.at(-1);
    const left = this.total === undefined || current?.outcome === 'interrupted' ? undefined : Math.max(0, this.total - this.finished);
    const average = this.timedCases ? this.elapsedSeconds / this.timedCases : undefined;
    return {
      finished: this.finished,
      ...(this.total !== undefined ? { total: this.total } : {}),
      ...(current && !current.outcome ? { current: `${current.id} ${current.title}` } : {}),
      ...(left !== undefined && average !== undefined ? { remainingSeconds: Math.round(left * average) } : {}),
      cases: this.cases.map((testCase) => ({ ...testCase })),
    };
  }
}

/** Per-case progress of a run, read from its log (including the runner's optional iteration count). */
export function runProgress(lines: readonly string[]): RunProgress {
  const tracker = new RunProgressTracker();
  for (const line of lines) tracker.addLine(line);
  return tracker.snapshot();
}

/**
 * What the chat model should do after a get_run call, in one plain sentence. Weaker models stop following a long
 * run after a call or two, so a running job always asks for the next call explicitly.
 */
export function nextStep(job: { kind: 'run' | 'upload'; status: string } | null, progress?: RunProgress, hasResults = false): string {
  if (!job) return 'Nothing has run yet. Call start_run to start one.';
  if (job.status === 'running') {
    const done = progress ? `${progress.finished}${progress.total !== undefined ? ` of ${progress.total}` : ''} iteration(s) finished` : 'still uploading';
    const eta = progress?.remainingSeconds ? `, about ${Math.max(1, Math.round(progress.remainingSeconds / 60))} min left` : '';
    return `Still running (${done}${eta}). Tell the user the progress in one line, then call get_run again with waitSeconds ${MAX_WAIT_SECONDS}; do not stop following it until it has finished. The run carries on even if the chat stops.`;
  }
  if (job.kind === 'upload') return job.status === 'passed' ? 'The upload finished. Give the user the Azure DevOps link from the log.' : 'The upload did not finish. Tell the user why from the log.';
  if (job.status === 'stopped') return 'The run was stopped. Tell the user which cases finished.';
  return hasResults
    ? 'The run has finished and its results are included. Report the totals, then each case that did not pass with its reason and hint.'
    : 'The run has finished without results. Tell the user why from the log, and suggest check_setup.';
}

/** A compact view of results.json for a chat model: totals, the triage of what did not pass, and one line per case. */
export function summarizeResults(results: TestResult[]): Record<string, unknown> {
  const counts = new Map<FailureCategory, number>();
  for (const r of results) if (r.failureCategory && r.outcome !== 'passed') counts.set(r.failureCategory, (counts.get(r.failureCategory) ?? 0) + 1);
  return {
    totals: totals(results),
    ...(counts.size
      ? { triage: [...counts].sort((a, b) => b[1] - a[1]).map(([category, cases]) => ({ category, cases, hint: FAILURE_CATEGORY_HINTS[category] })) }
      : {}),
    cases: results.map((r) => {
      const failed = r.steps?.find((s) => s.status === 'failed' || s.status === 'blocked');
      return {
        id: r.testCaseId,
        title: r.title,
        ...(r.iteration && r.iteration.count > 1 ? { iteration: r.iteration } : {}),
        ...(r.interrupted ? { interrupted: true } : {}),
        outcome: r.outcome,
        durationMs: r.durationMs,
        ...(r.attemptCount && r.attemptCount > 1 ? { attempts: r.attemptCount } : {}),
        ...(r.replay ? { replay: r.replay.outcome === 'passed' ? 'replayed without the AI' : `replay failed at step ${r.replay.step}; the AI ran it` } : {}),
        ...(r.errorMessage || failed ? { reason: r.errorMessage ?? failed?.errorMessage ?? failed?.observed, failedStep: failed?.index } : {}),
        ...(r.failureCategory && r.outcome !== 'passed' ? { category: r.failureCategory, hint: FAILURE_CATEGORY_HINTS[r.failureCategory] } : {}),
        ...(r.data && Object.keys(r.data).length ? { data: r.data } : {}),
        ...(r.menuItems?.length ? { menuItems: r.menuItems } : {}),
        ...(r.forms?.length ? { forms: r.forms } : {}),
      };
    }),
  };
}


export interface RunComparison {
  previous: string;
  /** Did not pass before, passes now. */
  fixed: string[];
  /** Passed before, does not pass now. */
  regressed: string[];
  /** Did not pass either time. */
  stillFailing: string[];
  /** No comparable outcome in the previous run. */
  added: string[];
  unchanged: number;
}

/** How a run's outcomes changed against an earlier run. Skipped and interrupted cases establish no verdict. */
export function compareResults(current: TestResult[], previous: TestResult[], previousId: string): RunComparison {
  const key = (r: TestResult) => JSON.stringify([r.testCaseId, r.iteration?.row ?? 1, r.testPointId, r.company]);
  const comparable = (r: TestResult) => !r.interrupted && r.outcome !== 'skipped' && r.executionMode !== 'diagnostic' &&
    (!r.executionState || r.executionState === 'completed');
  const before = new Map(previous.filter(comparable).map((r) => [key(r), r.outcome]));
  const out: RunComparison = { previous: previousId, fixed: [], regressed: [], stillFailing: [], added: [], unchanged: 0 };
  for (const r of current) {
    if (!comparable(r)) continue;
    const was = before.get(key(r));
    const label = r.iteration && r.iteration.count > 1 ? `${r.testCaseId} (row ${r.iteration.row})` : r.testCaseId;
    if (was === undefined) out.added.push(label);
    else if (was !== 'passed' && r.outcome === 'passed') out.fixed.push(label);
    else if (was === 'passed' && r.outcome !== 'passed') out.regressed.push(label);
    else if (r.outcome !== 'passed') out.stillFailing.push(label);
    else out.unchanged++;
  }
  return out;
}

/** Derive the entire rerun selection from the saved results, never from tool-supplied arguments. */
export function rerunSelection(results: TestResult[]) {
  const failed = results.filter((r) => r.interrupted || r.outcome === 'failed' || r.outcome === 'blocked');
  const cases = [...new Set(failed.map((r) => r.testCaseId))];
  const caseRows = [...new Set(failed.flatMap((r) => r.iteration && r.iteration.count > 1 ? [`${r.testCaseId}:${r.iteration.row}`] : []))];
  return { cases, caseRows };
}

/** Recover flags from older reports, including Commander's --flag=value syntax. */
export function runSource(args: readonly string[]): RunSource | undefined {
  const local = argvValue(args, '--local');
  if (local) return { source: 'local', local };
  const plan = argvValue(args, '--plan');
  const suite = argvValue(args, '--suite');
  return plan && suite ? { source: 'devops', plan, suite } : undefined;
}

/** A legacy run without --local used Azure, but its old profile defaults cannot be reconstructed for a rerun. */
export function savedRunSource({ source, args = [] }: Pick<RunMeta, 'source' | 'args'>) {
  const resolved = source ?? runSource(args);
  const devops = resolved ? resolved.source === 'devops' : args.includes('run') && !args.some((a) => a === '--local' || a.startsWith('--local='));
  return { resolved, devops };
}
