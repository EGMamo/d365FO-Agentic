import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { addCall, callCost, formatUsd, parsePrice, priceFor, type UsageTotals } from './pricing.js';

describe('model prices', () => {
  it('uses Anthropic list prices for Claude models, however the name is written', () => {
    assert.deepEqual(priceFor('claude-opus-5-5'), { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5, source: 'list' });
    assert.equal(priceFor('us.anthropic.claude-sonnet-4-6')?.input, 3);
    assert.equal(priceFor('claude-opus-4-5-20251101')?.output, 25);
    assert.equal(priceFor('anthropic/claude-sonnet-5-5')?.cacheRead, 0.1);
    assert.equal(priceFor('claude-sonnet-5-6')?.cacheWrite, 2.5);
    assert.equal(priceFor('claude-opus-5-6')?.cacheRead, 0.2);
    assert.equal(priceFor('claude-fable-5-2')?.cacheRead, 0.2);
    assert.equal(priceFor('claude-haiku-5-5')?.longPromptOver, 100_000);
  });

  it('has no price for a model it does not know, unless one is set', () => {
    assert.equal(priceFor('gpt-oss-120b'), undefined);
    assert.equal(priceFor('claude-3-haiku-20240307'), undefined);
    assert.deepEqual(priceFor('gpt-oss-120b', '0.5,2'), { input: 0.5, output: 2, cacheRead: 0.5, cacheWrite: 0.5, source: 'configured' });
    // A set price wins over the list price: a gateway or negotiated rate.
    assert.equal(priceFor('claude-opus-5-5', '3, 15, 0.3, 3.75')?.input, 3);
  });

  it('refuses a price it cannot read', () => {
    for (const bad of ['4', '4,x', '4,-1', '1,2,3,4,5', '4,,1']) assert.throws(() => parsePrice(bad), /LLM_PRICE takes/, bad);
    assert.equal(parsePrice(' '), undefined);
  });

  it('prices uncached input, cache reads, cache writes and output separately', () => {
    const price = priceFor('claude-opus-5-5')!;
    // 10k uncached at $4, 100k read at $0.20, 2k written at $5, 1k out at $20 per million.
    const usd = callCost({ inputTokens: 10_000, cacheReadTokens: 100_000, cacheWriteTokens: 2_000, outputTokens: 1_000 }, price);
    assert.equal(Math.round(usd * 1e6), 40_000 + 20_000 + 10_000 + 20_000);
  });

  it('charges Claude Haiku 5.5 its higher price per call whose whole prompt is over 100,000 tokens', () => {
    const price = priceFor('claude-haiku-5-5')!;
    const short = callCost({ inputTokens: 1_000, cacheReadTokens: 99_000, outputTokens: 1_000 }, price);
    const long = callCost({ inputTokens: 1_000, cacheReadTokens: 99_001, outputTokens: 1_000 }, price);
    assert.equal(Math.round(short * 1e7), Math.round((1_000 * 0.1 + 99_000 * 0.01 + 1_000 * 0.5) * 10));
    assert.equal(Math.round(long * 1e7), Math.round((1_000 * 0.5 + 99_001 * 0.05 + 1_000 * 2.5) * 10));
  });

  it('adds each call to the case totals, with a cost only when there is a price', () => {
    const totals: UsageTotals = { turns: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
    addCall(totals, { inputTokens: 100, outputTokens: 50 }, undefined);
    assert.equal(totals.costUsd, undefined);
    addCall(totals, { inputTokens: 1_000_000, outputTokens: 0 }, priceFor('claude-opus-5-5'));
    addCall(totals, undefined, priceFor('claude-opus-5-5'));
    assert.deepEqual(totals, { turns: 3, inputTokens: 1_000_100, outputTokens: 50, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 4, priceSource: 'list' });
  });

  it('formats an estimate to the cent', () => {
    assert.equal(formatUsd(0.4249), '≈ $0.42');
    assert.equal(formatUsd(0.001), '< $0.01');
    assert.equal(formatUsd(0), '≈ $0.00');
  });
});
