import type { FailureCategory } from './triage.js';

/**
 * Shared test-case model used across DevOps ingestion, local test files, and
 * the agent's planning loop. Kept minimal on purpose — an MVP.
 */
export interface TestStep {
  index: number;
  action: string;
  expected?: string;
  /** Azure DevOps step id and action path, retained for nested shared steps and iteration publishing. */
  adoId?: number;
  actionPath?: string;
  sharedStepId?: number;
}

export interface AzurePoint { id: number; configurationId?: string; name?: string }
export type ExecutionMode = 'live' | 'diagnostic' | 'replay';
export type ExecutionState = 'completed' | 'interrupted' | 'error';

export interface TestCase {
  points?: AzurePoint[];
  configurationId?: string;
  id: string; // stable id (DevOps workItemId or file name)
  source: 'devops' | 'local';
  title: string;
  area?: string;
  module?: string; // F&O module hint, e.g. "Accounts payable"
  priority?: number;
  tags?: string[];
  preconditions?: string;
  steps: TestStep[];
  legalEntity?: string;
  rev?: number;
  /** Azure DevOps test point for this case in the suite. Planned results are rejected without it. */
  testPointId?: number;
  url?: string;
  /** The unexpanded/unsubstituted steps and every local/shared parameter source, used to select another data row. */
  sourceSteps?: TestStep[];
  parameterData?: Array<{ names: string[]; rows: Array<Record<string, string>> }>;
  /** Dependencies that could not be loaded completely. Such a case must be blocked before browser execution. */
  problems?: string[];
  /** Azure DevOps parameter values already filled into the steps (the selected data row), and the `@Name`s that have no value. */
  parameters?: {
    row: number;
    rows: number;
    filled: string[];
    unresolved: string[];
    /** Not filled from another case. A value belongs to the case that created it. */
    carried?: Array<{ name: string; from: string }>;
  };
  /**
   * Values that earlier cases of this run recorded when they passed. `named`: the case names that earlier case by its
   * code ("the purchase order number assigned in TC-S2P-083"). Shown to the agent; nothing is substituted.
   */
  priorValues?: Array<{ from: string; name: string; value: string; named: boolean; /** Given by hand for this run. */ given?: true }>;
}

export type StepStatus = 'passed' | 'failed' | 'skipped' | 'blocked';
export type RunState = 'pending' | 'running' | 'retrying' | 'completed' | 'failed' | 'blocked';

export type StepCause = 'not_found' | 'no_access' | 'sign_in' | 'missing_data' | 'other';

export interface StepResult {
  index: number;
  status: StepStatus;
  observed?: string;
  /** For a passed step with an expected result: true when the agent checked it against the page. */
  verified?: boolean;
  /** Why a failed or blocked step could not be done, as reported by the agent. */
  cause?: StepCause;
  errorMessage?: string;
  screenshotPath?: string;
  /** Azure DevOps action path of this step (nested shared steps included). */
  actionPath?: string;
  durationMs: number;
}

export interface CaseUsage {
  turns: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  /** Time spent waiting for the model, the rest of durationMs is mostly the browser. */
  modelMs: number;
  /** Estimated cost in US dollars; absent when the model has no known price and LLM_PRICE is not set. */
  costUsd?: number;
  /** `list`: Anthropic's list prices for the model. `configured`: the prices in LLM_PRICE. */
  priceSource?: 'list' | 'configured';
}

export interface TestResult {
  runId?: string;
  profileId?: string;
  company?: string;
  executionMode?: ExecutionMode;
  executionState?: ExecutionState;
  caseFingerprint?: string;
  configurationId?: string;
  verification?: { required: number[]; verified: number[] };
  metrics?: { browserMs: number; lookupMs: number; snapshots: number; actions: number; repeated?: number; held?: number };
  testCaseId: string;
  title: string;
  /** Work-item revision and suite test point, copied from the case so a planned result can be published. */
  rev?: number;
  testPointId?: number;
  /** 1-based parameter row and total row count. The case id itself stays stable across iterations. */
  iteration?: { row: number; count: number };
  outcome: StepStatus;
  runState: RunState;
  startedAt: string;
  finishedAt: string;
  durationMs: number;
  steps: StepResult[];
  artifacts: string[]; // absolute paths to screenshots / traces / logs / generated replay files
  specFile?: string;
  dataFile?: string;
  archivedSpecFile?: string;
  archivedDataFile?: string;
  errorMessage?: string;
  /** Why the test did not pass (see `classifyFailure`). Absent for passed and skipped tests. */
  failureCategory?: FailureCategory;
  learnings?: string[];
  /** Tool calls the guardrails refused (disallowed tool, off-limits URL, wrong legal entity). */
  policyBlocks?: string[];
  /** Tool calls that exceeded their time budget (AGENT_TOOL_TIMEOUT_MS / AGENT_NAV_TIMEOUT_MS). */
  timeouts?: string[];
  /** Values the agent saved with `record_value` (created ids, generated numbers). Never secrets. */
  data?: Record<string, string>;
  /**
   * The F&O menu items the case opened (`mi=` in the page URL after each browser action), by navigation or by clicking,
   * each once in the order first opened. Absent in results saved before this was recorded.
   */
  menuItems?: string[];
  /**
   * The F&O forms and dialogs the case opened, by form name, read from the page itself: also those that do not change
   * the URL. Absent when the page could not be read.
   */
  forms?: string[];
  /**
   * Values the agent chose for parameters the test case leaves unset, to suggest saving to the test case's parameter
   * values. `odata`: the value appeared in what F&O returned to a query; `agent`: it did not (chosen another way).
   */
  suggestedParameters?: Array<{ name: string; value: string; source: 'odata' | 'agent'; how?: string }>;
  /**
   * The case was first replayed from the recorded Playwright code of its last passing run, without the AI.
   * `passed`: that replay is the result. `failed`: the AI then ran the case (step and error say where the replay stopped).
   */
  replay?: { outcome: 'passed' | 'failed'; step?: number; error?: string };
  /** Model turns and tokens the case used, to see what a case costs and whether prompt caching works. */
  usage?: CaseUsage;
  /** True when Ctrl+C stopped the run during this case: not a verdict, never learned from or uploaded. */
  interrupted?: boolean;
  attemptCount?: number;
  firstOutcome?: StepStatus;
  previousOutcome?: StepStatus;
  retryHistory?: Array<{
    attempt: number;
    outcome: StepStatus;
    runState: RunState;
    startedAt: string;
    finishedAt: string;
    durationMs: number;
    retryReason?: string;
    errorMessage?: string;
  }>;
}
