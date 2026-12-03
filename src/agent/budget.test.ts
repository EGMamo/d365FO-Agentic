import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { LlmCompleteResponse, LlmProvider } from '../llm/types.js';
import type { TestCase } from '../testing/types.js';
import { boundBudget, defaultBudget, PER_STEP, planBudget } from './budget.js';

const tc = (n: number): TestCase => ({ id: '1', source: 'local', title: 'case', steps: Array.from({ length: n }, (_, i) => ({ index: i + 1, action: `Step ${i + 1}` })) });
const answer = (args: Record<string, unknown> | undefined): LlmProvider => ({
  name: 'fake',
  async complete(): Promise<LlmCompleteResponse> {
    return { text: '', stopReason: 'tool_use', toolCalls: args ? [{ id: '1', name: 'set_budget', arguments: args }] : [] };
  },
});

describe('case budget', () => {
  it('uses what the model proposes when it is inside the bounds', async () => {
    const b = await planBudget(tc(5), answer({ turns: 70, seconds: 400, tokens: 500_000, reason: 'posts a document' }), {});
    assert.deepEqual([b.turns, b.timeMs, b.tokens, b.source], [70, 400_000, 500_000, 'model']);
    assert.equal(b.reason, 'posts a document');
  });

  it('pulls an answer that is too small or too large back to the bounds', () => {
    const small = boundBudget({ turns: 1, seconds: 1, tokens: 1 }, 4)!;
    assert.deepEqual([small.turns, small.timeMs, small.tokens], [24, 120_000, 120_000]);
    const big = boundBudget({ turns: 99999, seconds: 99999, tokens: 99_999_999 }, 4)!;
    assert.deepEqual([big.turns, big.timeMs, big.tokens], [140, 900_000, 1_200_000]);
    assert.equal(boundBudget({ turns: 'many', seconds: 10, tokens: 10 }, 4), undefined);
  });

  it('falls back to the per-step defaults when the model gives no usable answer or fails', async () => {
    const expected = defaultBudget(3);
    assert.deepEqual(await planBudget(tc(3), answer(undefined), {}), expected);
    assert.deepEqual(await planBudget(tc(3), { name: 'x', async complete() { throw new Error('down'); } }, {}), expected);
    assert.equal(expected.tokens, 3 * PER_STEP.tokens);
  });

  it('uses a limit the operator set exactly, and does not ask when all are set', async () => {
    const b = await planBudget(tc(5), answer({ turns: 70, seconds: 400, tokens: 500_000 }), { timeMs: 60_000 });
    assert.equal(b.timeMs, 60_000);
    assert.equal(b.tokens, 500_000);
    let asked = false;
    const spy: LlmProvider = { name: 's', async complete() { asked = true; throw new Error('should not be asked'); } };
    const all = await planBudget(tc(2), spy, { turns: 5, timeMs: 6000, tokens: 700 });
    assert.equal(asked, false);
    assert.deepEqual([all.turns, all.timeMs, all.tokens], [5, 6000, 700]);
  });
});
