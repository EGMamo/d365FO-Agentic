import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { compactHistory } from './context.js';
import { priceFor, type ModelPrice } from '../llm/pricing.js';
import type { LlmMessage } from '../llm/types.js';

const big = (label: string) => `{"rows":"${label}","pad":"${'x'.repeat(900)}"}`;
const page = (label: string) => `### Page\n- ${label}\n${'- button "Item" [ref=e1]\n'.repeat(40)}`;
const tool = (name: string, content: string, id: string): LlmMessage => ({ role: 'tool', toolName: name, toolCallId: id, content });

/** n assistant/tool pairs of bulky data-query results. These are not page snapshots. */
function history(n: number): LlmMessage[] {
  const out: LlmMessage[] = [{ role: 'user', content: 'Run the test' }];
  for (let i = 1; i <= n; i++) {
    out.push({ role: 'assistant', content: '', toolCalls: [{ id: `c${i}`, name: 'd365__data_find_entities_sql', arguments: {} }] });
    out.push(tool('d365__data_find_entities_sql', big(`row ${i}`), `c${i}`));
  }
  return out;
}

/** n assistant/tool pairs of page snapshots. */
function snapshots(n: number): LlmMessage[] {
  const out: LlmMessage[] = [{ role: 'user', content: 'Run the test' }];
  for (let i = 1; i <= n; i++) {
    out.push({ role: 'assistant', content: '', toolCalls: [{ id: `c${i}`, name: 'playwright__browser_snapshot', arguments: {} }] });
    out.push(tool('playwright__browser_snapshot', page(`snapshot ${i}`), `c${i}`));
  }
  return out;
}

const isStub = (m: LlmMessage) => m.content.startsWith('[Omitted older tool result');

describe('compactHistory', () => {
  it('collapses repeats the same with a run budget message after each turn', () => {
    const repeats = (meter: boolean) => {
      const out: LlmMessage[] = [{ role: 'user', content: 'Run the test' }];
      for (let i = 1; i <= 8; i++) {
        out.push({ role: 'assistant', content: '', toolCalls: [{ id: `c${i}`, name: 'd365__data_find_entities_sql', arguments: {} }] });
        out.push(tool('d365__data_find_entities_sql', big(`row ${Math.ceil(i / 2)}`), `c${i}`));
        if (meter) out.push({ role: 'user', content: `[Run budget] Turn ${i} of 20, ${i}K tokens, ${i}s.` });
      }
      return out;
    };
    assert.equal(compactHistory(repeats(true), 3), compactHistory(repeats(false), 3));
  });

  it('does nothing until results pile up past twice the keep window', () => {
    const msgs = history(6);
    assert.equal(compactHistory(msgs, 3), 0);
    assert.ok(!msgs.some(isStub));
  });

  it('then collapses everything except the latest keepRecent results', () => {
    const msgs = history(7);
    assert.equal(compactHistory(msgs, 3), 4);
    const tools = msgs.filter((m) => m.role === 'tool');
    assert.deepEqual(tools.map(isStub), [true, true, true, true, false, false, false]);
    assert.match(tools[6].content, /row 7/);
  });

  it('keeps the message structure and tool-call pairing intact', () => {
    const msgs = history(7);
    const before = msgs.map((m) => [m.role, m.toolCallId, m.toolName]);
    compactHistory(msgs, 3);
    assert.deepEqual(msgs.map((m) => [m.role, m.toolCallId, m.toolName]), before);
  });

  it('leaves a short preview and the original size in the stub', () => {
    const msgs = history(7);
    const original = msgs[2].content.length;
    compactHistory(msgs, 3);
    assert.match(msgs[2].content, new RegExp(`d365__data_find_entities_sql, ${original} chars`));
    assert.match(msgs[2].content, /Starts with: "\{"rows":"row 1/);
    assert.ok(msgs[2].content.length < 500);
  });

  it('is idempotent and stable between batches (append-only)', () => {
    const msgs = history(7);
    compactHistory(msgs, 3);
    const snapshot = JSON.stringify(msgs);
    assert.equal(compactHistory(msgs, 3), 0);
    assert.equal(JSON.stringify(msgs), snapshot);
    msgs.push(...history(2).slice(1));
    assert.equal(compactHistory(msgs, 3), 0, 'five full results is still within the window');
  });

  it('never touches small results, local tools, assistant text or the task prompt', () => {
    const msgs = history(7);
    msgs.splice(2, 0, tool('report_step', 'x'.repeat(2000), 'r1'), tool('playwright__browser_click', 'ok', 'k1'));
    compactHistory(msgs, 3);
    assert.equal(msgs.find((m) => m.toolCallId === 'r1')?.content, 'x'.repeat(2000));
    assert.equal(msgs.find((m) => m.toolCallId === 'k1')?.content, 'ok');
    assert.equal(msgs[0].content, 'Run the test');
  });

  it('leaves stale page snapshots in place until more than keepRecent pile up', () => {
    const msgs = snapshots(4);
    assert.equal(compactHistory(msgs, 3), 0, 'three stale snapshots are within the window');
    assert.ok(!msgs.some(isStub));
  });

  it('then collapses every stale snapshot at once and keeps the latest', () => {
    const msgs = snapshots(5);
    assert.equal(compactHistory(msgs, 3), 4);
    const tools = msgs.filter((m) => m.role === 'tool');
    assert.deepEqual(tools.map(isStub), [true, true, true, true, false]);
    assert.match(tools[4].content, /snapshot 5/);
  });

  it('keeps the sent history a prefix of the next request between batches, so the prompt cache holds', () => {
    const msgs: LlmMessage[] = [{ role: 'user', content: 'Run the test' }];
    let sent = '';
    let rewrites = 0;
    for (let i = 1; i <= 40; i++) {
      msgs.push({ role: 'assistant', content: '', toolCalls: [{ id: `c${i}`, name: 'playwright__browser_click', arguments: {} }] });
      msgs.push(tool('playwright__browser_click', page(`snapshot ${i}`), `c${i}`));
      compactHistory(msgs, 3);
      const now = JSON.stringify(msgs);
      if (sent && !now.startsWith(sent.slice(0, -1))) rewrites++;
      sent = now;
    }
    assert.ok(rewrites <= 10, `one rewrite per batch of four snapshots, saw ${rewrites} in 40 turns`);
  });

  it('collapses an earlier copy of a repeated payload with the next batch', () => {
    const msgs = history(1);
    const again = tool('d365__data_find_entities_sql', msgs[2].content, 'c2');
    msgs.push({ role: 'assistant', content: '', toolCalls: [{ id: 'c2', name: 'd365__data_find_entities_sql', arguments: {} }] }, again);
    assert.equal(compactHistory(msgs, 3), 0, 'a repeat alone does not rewrite the history');
    msgs.push(...history(6).slice(1));
    compactHistory(msgs, 3);
    const tools = msgs.filter((m) => m.role === 'tool');
    assert.ok(isStub(tools[0]) && isStub(tools[1]));
    assert.ok(tools.slice(-3).every((m) => !isStub(m)));
  });

  it('is disabled by keepRecent 0', () => {
    const msgs = history(30);
    assert.equal(compactHistory(msgs, 0), 0);
    assert.ok(!msgs.some(isStub));
  });

  it('keeps growth bounded over a long run', () => {
    const msgs: LlmMessage[] = [{ role: 'user', content: 'go' }];
    let peak = 0;
    for (let i = 1; i <= 60; i++) {
      msgs.push({ role: 'assistant', content: '', toolCalls: [] }, tool('playwright__browser_snapshot', big(`s${i}`), `c${i}`));
      compactHistory(msgs, 3);
      peak = Math.max(peak, msgs.filter((m) => m.role === 'tool' && !isStub(m)).length);
    }
    assert.ok(peak <= 6, `at most 2x keepRecent full results, saw ${peak}`);
  });
});

describe('compactHistory and the model\'s kept reasoning', () => {
  it('keeps reasoning while the history is untouched, and drops all of it once a collapse edits the history', () => {
    const msgs = snapshots(5);
    msgs[1] = { ...msgs[1], providerContent: [{ type: 'thinking', thinking: '', signature: 'sig1' }] };
    assert.equal(compactHistory(msgs, 10), 0);
    assert.ok(msgs[1].providerContent, 'nothing collapsed, nothing dropped');
    assert.ok(compactHistory(msgs, 2) > 0);
    assert.ok(msgs.every((m) => m.providerContent === undefined));
    assert.deepEqual(msgs[1].toolCalls?.map((c) => c.id), ['c1'], 'the turn itself is kept');
  });
});

describe('compactHistory with a price', () => {
  const cached: ModelPrice = { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5, source: 'configured' };
  const flat: ModelPrice = { input: 2, output: 10, cacheRead: 2, cacheWrite: 2, source: 'configured' };

  /** Input cost of a run of `turns` page snapshots: the shared prefix is read from the cache, the rest is written. */
  function run(turns: number, price: ModelPrice, use?: ModelPrice) {
    const msgs: LlmMessage[] = [{ role: 'user', content: 'Run the test' }];
    let sent: string[] = [];
    let cost = 0;
    let collapses = 0;
    let peak = 0;
    for (let i = 1; i <= turns; i++) {
      if (compactHistory(msgs, 3, use)) collapses++;
      const now = msgs.map((m) => JSON.stringify(m));
      const hit = sent.every((m, n) => m === now[n]);
      const size = (list: string[]) => list.reduce((n, m) => n + m.length, 0);
      const read = hit ? size(sent) : 0;
      cost += read * price.cacheRead + (size(now) - read) * price.cacheWrite;
      peak = Math.max(peak, size(now));
      sent = now;
      msgs.push({ role: 'assistant', content: 'Next. '.repeat(100), toolCalls: [{ id: `c${i}`, name: 'playwright__browser_click', arguments: {} }] });
      msgs.push(tool('playwright__browser_click', page(`snapshot ${i}`).padEnd(8000, 'x'), `c${i}`));
    }
    return { cost, collapses, peak };
  }

  it('holds a due batch back while resending it is cheaper than rewriting the history', () => {
    const msgs = snapshots(5);
    assert.equal(compactHistory(msgs, 3, cached), 0);
    assert.ok(!msgs.some(isStub));
    assert.equal(compactHistory(msgs, 3, flat), 4, 'nothing to protect when cached input costs the same');
  });

  it('makes long runs cheaper than collapsing every due batch, and costs short ones little', () => {
    for (const turns of [20, 60, 120]) {
      const most = turns < 40 ? 1.05 : 0.85;
      const eager = run(turns, cached);
      const priced = run(turns, cached, cached);
      assert.ok(priced.cost < eager.cost * most, `${turns} turns: ${Math.round(priced.cost)} vs ${Math.round(eager.cost)}`);
      assert.ok(priced.collapses < eager.collapses);
    }
  });

  it('still collapses in a long run, and never lets the history pass the size limit by more than a turn', () => {
    const long = run(150, cached, cached);
    assert.ok(long.collapses > 1);
    assert.ok(long.peak < 450_000, `peak ${long.peak}`);
  });

  it('does not count reasoning a collapse drops as rewritten', () => {
    const withReasoning = (length: number) => snapshots(10).map((m) => (m.role === 'assistant'
      ? { ...m, providerContent: [{ type: 'thinking', thinking: 'x'.repeat(length), signature: 'sig' }] }
      : m.role === 'tool' ? { ...m, content: m.content.padEnd(8000, 'x') } : m));
    assert.equal(compactHistory(withReasoning(8000), 3, cached), compactHistory(withReasoning(10), 3, cached));
    assert.equal(compactHistory(withReasoning(8000), 3, cached), 9);
  });

  it('keeps a model with a cheaper short-prompt tier inside that tier', () => {
    const haiku = priceFor('claude-haiku-5-5')!;
    const msgs = snapshots(3).map((m) => (m.role === 'tool' ? { ...m, content: m.content.padEnd(80_000, 'x') } : m));
    assert.equal(compactHistory(msgs, 1, cached), 0);
    assert.ok(compactHistory(msgs, 1, haiku) > 0);
  });
});
