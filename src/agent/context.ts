import type { LlmMessage } from '../llm/types.js';
import { OPEN_MENU_ITEM_TOOL_NAME } from '../d365fo/navigation.js';

/**
 * Keeps the conversation from growing without bound. Every turn resends the whole
 * history, and F&O accessibility snapshots are large, so cost and latency grow with
 * the square of the step count. An older page snapshot is stale (refs change with
 * every page update), so each call keeps only the latest snapshot and does not resend
 * a full tool payload that a later message in the turn already carries.
 *
 * Other bulky results collapse in batches: nothing changes until more than `keepRecent * 2`
 * have piled up, then everything but the latest `keepRecent` is collapsed. That history
 * stays append-only between batches, which keeps the provider's prompt cache prefix valid.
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

function omit(messages: LlmMessage[], index: number): void {
  messages[index] = { ...messages[index], content: stub(messages[index]) };
}

/** Only the latest page snapshot stays in full. Earlier ones are stale on the next call. */
function dropEarlierSnapshots(messages: LlmMessage[]): number {
  const found: number[] = [];
  messages.forEach((m, i) => {
    if (carriesSnapshot(m)) found.push(i);
  });
  const old = found.slice(0, -1);
  for (const i of old) omit(messages, i);
  return old.length;
}

/** A full payload that a later message in this turn already carries is not sent again. */
function dropRepeatedPayloads(messages: LlmMessage[]): number {
  let dropped = 0;
  const seen = new Map<string, number>();
  messages.forEach((m, i) => {
    if (!isBulkyMcpResult(m)) return;
    const prev = seen.get(m.content);
    if (prev !== undefined) {
      omit(messages, prev);
      dropped++;
    }
    seen.set(m.content, i);
  });
  return dropped;
}

/** Collapses old bulky MCP results in place. Returns how many were collapsed. */
export function compactHistory(messages: LlmMessage[], keepRecent: number): number {
  if (keepRecent <= 0) return 0;
  const dropped = dropEarlierSnapshots(messages) + dropRepeatedPayloads(messages);
  const bulky: number[] = [];
  messages.forEach((m, i) => {
    if (isBulkyMcpResult(m)) bulky.push(i);
  });
  if (bulky.length <= keepRecent * 2) return dropped;
  const old = bulky.slice(0, bulky.length - keepRecent);
  for (const i of old) omit(messages, i);
  return dropped + old.length;
}
