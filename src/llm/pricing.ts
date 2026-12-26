import { parseClaudeModel } from './models.js';
import type { LlmCompleteResponse } from './types.js';

/**
 * What a model call costs, in US dollars, from the tokens it reports. An estimate: it uses Anthropic's list prices
 * (https://platform.claude.com/docs/en/about-claude/pricing, read 2026-12-26), or the prices set in LLM_PRICE for a
 * company gateway or a negotiated rate. Cloud platforms and US-only inference can cost more, and a gateway may bill
 * its own way, so the Results page calls it an estimate and says which prices it used.
 */

/** US dollars per million tokens. `cacheWrite` is the 5-minute cache, the one this app asks for. */
export interface Price {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

export interface ModelPrice extends Price {
  source: 'list' | 'configured';
  /** Haiku 5.5: a request whose prompt (all input, cached or not) is over this many tokens pays `longPrompt`. */
  longPromptOver?: number;
  longPrompt?: Price;
}

const p = (input: number, output: number, cacheRead: number, cacheWrite = input * 1.25): Price => ({ input, output, cacheRead, cacheWrite });

/** List prices by family and version. Versions not listed (older, retired or unknown) get no estimate. */
const LIST: Array<{ family: string; versions: number[]; price: Price; longPromptOver?: number; longPrompt?: Price }> = [
  { family: 'fable', versions: [5.2], price: p(8, 40, 0.2) },
  { family: 'mythos', versions: [5.2], price: p(8, 40, 0.2) },
  { family: 'fable', versions: [5.1], price: p(10, 50, 0.25) },
  { family: 'mythos', versions: [5.1], price: p(10, 50, 0.25) },
  { family: 'fable', versions: [5], price: p(10, 50, 1) },
  { family: 'mythos', versions: [5], price: p(10, 50, 1) },
  { family: 'opus', versions: [5.5, 5.6], price: p(4, 20, 0.2) },
  { family: 'opus', versions: [4.5, 4.6, 4.7, 4.8, 5], price: p(5, 25, 0.5) },
  { family: 'opus', versions: [4, 4.1], price: p(15, 75, 1.5) },
  { family: 'sonnet', versions: [5.5, 5.6], price: p(2, 10, 0.1) },
  { family: 'sonnet', versions: [5], price: p(2, 10, 0.2) },
  { family: 'sonnet', versions: [4, 4.5, 4.6], price: p(3, 15, 0.3) },
  { family: 'haiku', versions: [5.5], price: p(0.1, 0.5, 0.01), longPromptOver: 100_000, longPrompt: p(0.5, 2.5, 0.05) },
  { family: 'haiku', versions: [4.5], price: p(1, 5, 0.1) },
];

/**
 * `LLM_PRICE`: `input,output[,cacheRead[,cacheWrite]]` in US dollars per million tokens. Cache prices left out are
 * charged at the input price, so a gateway whose cache discount is unknown is never under-counted.
 */
export function parsePrice(value: string | undefined): Price | undefined {
  const text = value?.trim();
  if (!text) return undefined;
  const parts = text.split(',').map((s) => s.trim());
  const nums = parts.map(Number);
  if (parts.length < 2 || parts.length > 4 || parts.some((s) => !s) || nums.some((n) => !Number.isFinite(n) || n < 0)) {
    throw new Error('LLM_PRICE takes input,output[,cache read[,cache write]] in US dollars per million tokens, for example 4,20 or 4,20,0.2,5.');
  }
  const [input, output, cacheRead = input, cacheWrite = input] = nums;
  return { input, output, cacheRead, cacheWrite };
}

/** The prices to charge this model at: LLM_PRICE when set, else the list price of a recognised Claude model. */
export function priceFor(model: string | undefined, configured?: string): ModelPrice | undefined {
  const set = parsePrice(configured);
  if (set) return { ...set, source: 'configured' };
  const c = parseClaudeModel(model);
  if (!c) return undefined;
  const row = LIST.find((r) => r.family === c.family && r.versions.includes(c.version));
  if (!row) return undefined;
  return { ...row.price, source: 'list', ...(row.longPromptOver ? { longPromptOver: row.longPromptOver, longPrompt: row.longPrompt } : {}) };
}

type Usage = NonNullable<LlmCompleteResponse['usage']>;

/** The cost of one call in US dollars. `inputTokens` is uncached input, as every provider here reports it. */
export function callCost(usage: Usage | undefined, price: ModelPrice): number {
  const input = usage?.inputTokens ?? 0;
  const read = usage?.cacheReadTokens ?? 0;
  const write = usage?.cacheWriteTokens ?? 0;
  const rate = price.longPromptOver && price.longPrompt && input + read + write > price.longPromptOver ? price.longPrompt : price;
  return (input * rate.input + read * rate.cacheRead + write * rate.cacheWrite + (usage?.outputTokens ?? 0) * rate.output) / 1e6;
}

/** Counters a case keeps of its model calls; see CaseUsage. */
export interface UsageTotals {
  turns: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  costUsd?: number;
  priceSource?: ModelPrice['source'];
}

/** Adds one model call to the case's totals, and its cost when the model has a price. */
export function addCall(totals: UsageTotals, usage: Usage | undefined, price: ModelPrice | undefined): void {
  totals.turns++;
  totals.inputTokens += usage?.inputTokens ?? 0;
  totals.outputTokens += usage?.outputTokens ?? 0;
  totals.cacheReadTokens += usage?.cacheReadTokens ?? 0;
  totals.cacheWriteTokens += usage?.cacheWriteTokens ?? 0;
  if (!price) return;
  totals.costUsd = round((totals.costUsd ?? 0) + callCost(usage, price));
  totals.priceSource = price.source;
}

/** For logs: never more precise than a cent, since it is an estimate. */
export function formatUsd(usd: number): string {
  return usd > 0 && usd < 0.005 ? '< $0.01' : `≈ $${usd.toFixed(2)}`;
}

/** Whole millionths of a dollar: enough for a cheap call, and sums stay tidy in JSON. */
const round = (usd: number): number => Math.round(usd * 1e6) / 1e6;
