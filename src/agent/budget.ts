import type { LlmCompleteResponse, LlmProvider, LlmTool } from '../llm/types.js';
import type { TestCase } from '../testing/types.js';

/**
 * The turns, time and new tokens one case may use. The model reads the case and proposes them; the app keeps the proposal
 * between a floor and a ceiling derived from the number of steps, so a bad answer can neither starve a case nor run away.
 */
export interface CaseBudget {
  turns: number;
  timeMs: number;
  tokens: number;
  /** Where the numbers came from, for the log and the report. */
  source: 'model' | 'default';
  reason?: string;
  /** Tokens the sizing call used, so they count toward the case's usage and cost. */
  usage?: LlmCompleteResponse['usage'];
}

/** What live cases on a strong model took per step: the baseline the model is shown and the default when it gives no answer. */
export const PER_STEP = { turns: 14, seconds: 90, tokens: 120_000 } as const;
/** A step can need at least this much, and never gets more than this (a multiple of the baseline). */
const FLOOR = { turns: 6, seconds: 30, tokens: 30_000 } as const;
const CEILING_FACTOR = 2.5;

export function defaultBudget(stepCount: number, over: { turns?: number; timeMs?: number; tokens?: number } = {}): CaseBudget {
  const n = Math.max(1, stepCount);
  return {
    turns: over.turns ?? n * PER_STEP.turns,
    timeMs: over.timeMs ?? n * PER_STEP.seconds * 1000,
    tokens: over.tokens ?? n * PER_STEP.tokens,
    source: 'default',
  };
}

const BUDGET_TOOL: LlmTool = {
  name: 'set_budget',
  description: 'Set the budget for running this test case.',
  inputSchema: {
    type: 'object',
    required: ['turns', 'seconds', 'tokens', 'reason'],
    properties: {
      turns: { type: 'number', description: 'Model turns the whole case may use.' },
      seconds: { type: 'number', description: 'Wall-clock seconds the whole case may take.' },
      tokens: { type: 'number', description: 'New tokens (input minus cache reads, plus output) the whole case may use.' },
      reason: { type: 'string', description: 'One sentence: what makes this case cheap or expensive.' },
    },
  },
};

const clamp = (value: number, min: number, max: number): number => Math.min(max, Math.max(min, Math.round(value)));

/** Keeps a proposal inside the bounds for a case of this many steps. */
export function boundBudget(proposal: Record<string, unknown>, stepCount: number): Pick<CaseBudget, 'turns' | 'timeMs' | 'tokens'> | undefined {
  const turns = Number(proposal.turns);
  const seconds = Number(proposal.seconds);
  const tokens = Number(proposal.tokens);
  if (![turns, seconds, tokens].every((v) => Number.isFinite(v) && v > 0)) return undefined;
  const n = Math.max(1, stepCount);
  return {
    turns: clamp(turns, n * FLOOR.turns, n * PER_STEP.turns * CEILING_FACTOR),
    timeMs: clamp(seconds, n * FLOOR.seconds, n * PER_STEP.seconds * CEILING_FACTOR) * 1000,
    tokens: clamp(tokens, n * FLOOR.tokens, n * PER_STEP.tokens * CEILING_FACTOR),
  };
}

function budgetPrompt(tc: TestCase): string {
  const n = tc.steps.length;
  return [
    'Set the budget for running this Dynamics 365 Finance and Operations test case through a browser. Read the steps and judge how heavy they are.',
    '',
    `Baseline from live runs, per step: about ${PER_STEP.turns} model turns, ${PER_STEP.seconds} seconds and ${PER_STEP.tokens.toLocaleString('en')} new tokens. For ${n} step(s) that is ${n * PER_STEP.turns} turns, ${n * PER_STEP.seconds} seconds and ${(n * PER_STEP.tokens).toLocaleString('en')} tokens.`,
    'Go above the baseline for a step that opens a dialog and fills several fields, adds lines to a grid, posts or confirms a document, waits for a batch or workflow, looks up data in several places, or needs a value from another case.',
    'Go below it for a step that only opens a page or checks a value that is already on screen.',
    `Stay between ${FLOOR.turns} and ${Math.round(PER_STEP.turns * CEILING_FACTOR)} turns, ${FLOOR.seconds} and ${Math.round(PER_STEP.seconds * CEILING_FACTOR)} seconds, ${FLOOR.tokens.toLocaleString('en')} and ${Math.round(PER_STEP.tokens * CEILING_FACTOR).toLocaleString('en')} tokens per step. Call set_budget once.`,
    '',
    `Test case #${tc.id}: ${tc.title}`,
    tc.preconditions ? `Preconditions: ${tc.preconditions}` : '',
    ...tc.steps.map((s) => `${s.index}. ${s.action}${s.expected ? ` — Expected: ${s.expected}` : ''}`),
  ].filter(Boolean).join('\n');
}

/**
 * Asks the model to size the budget for this case. A limit the operator set explicitly is used as set, and any failure
 * (no answer, an unusable answer, the provider down) falls back to the per-step defaults.
 */
export async function planBudget(
  tc: TestCase,
  llm: LlmProvider,
  over: { turns?: number; timeMs?: number; tokens?: number },
  signal?: AbortSignal,
): Promise<CaseBudget> {
  const fallback = defaultBudget(tc.steps.length, over);
  if (over.turns !== undefined && over.timeMs !== undefined && over.tokens !== undefined) return fallback;
  try {
    const response = await llm.complete({
      system: 'You size the time and token budget of automated test runs. Answer only by calling set_budget.',
      messages: [{ role: 'user', content: budgetPrompt(tc) }],
      tools: [BUDGET_TOOL],
      // Room for the model to think before it answers: current models always think, and a cut-off answer is no answer.
      maxTokens: 2048,
      effort: 'low',
      signal,
    });
    const call = response.toolCalls.find((c) => c.name === BUDGET_TOOL.name);
    const bounded = call ? boundBudget(call.arguments as Record<string, unknown>, tc.steps.length) : undefined;
    const used = response.usage ? { usage: response.usage } : {};
    if (!bounded) return { ...fallback, ...used };
    const reason = typeof call?.arguments?.reason === 'string' ? call.arguments.reason.replace(/\s+/g, ' ').trim().slice(0, 200) : undefined;
    return {
      turns: over.turns ?? bounded.turns,
      timeMs: over.timeMs ?? bounded.timeMs,
      tokens: over.tokens ?? bounded.tokens,
      source: 'model',
      ...(reason ? { reason } : {}),
      ...used,
    };
  } catch {
    signal?.throwIfAborted();
    return fallback;
  }
}
