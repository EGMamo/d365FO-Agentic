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
 * latest snapshot is never collapsed. A collapse also drops the model's kept reasoning (providerContent) from every
 * earlier turn, because it is bound to the history as it was.
 */
const MIN_COMPACT_CHARS = 800;
const PREVIEW_CHARS = 160;
const STUB_PREFIX = '[Omitted older tool result';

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

/** Collapses old bulky MCP results in place, in batches. Returns how many were collapsed. */
export function compactHistory(messages: LlmMessage[], keepRecent: number): number {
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
  for (const i of collapse) messages[i] = { ...messages[i], content: stub(messages[i]) };
  // The model's signed reasoning is bound to the exact history before it. Once that history changes, later turns are
  // rebuilt from their text and tool calls instead, which the API accepts; reasoning from later turns is kept again.
  messages.forEach((m, i) => {
    if (m.providerContent !== undefined) messages[i] = withoutProviderContent([m])[0];
  });
  return collapse.size;
}
