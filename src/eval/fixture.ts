import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { AppConfig } from '../config/index.js';
import { SECRET_NAME } from '../config/dotenv-check.js';
import { secretForms } from '../d365fo/login.js';
import type { ODataQuery, ODataResult } from '../d365fo/odata.js';
import type { LlmCompleteResponse } from '../llm/types.js';
import type { McpToolDescriptor } from '../mcp/manager.js';
import type { StepStatus, TestCase } from '../testing/types.js';

/**
 * A recorded test-case run, used to check verdicts offline. A capture is the raw recording of a real run (it holds
 * business data and stays on the machine that made it); a fixture is a capture with that data scrubbed out and the
 * verdict a person knows to be right. Model requests are not kept: only what the model and the browser returned.
 */
export const EVAL_VERSION = 1;

export interface RecordedError { name: string; message: string; status?: number }

/** `at`: milliseconds from the start of the case to when the answer came back, so a replay can reproduce the time budget. */
export type EvalEvent = { at?: number } & (
  | { type: 'model'; response?: LlmCompleteResponse; error?: RecordedError }
  | { type: 'tool'; server: string; tool: string; args: Record<string, unknown>; result?: { content: unknown; isError: boolean }; error?: RecordedError }
  | { type: 'odata'; query: ODataQuery; result?: ODataResult; error?: RecordedError });

export interface Verdict {
  outcome: StepStatus;
  /** [step index, status] for each recorded step, in index order. */
  steps: Array<[number, StepStatus]>;
  errorMessage?: string;
}

interface Recording {
  version: number;
  capturedAt: string;
  testCase: TestCase;
  /** The run's behaviour settings: no secrets, paths or connection details (see behaviourConfig). */
  config: Partial<AppConfig>;
  mcpServers: string[];
  /** What each server listed as its tools, once per case. */
  liveBrowser?: boolean;
  tools: Record<string, McpToolDescriptor[]>;
  /** When each server's tool list came back (ms from the start of the case): the case's time budget starts after it. */
  toolsListedAt?: Record<string, number>;
  /** The custom menu items (KB_DIR/menu-items.json) the run resolved page names with, when there were any. */
  menuItems?: unknown[];
  events: EvalEvent[];
  /** The verdict the run reached when it was captured. */
  observed: Verdict;
}

/** Names that identify the customer and environment, kept only in a capture so scrubbing can find them. */
export interface CaptureContext {
  d365BaseUrl?: string;
  company?: string;
  username?: string;
  azdoOrgUrl?: string;
  azdoProject?: string;
  allowedHosts?: string[];
}

export interface Capture extends Recording {
  kind: 'capture';
  context: CaptureContext;
}

export interface Fixture extends Recording {
  kind: 'fixture';
  id: string;
  title: string;
  /** Made by the generator in scripts, not captured from a real environment. */
  synthetic?: boolean;
  /** The verdict a person confirmed is right for this run. */
  expected: {
    outcome: StepStatus;
    note?: string;
    /** The steps whose right verdict is confirmed, for judging step by step. Without it: every step of a passed case. */
    steps?: Array<[number, StepStatus]>;
  };
}

/** Settings that change what the agent does. Everything else (keys, paths, endpoints, accounts) is left out. */
const BEHAVIOUR = /^(AGENT_|PW_ACTION_TIMEOUT_MS$|PW_TRACE$|D365_BASE_URL$|D365_COMPANY$|D365_ENVIRONMENT_TYPE$|LLM_PROVIDER$|LLM_MODEL$|LLM_API_FORMAT$|LLM_EFFORT$|LLM_MAX_TOKENS$)/;
const NOT_BEHAVIOUR = new Set(['AGENT_REPLAY_DIR', 'AGENT_REPLAY_FIRST', 'AGENT_LEARN_PAGES']);

/** What a secret value is replaced with in a capture, and the password a replay signs in with. */
export const SECRET_PLACEHOLDER = '[secret]';

/**
 * The behaviour settings, plus the sign-in user name (scrubbed later like every name) and, when a password is set,
 * the placeholder: a replay must sign in the way the run did, typing what the recording now shows.
 */
export function behaviourConfig(cfg: AppConfig): Partial<AppConfig> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(cfg)) {
    // A credential is text; a name like AGENT_MAX_TOKENS_PER_TEST that holds a number is a limit, and kept.
    if (!BEHAVIOUR.test(key) || NOT_BEHAVIOUR.has(key) || (SECRET_NAME.test(key) && typeof value === 'string') || value === undefined) continue;
    out[key] = value;
  }
  if (cfg.D365_USERNAME) out.D365_USERNAME = cfg.D365_USERNAME;
  if (cfg.D365_PASSWORD) out.D365_PASSWORD = SECRET_PLACEHOLDER;
  return out as Partial<AppConfig>;
}

/** Every configured value that is a credential (password, key, token, PAT). */
export function secretValues(cfg: Partial<AppConfig> = {}): string[] {
  const values = new Set<string>();
  for (const [key, value] of Object.entries(cfg)) {
    if (typeof value === 'string' && value.trim() && value !== SECRET_PLACEHOLDER && SECRET_NAME.test(key)) values.add(value.trim());
  }
  return [...values];
}

/** Replaces each secret, in every form, in every string of `value`. */
export function redactDeep<T>(value: T, secrets: string[]): T {
  const forms = secrets.flatMap(secretForms).filter((f) => f.length >= 4).sort((a, b) => b.length - a.length);
  if (!forms.length) return value;
  const walk = (v: unknown): unknown => {
    if (typeof v === 'string') return forms.reduce((s, f) => s.split(f).join(SECRET_PLACEHOLDER), v);
    if (Array.isArray(v)) return v.map(walk);
    if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x)]));
    return v;
  };
  return walk(value) as T;
}

/** Every string inside `value`, for checks that must see text as it is, not JSON-escaped. */
export function stringsIn(value: unknown, out: string[] = []): string[] {
  if (typeof value === 'string') out.push(value);
  else if (Array.isArray(value)) for (const v of value) stringsIn(v, out);
  else if (value && typeof value === 'object') for (const v of Object.values(value)) stringsIn(v, out);
  return out;
}

export function verdictOf(result: { outcome: StepStatus; steps: Array<{ index: number; status: StepStatus }>; errorMessage?: string }): Verdict {
  return {
    outcome: result.outcome,
    steps: [...result.steps].sort((a, b) => a.index - b.index).map((s) => [s.index, s.status]),
    ...(result.errorMessage ? { errorMessage: result.errorMessage } : {}),
  };
}

export function errorRecord(e: unknown): RecordedError {
  const err = e instanceof Error ? e : new Error(String(e));
  const status = (e as { status?: unknown } | null)?.status;
  return { name: err.name, message: err.message, ...(typeof status === 'number' ? { status } : {}) };
}

const OUTCOMES = new Set<StepStatus>(['passed', 'failed', 'skipped', 'blocked']);

export function isOutcome(v: unknown): v is StepStatus {
  return typeof v === 'string' && OUTCOMES.has(v as StepStatus);
}

/** Checks the shape a fixture file must have; returns why it cannot be used, or nothing. */
export function fixtureProblem(v: unknown): string | undefined {
  const f = v as Partial<Fixture> | null;
  if (!f || typeof f !== 'object') return 'not a JSON object';
  if (f.kind === ('capture' as never)) return 'a raw capture, not a fixture: scrub it with eval-scrub first';
  if (f.kind !== 'fixture') return 'kind is not "fixture"';
  if (f.version !== EVAL_VERSION) return `version ${String(f.version)} is not supported (expected ${EVAL_VERSION})`;
  if (typeof f.id !== 'string' || !f.id) return 'id is missing';
  if (!f.testCase || !Array.isArray(f.testCase.steps)) return 'testCase is missing';
  if (!Array.isArray(f.events)) return 'events are missing';
  if (!f.expected || !isOutcome(f.expected.outcome)) return 'expected.outcome must be passed, failed, skipped or blocked';
  const steps: unknown = f.expected.steps;
  if (steps !== undefined && !(Array.isArray(steps) && steps.every((s) => Array.isArray(s) && f.testCase!.steps.some((t) => t.index === s[0]) && isOutcome(s[1])))) return 'expected.steps must list [step index, verdict] pairs of this case';
  if (!f.observed || !isOutcome(f.observed.outcome)) return 'observed.outcome is missing';
  return undefined;
}

export interface LoadedFixture { file: string; fixture?: Fixture; problem?: string }

/** Every `*.json` fixture in a folder, sorted by file name. A file that is not a usable fixture is returned with its problem. */
export async function loadFixtures(dir: string): Promise<LoadedFixture[]> {
  const names = (await readdir(dir)).filter((n) => n.endsWith('.json')).sort();
  const out: LoadedFixture[] = [];
  for (const name of names) {
    const file = join(dir, name);
    try {
      const parsed: unknown = JSON.parse(await readFile(file, 'utf8'));
      const problem = fixtureProblem(parsed);
      out.push(problem ? { file, problem } : { file, fixture: parsed as Fixture });
    } catch (e) {
      out.push({ file, problem: `cannot be read: ${(e as Error).message}` });
    }
  }
  return out;
}
