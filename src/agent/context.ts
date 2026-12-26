import type { ModelPrice } from '../llm/pricing.js';
import { withoutProviderContent, type LlmMessage } from '../llm/types.js';
import { OPEN_MENU_ITEM_TOOL_NAME } from '../d365fo/navigation.js';

/**
 * Keeps the conversation from growing without bound. Every turn resends the whole
 * history, and F&O accessibility snapshots are large, so cost and latency grow with
 * the square of the step count.
 *
 * Changing an earlier message invalidates the provider's prompt cache from that point on,
 * and the next call pays full price (plus the cache-write surcharge) for the whole history
 * again. Live suite runs showed every collapse costing a full history rewrite. So the history
 * stays append-only and collapses in batches: nothing changes until more than `keepRecent`
 * stale page snapshots (any snapshot but the latest) or more than `keepRecent * 2` bulky
 * results have piled up. Then, in one go, every stale snapshot, every earlier copy of a
 * repeated payload, and every bulky result but the latest `keepRecent` is collapsed. The
 * latest snapshot is never collapsed.
 *
 * Where cached input is cheaper than writing the cache, a due batch also waits until resending the stale results has
 * cost as much as rewriting the history once would: collapsing earlier pays for more rewrites than it saves. A history
 * over the size limit is collapsed whatever it costs. A collapse also drops the model's kept reasoning (providerContent) from every
 * earlier turn, because it is bound to the history as it was.
 */
const MIN_COMPACT_CHARS = 800;
const PREVIEW_CHARS = 160;
const STUB_PREFIX = '[Omitted older tool result';
/** Collapse a due batch at this size whatever it costs, to stay well inside a model's context window. */
const MAX_HISTORY_CHARS = 400_000;
/** Characters of history allowed per token of a model's cheaper prompt tier; the rest is left for the prompt and tools. */
const TIER_CHARS_PER_TOKEN = 2;

function isBulkyMcpResult(m: LlmMessage): boolean {
  const snapshotTool = !!m.toolName && (m.toolName.includes('__') || m.toolName === OPEN_MENU_ITEM_TOOL_NAME);
  return m.role === 'tool' && snapshotTool && m.content.length >= MIN_COMPACT_CHARS && !m.content.startsWith(STUB_PREFIX);
}

function stub(m: LlmMessage): string {
  const preview = m.content.replace(/\s+/g, ' ').trim().slice(0, PREVIEW_CHARS);
  return `${STUB_PREFIX} to save context: ${m.toolName}, ${m.content.length} chars. Starts with: "${preview}…" Take a fresh snapshot or repeat the call if you need it again.]`;
}

/** A tool result that is a page snapshot. A short hold message is not one. */
function carriesSnapshot(m: LlmMessage): boolean {
  if (m.role !== 'tool' || m.content.startsWith(STUB_PREFIX) || m.content.length < MIN_COMPACT_CHARS) return false;
  return m.content.includes('```yaml') || /###\s+(?:Page|Snapshot)\b/.test(m.content);
}

/** Earlier copies of a bulky payload that a later message in the history carries again. */
function repeatedPayloads(messages: LlmMessage[]): number[] {
  const earlier: number[] = [];
  const seen = new Map<string, number>();
  messages.forEach((m, i) => {
    if (!isBulkyMcpResult(m)) return;
    const prev = seen.get(m.content);
    if (prev !== undefined) earlier.push(prev);
    seen.set(m.content, i);
  });
  return earlier;
}

/** What a message takes up in a request: its text and tool calls, or the provider's own form of them. */
function sizeOf(m: LlmMessage): number {
  if (m.providerContent !== undefined) return JSON.stringify(m.providerContent).length;
  return m.content.length + (m.toolCalls?.length ? JSON.stringify(m.toolCalls).length : 0);
}

/**
 * Whether resending the stale results from the cache has cost at least one rewrite of the history. `staleFrom` maps each
 * result to the message that made it stale; every model turn after that one resent it. `after` is the history a collapse
 * would send. Sizes are in characters on both
 * sides, so only the ratio of the two prices matters.
 */
function rewritePaysOff(messages: LlmMessage[], after: LlmMessage[], staleFrom: Map<number, number>, price: ModelPrice): boolean {
  const extra = price.cacheWrite - price.cacheRead;
  if (extra <= 0) return true;
  const sizes = messages.map(sizeOf);
  const limit = Math.min(MAX_HISTORY_CHARS, price.longPromptOver ? price.longPromptOver * TIER_CHARS_PER_TOKEN : Infinity);
  if (sizes.reduce((sum, n) => sum + n, 0) > limit) return true;

  const turnsAfter = new Array<number>(messages.length).fill(0);
  for (let i = messages.length - 2; i >= 0; i--) turnsAfter[i] = turnsAfter[i + 1] + (messages[i + 1].role === 'assistant' ? 1 : 0);
  let resent = 0;
  for (const [i, from] of staleFrom) resent += sizes[i] * turnsAfter[from];

  // The whole history counts as rewritten: the provider only finds cached prefixes that end close to a change.
  const rewritten = after.reduce((sum, m) => sum + sizeOf(m), 0);
  return resent * price.cacheRead >= rewritten * extra;
}

/**
 * Collapses old bulky MCP results in place, in batches. Returns how many were collapsed. Without a `price` a batch is
 * collapsed as soon as it is due.
 */
export function compactHistory(messages: LlmMessage[], keepRecent: number, price?: ModelPrice): number {
  if (keepRecent <= 0) return 0;
  const snapshots: number[] = [];
  const bulky: number[] = [];
  messages.forEach((m, i) => {
    if (carriesSnapshot(m)) snapshots.push(i);
    if (isBulkyMcpResult(m)) bulky.push(i);
  });
  const stale = snapshots.slice(0, -1);
  if (stale.length <= keepRecent && bulky.length <= keepRecent * 2) return 0;

  const latest = snapshots.at(-1);
  const collapse = new Set<number>([...stale, ...repeatedPayloads(messages), ...bulky.slice(0, Math.max(0, bulky.length - keepRecent))]);
  if (latest !== undefined) collapse.delete(latest);
  // The model's signed reasoning is bound to the exact history before it. Once that history changes, later turns are
  // rebuilt from their text and tool calls instead, which the API accepts; reasoning from later turns is kept again.
  const after = withoutProviderContent(messages.map((m, i) => (collapse.has(i) ? { ...m, content: stub(m) } : m)));
  if (price) {
    // A snapshot is stale from the next snapshot on; any other result once `keepRecent` later ones have come in.
    const staleFrom = new Map([...collapse].map((i): [number, number] => {
      const nextSnapshot = snapshots[snapshots.indexOf(i) + 1];
      return [i, snapshots.includes(i) ? nextSnapshot : bulky[Math.min(bulky.indexOf(i) + keepRecent, bulky.length - 1)]];
    }));
    if (!rewritePaysOff(messages, after, staleFrom, price)) return 0;
  }
  messages.splice(0, messages.length, ...after);
  return collapse.size;
}
