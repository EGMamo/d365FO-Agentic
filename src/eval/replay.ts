import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { AgentOrchestrator } from '../agent/orchestrator.js';
import { parseConfig, type AppConfig } from '../config/index.js';
import { ODataSignInError } from '../d365fo/odata-auth.js';
import { MENU_ITEM_FILE } from '../d365fo/navigation.js';
import type { ODataClient } from '../d365fo/odata.js';
import { LlmHttpError, LlmUnavailableError } from '../llm/errors.js';
import type { LlmCompleteRequest, LlmCompleteResponse, LlmProvider } from '../llm/types.js';
import type { McpTools } from '../mcp/manager.js';
import type { StepStatus } from '../testing/types.js';
import { loadFixtures, verdictOf, type EvalEvent, type Fixture, type RecordedError, type Verdict } from './fixture.js';

type ToolEvent = Extract<EvalEvent, { type: 'tool' }>;
type ODataEvent = Extract<EvalEvent, { type: 'odata' }>;
type ModelEvent = Extract<EvalEvent, { type: 'model' }>;

/**
 * `replay`: no model. The recorded model answers and page results are served back in order, so the run's own code
 * (verdict rules, guardrails, preflight) decides the verdict again. Free and deterministic: runs in CI.
 * `model`: the configured model drives the case again against the recorded pages, to measure how often it reaches
 * the right verdict. Costs model calls.
 */
export type EvalMode = 'replay' | 'model';

export interface ReplayOptions {
  /** The model for `model` mode. Without it the recorded model answers are used. */
  llm?: LlmProvider;
  /** Settings that pick and shape the model in `model` mode (LLM_*), laid over the fixture's. */
  llmConfig?: Partial<AppConfig>;
  /**
   * Follows the recorded answers with the current settings, and shows each request with the answer it gets. Every turn
   * is held to the pages recorded for it, so a call the recording does not have cannot shift the pages of later turns.
   */
  onAnswer?: (req: LlmCompleteRequest, res: LlmCompleteResponse) => void;
}

export interface ReplayResult {
  verdict?: Verdict;
  /** The case could not finish (for example it asked the model more times than were recorded). */
  error?: string;
  /** Where the replayed run did something the recorded run did not. */
  divergences: string[];
}

function rebuild(e: RecordedError): Error {
  if (e.name === 'LlmUnavailableError') return new LlmUnavailableError(e.message, e.status);
  if (e.name === 'LlmHttpError' && e.status !== undefined) return new LlmHttpError(e.message, e.status);
  const err = e.name === 'ODataSignInError' ? new ODataSignInError(e.message) : new Error(e.message);
  err.name = e.name;
  return err;
}

/** Equal as stored in a fixture: a key holding `undefined` is the same as no key (JSON drops both). */
const sameJson = (a: unknown, b: unknown) => isDeepStrictEqual(JSON.parse(JSON.stringify(a) ?? 'null'), JSON.parse(JSON.stringify(b) ?? 'null'));

const notRecorded = (what: string) => ({ content: [{ type: 'text', text: `Replay: ${what} is not in the recording.` }], isError: true });

function short(args: unknown): string {
  const s = JSON.stringify(args) ?? '';
  return s.length > 120 ? `${s.slice(0, 120)}…` : s;
}

function describe(e: EvalEvent): string {
  if (e.type === 'model') return `model answer ${e.response?.toolCalls.map((c) => c.name).join(', ') || e.error?.message || 'text'}`;
  if (e.type === 'tool') return `${e.tool} ${short(e.args)}`;
  return `OData query ${short(e.query)}`;
}

/**
 * The recorded run, served back. In `replay` mode it is strict: calls must come in the recorded order (model
 * answers, browser calls and OData queries together) with the recorded arguments. In `model` mode a browser call
 * with other arguments gets the closest recorded result, and order is not checked.
 */
class RecordedRun {
  private used = new Set<number>();
  /** The browser or OData answer served last: the page the case is on in the recording. */
  private at = -1;
  private orderReported = false;
  /** When following the recorded answers: where the next one stands, which this turn's calls must not pass. */
  private end = Infinity;
  /** The recorded run's time: when the last answer served came back. */
  private time = 0;

  constructor(private events: EvalEvent[], private tools: Fixture['tools'], private toolsListedAt: Record<string, number>, private strict: boolean, private divergences: string[], private onAnswer?: ReplayOptions['onAnswer']) {
    if (onAnswer) this.turnFrom(-1);
  }

  /** Starts the turn after the answer at `i`: its calls come before the next recorded answer. */
  private turnFrom(i: number): void {
    this.at = i;
    const next = this.events.findIndex((e, n) => n > i && e.type === 'model');
    this.end = next < 0 ? this.events.length : next;
  }

  private first(match: (e: EvalEvent) => boolean): number {
    return this.events.findIndex((e, n) => !this.used.has(n) && match(e));
  }

  /**
   * The next unused answer after the one served last. Answers the run skipped show the page as it was earlier, so in a
   * model run the latest one up to now is served again instead; a strict replay takes the skipped one and reports the order.
   */
  private next(match: (e: EvalEvent) => boolean): number {
    const i = this.events.findIndex((e, n) => n > this.at && n < this.end && !this.used.has(n) && match(e));
    if (i >= 0) return i;
    return this.strict ? this.first(match) : this.events.reduce((last, e, n) => (n <= this.at && match(e) ? n : last), -1);
  }

  private take(i: number, used = true): EvalEvent {
    if (this.strict && !this.orderReported) {
      const skipped = this.events.findIndex((_e, n) => n < i && !this.used.has(n));
      if (skipped >= 0) {
        this.orderReported = true;
        this.divergences.push(`${describe(this.events[i])} came before ${describe(this.events[skipped])}, against the recorded order`);
      }
    }
    if (used) this.used.add(i);
    if (this.events[i].type !== 'model' && (this.strict || i > this.at)) this.at = i;
    this.time = Math.max(this.time, this.events[i].at ?? this.time);
    return this.events[i];
  }

  /** The clock for the case's time budget: in `replay` mode the recorded time, so a case that ran out of time does again. */
  clock(): (() => number) | undefined {
    return this.strict ? () => this.time : undefined;
  }

  llm(): LlmProvider {
    return {
      name: 'recording',
      complete: async (req) => {
        const i = this.first((e) => e.type === 'model');
        if (i < 0) {
          this.divergences.push('the run asked the model more often than recorded');
          throw new LlmUnavailableError('Replay: no recorded model answer is left.');
        }
        const e = this.take(i) as ModelEvent;
        if (this.onAnswer) this.turnFrom(i);
        if (e.error) throw rebuild(e.error);
        this.onAnswer?.(req, e.response!);
        return structuredClone(e.response!);
      },
    };
  }

  mcp(): McpTools {
    return {
      listTools: async (server) => {
        // The case's time budget starts after tool discovery, as it did in the recorded run.
        this.time = Math.max(this.time, this.toolsListedAt[server] ?? this.time);
        return structuredClone(this.tools[server] ?? []);
      },
      callTool: async (server, tool, args) => {
        const named = (e: EvalEvent): e is ToolEvent => e.type === 'tool' && e.server === server && e.tool === tool;
        // `element` only describes the target in words, and each model words it differently.
        const key = (a: Record<string, unknown>) => (this.strict ? a : { ...a, element: undefined });
        let i = this.next((e) => named(e) && sameJson(key(e.args), key(args)));
        if (i >= 0) return answer(this.take(i) as ToolEvent);
        if (this.strict) {
          i = this.next(named);
          if (i >= 0) this.divergences.push(`${tool} was called with ${short(args)}; the recording has ${short((this.events[i] as ToolEvent).args)}`);
          this.divergences.push(`${server}/${tool} ${short(args)} is not in the recording`);
          return notRecorded(`this ${tool} call`);
        }
        // The closest answer stays unused: the call it was recorded for may still come. Following the recorded answers,
        // one from an earlier turn would show another action's result.
        i = this.next(named);
        if (i < 0 || (this.onAnswer && i <= this.at)) {
          this.divergences.push(`${server}/${tool} ${short(args)} is not in the recording`);
          return notRecorded(`this ${tool} call`);
        }
        this.divergences.push(`${tool} was called with ${short(args)}; the recording has ${short((this.events[i] as ToolEvent).args)}`);
        return answer(this.take(i, false) as ToolEvent);
      },
    };
  }

  odata(): Pick<ODataClient, 'query'> {
    return {
      query: async (query) => {
        const i = this.next((e) => e.type === 'odata' && sameJson(e.query, query));
        if (i < 0) {
          this.divergences.push(`OData query ${short(query)} is not in the recording`);
          throw new ODataSignInError('Replay: this query is not in the recording.');
        }
        const e = this.take(i) as ODataEvent;
        if (e.error) throw rebuild(e.error);
        return structuredClone(e.result!);
      },
    };
  }

  /** Recorded events of a kind that the replay never used. */
  unused(type: EvalEvent['type']): number {
    return this.events.filter((e, n) => e.type === type && !this.used.has(n)).length;
  }
}

function answer(e: ToolEvent): { content: unknown; isError: boolean } {
  if (e.error) throw rebuild(e.error);
  return structuredClone(e.result ?? { content: [], isError: false });
}

/** The fixture's settings over the defaults, with nothing read from or written to the user's folders. */
function replayConfig(f: Fixture, dir: string, llmConfig: Partial<AppConfig> = {}): AppConfig {
  return {
    ...parseConfig({}),
    ...f.config,
    ...llmConfig,
    REPORT_DIR: dir,
    KB_DIR: join(dir, 'knowledge'),
    AGENT_REPLAY_DIR: undefined,
    AGENT_REPLAY_FIRST: false,
    AGENT_LEARN_PAGES: false,
    AGENT_VERBOSE: false,
  };
}

export async function replayFixture(f: Fixture, opts: ReplayOptions = {}): Promise<ReplayResult> {
  const divergences: string[] = [];
  const strict = !opts.llm && !opts.onAnswer;
  const run = new RecordedRun(f.events, f.tools ?? {}, f.toolsListedAt ?? {}, strict, divergences, opts.llm ? undefined : opts.onAnswer);
  const dir = await mkdtemp(join(tmpdir(), 'd365fo-eval-'));
  try {
    const cfg = replayConfig(f, dir, strict ? {} : opts.llmConfig);
    if (f.menuItems) {
      await mkdir(cfg.KB_DIR, { recursive: true });
      await writeFile(join(cfg.KB_DIR, MENU_ITEM_FILE), JSON.stringify(f.menuItems), 'utf8');
    }
    const orchestrator = new AgentOrchestrator({ cfg, llm: opts.llm ?? run.llm(), mcp: run.mcp(), mcpServers: f.mcpServers, odata: run.odata(), ...(run.clock() ? { clock: run.clock() } : {}) });
    const result = await orchestrator.runTestCase(structuredClone(f.testCase));
    if (strict) {
      if (run.unused('model')) divergences.push(`${run.unused('model')} recorded model answer(s) were not used`);
      if (run.unused('tool')) divergences.push(`${run.unused('tool')} recorded browser call(s) were not made`);
      if (run.unused('odata')) divergences.push(`${run.unused('odata')} recorded OData quer(ies) were not made`);
    }
    return { verdict: verdictOf(result), divergences };
  } catch (e) {
    return { error: (e as Error).message, divergences };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

export interface EvalCase {
  id: string;
  file: string;
  synthetic: boolean;
  expected: StepStatus;
  /** The verdict when the run was captured. */
  recorded: StepStatus;
  replayed?: StepStatus;
  correct: boolean;
  /** Replayed as passed, but the right verdict is not passed: the error that hides a defect. */
  falsePass: boolean;
  /** Replayed as failed or blocked, but the case should pass. */
  falseFail: boolean;
  divergences: string[];
  error?: string;
}

export interface EvalReport {
  mode: EvalMode;
  dir: string;
  total: number;
  correct: number;
  /** correct / total, 0..1 (1 when there are no cases). */
  accuracy: number;
  falsePasses: number;
  falseFails: number;
  /** Cases whose replay did not follow the recording (`replay` mode only; expected in `model` mode). */
  divergent: number;
  unusable: Array<{ file: string; problem: string }>;
  cases: EvalCase[];
}

export async function runEval(dir: string, opts: ReplayOptions = {}): Promise<EvalReport> {
  const loaded = await loadFixtures(dir);
  const cases: EvalCase[] = [];
  const unusable: EvalReport['unusable'] = [];
  for (const { file, fixture, problem } of loaded) {
    if (!fixture) {
      unusable.push({ file, problem: problem ?? 'unknown problem' });
      continue;
    }
    const r = await replayFixture(fixture, opts);
    const replayed = r.verdict?.outcome;
    const expected = fixture.expected.outcome;
    cases.push({
      id: fixture.id, file, synthetic: fixture.synthetic === true, expected, recorded: fixture.observed.outcome,
      ...(replayed ? { replayed } : {}),
      correct: replayed === expected,
      falsePass: replayed === 'passed' && expected !== 'passed',
      falseFail: expected === 'passed' && replayed !== undefined && replayed !== 'passed',
      divergences: r.divergences,
      ...(r.error ? { error: r.error } : {}),
    });
  }
  const correct = cases.filter((c) => c.correct).length;
  return {
    mode: opts.llm ? 'model' : 'replay',
    dir,
    total: cases.length,
    correct,
    accuracy: cases.length ? correct / cases.length : 1,
    falsePasses: cases.filter((c) => c.falsePass).length,
    falseFails: cases.filter((c) => c.falseFail).length,
    divergent: cases.filter((c) => c.divergences.length > 0).length,
    unusable,
    cases,
  };
}

/**
 * `replay` mode fails on any wrong verdict, divergence or unreadable fixture: the code changed how a recorded run
 * ends. `model` mode fails only on a false pass (or an unreadable fixture): a model that passes a broken case is the
 * error that matters; other misses are reported as accuracy.
 */
export function evalFailed(r: EvalReport): boolean {
  if (r.unusable.length) return true;
  if (r.mode === 'model') return r.falsePasses > 0;
  return r.correct < r.total || r.divergent > 0 || r.cases.some((c) => c.error);
}

export function formatEval(r: EvalReport): string {
  const lines = [`Verdict check (${r.mode === 'model' ? 'with the model' : 'recorded answers, no model'}) on ${r.total} fixture(s) in ${r.dir}`];
  for (const c of r.cases) {
    const mark = c.correct && !c.divergences.length && !c.error ? 'ok  ' : c.correct ? 'warn' : 'FAIL';
    const label = c.falsePass ? ' FALSE PASS' : c.falseFail ? ' false fail' : '';
    lines.push(`  ${mark} ${c.id}${c.synthetic ? ' (synthetic)' : ''}: expected ${c.expected}, got ${c.replayed ?? 'no verdict'}${label}`);
    if (c.error) lines.push(`       error: ${c.error}`);
    for (const d of c.divergences.slice(0, 5)) lines.push(`       ${d}`);
    if (c.divergences.length > 5) lines.push(`       … and ${c.divergences.length - 5} more`);
  }
  for (const u of r.unusable) lines.push(`  skip ${u.file}: ${u.problem}`);
  lines.push(`Accuracy ${(r.accuracy * 100).toFixed(1)}% (${r.correct}/${r.total}), false passes ${r.falsePasses}, false fails ${r.falseFails}, diverged ${r.divergent}${r.unusable.length ? `, unusable ${r.unusable.length}` : ''}`);
  if (r.total < 10) lines.push(`Note: ${r.total} fixture(s). Capture at least 10 real runs with known verdicts for a meaningful score (docs/eval.md).`);
  return lines.join('\n');
}
