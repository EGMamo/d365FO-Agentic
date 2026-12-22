/**
 * The one-line usage meter the model sees after each turn, so it can pace itself against the case's budget instead
 * of running into the hard stop. Borrowed from Microsoft Research's Freehand harness (arXiv 2612.02442).
 */
export interface MeterReading {
  /** Model turns used so far, and the most the case may use. */
  turns: number;
  maxTurns: number;
  /** New tokens counted toward the budget (AGENT_MAX_TOKENS_PER_TEST), and that budget; 0 means no limit. */
  tokens: number;
  tokenLimit: number;
  /** Estimated cost so far, when the model has a price. */
  costUsd?: number;
  /** Time used so far and the case's time limit; 0 means no limit. */
  elapsedMs: number;
  timeoutMs: number;
}

/** Marks the meter line so it is not taken for page or tool output. */
export const METER_PREFIX = '[Run budget]';

export function meterLine(r: MeterReading): string {
  const tokens = r.tokenLimit > 0 ? `${compact(r.tokens)} of ${compact(r.tokenLimit)} tokens` : `${compact(r.tokens)} tokens`;
  const time = r.timeoutMs > 0 ? `${duration(r.elapsedMs)} of ${duration(r.timeoutMs)}` : duration(r.elapsedMs);
  const cost = r.costUsd === undefined ? '' : r.costUsd < 0.01 ? ', under $0.01' : `, about $${r.costUsd.toFixed(2)}`;
  return `${METER_PREFIX} Turn ${r.turns} of ${r.maxTurns}, ${tokens}${cost}, ${time}.`;
}

/** 950, 61K, 1.2M. */
function compact(n: number): string {
  if (n < 1000) return String(Math.max(0, Math.round(n)));
  if (n < 1_000_000) return `${Math.round(n / 1000)}K`;
  return `${(n / 1_000_000).toFixed(1).replace(/\.0$/, '')}M`;
}

/** 45s, 3m 10s, 1h 5m. */
function duration(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return s % 60 ? `${m}m ${s % 60}s` : `${m}m`;
  return m % 60 ? `${Math.floor(m / 60)}h ${m % 60}m` : `${Math.floor(m / 60)}h`;
}
