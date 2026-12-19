import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { AgentOrchestrator } from '../agent/orchestrator.js';
import { parseConfig, type AppConfig } from '../config/index.js';
import { ODataSignInError } from '../d365fo/odata-auth.js';
import type { ODataClient } from '../d365fo/odata.js';
import { LlmHttpError, LlmUnavailableError } from '../llm/errors.js';
import type { LlmProvider } from '../llm/types.js';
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

/** The recorded browser. Strict in `replay` mode (exact calls); in `model` mode a call with other arguments gets the closest recorded result. */
class RecordedBrowser {
  private used = new Set<number>();
  constructor(private events: ToolEvent[], private tools: Fixture['tools'], private lenient: boolean, private divergences: string[]) {}

  mcp(): McpTools {
    return {
      listTools: async (server) => structuredClone(this.tools[server] ?? []),
      callTool: async (server, tool, args) => {
        const free = (e: ToolEvent, i: number) => !this.used.has(i) && e.server === server && e.tool === tool;
        let i = this.events.findIndex((e, n) => free(e, n) && sameJson(e.args, args));
        if (i < 0) {
          i = this.events.findIndex(free);
          if (i >= 0) this.divergences.push(`${tool} was called with ${short(args)}; the recording has ${short(this.events[i].args)}`);
        }
        if (i < 0 && this.lenient) {
          const last = this.events.map((e, n) => [e, n] as const).filter(([e]) => e.server === server && e.tool === tool).at(-1);
          if (last) return this.answer(last[0]);
        }
        if (i < 0) {
          this.divergences.push(`${server}/${tool} ${short(args)} is not in the recording`);
          return notRecorded(`this ${tool} call`);
        }
        this.used.add(i);
        return this.answer(this.events[i]);
      },
    };
  }

  private answer(e: ToolEvent): { content: unknown; isError: boolean } {
    if (e.error) throw rebuild(e.error);
    return structuredClone(e.result ?? { content: [], isError: false });
  }

  unused(): number {
    return this.events.length - this.used.size;
  }
}

class RecordedData {
  private used = new Set<number>();
  constructor(private events: ODataEvent[], private divergences: string[]) {}

  odata(): Pick<ODataClient, 'query'> {
    return {
      query: async (query) => {
        const i = this.events.findIndex((e, n) => !this.used.has(n) && sameJson(e.query, query));
        if (i < 0) {
          this.divergences.push(`OData query ${short(query)} is not in the recording`);
          throw new ODataSignInError('Replay: this query is not in the recording.');
        }
        this.used.add(i);
        const e = this.events[i];
        if (e.error) throw rebuild(e.error);
        return structuredClone(e.result!);
      },
    };
  }

  unused(): number {
    return this.events.length - this.used.size;
  }
}

class RecordedModel {
  private next = 0;
  constructor(private events: ModelEvent[], private divergences: string[]) {}

  llm(): LlmProvider {
    return {
      name: 'recording',
      complete: async () => {
        const e = this.events[this.next++];
        if (!e) {
          this.divergences.push('the run asked the model more often than recorded');
          throw new LlmUnavailableError('Replay: no recorded model answer is left.');
        }
        if (e.error) throw rebuild(e.error);
        return structuredClone(e.response!);
      },
    };
  }

  unused(): number {
    return Math.max(0, this.events.length - this.next);
  }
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
    // A wall-clock limit would make the result depend on how fast this machine is.
    AGENT_TEST_TIMEOUT_MS: undefined,
  };
}

export async function replayFixture(f: Fixture, opts: ReplayOptions = {}): Promise<ReplayResult> {
  const divergences: string[] = [];
  const browser = new RecordedBrowser(f.events.filter((e): e is ToolEvent => e.type === 'tool'), f.tools ?? {}, Boolean(opts.llm), divergences);
  const data = new RecordedData(f.events.filter((e): e is ODataEvent => e.type === 'odata'), divergences);
  const model = new RecordedModel(f.events.filter((e): e is ModelEvent => e.type === 'model'), divergences);
  const dir = await mkdtemp(join(tmpdir(), 'd365fo-eval-'));
  try {
    const cfg = replayConfig(f, dir, opts.llm ? opts.llmConfig : {});
    const orchestrator = new AgentOrchestrator({ cfg, llm: opts.llm ?? model.llm(), mcp: browser.mcp(), mcpServers: f.mcpServers, odata: data.odata() });
    const result = await orchestrator.runTestCase(structuredClone(f.testCase));
    if (!opts.llm) {
      if (model.unused()) divergences.push(`${model.unused()} recorded model answer(s) were not used`);
      if (browser.unused()) divergences.push(`${browser.unused()} recorded browser call(s) were not made`);
      if (data.unused()) divergences.push(`${data.unused()} recorded OData quer(ies) were not made`);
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
