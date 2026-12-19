import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { effortFor, parseClaudeModel, rejectsForcedToolChoice, rejectsSampling, retirementWarning, supportsEffort, temperatureFor } from './models.js';

describe('Claude model capabilities', () => {
  it('reads direct, dated, cloud and gateway spellings, and ignores date suffixes', () => {
    assert.deepEqual(parseClaudeModel('claude-opus-5-5'), { family: 'opus', version: 5.5 });
    assert.deepEqual(parseClaudeModel('claude-opus-4-5-20251101'), { family: 'opus', version: 4.5 });
    assert.deepEqual(parseClaudeModel('claude-sonnet-4-20250514'), { family: 'sonnet', version: 4 });
    assert.deepEqual(parseClaudeModel('us.anthropic.claude-sonnet-4-6'), { family: 'sonnet', version: 4.6 });
    assert.deepEqual(parseClaudeModel('claude-opus-4-5@20251101'), { family: 'opus', version: 4.5 });
    assert.deepEqual(parseClaudeModel('claude-fable-5-2'), { family: 'fable', version: 5.2 });
    assert.equal(parseClaudeModel('gpt-oss-120b'), undefined);
    assert.equal(parseClaudeModel('company-default'), undefined);
  });

  it('never sends a temperature to models that reject one', () => {
    for (const m of ['claude-opus-5-5', 'claude-opus-4-7', 'claude-sonnet-5', 'claude-haiku-5-5', 'claude-fable-5', 'anthropic.claude-opus-5-5']) {
      assert.equal(rejectsSampling(m), true, m);
      assert.equal(temperatureFor(m, undefined), undefined, m);
      assert.equal(temperatureFor(m, 0.3), undefined, `${m} even when configured`);
    }
  });

  it('keeps 0.1 for earlier Claude models, and sends none to an unknown gateway model unless configured', () => {
    assert.equal(temperatureFor('claude-opus-4-5-20251101', undefined), 0.1);
    assert.equal(temperatureFor('claude-sonnet-4-6', 0.7), 0.7);
    assert.equal(temperatureFor('company-default', undefined), undefined);
    assert.equal(temperatureFor('gpt-oss-120b', 0.2), 0.2);
  });

  it('knows which models take effort and which reject a forced tool choice', () => {
    assert.equal(supportsEffort('claude-opus-5-5'), true);
    assert.equal(supportsEffort('claude-opus-4-5-20251101'), true);
    assert.equal(supportsEffort('claude-sonnet-4-5'), false);
    assert.equal(supportsEffort('claude-haiku-4-5'), false);
    assert.equal(supportsEffort('company-default'), false);
    assert.equal(rejectsForcedToolChoice('claude-opus-5-5'), true);
    assert.equal(rejectsForcedToolChoice('claude-sonnet-5-5'), true);
    assert.equal(rejectsForcedToolChoice('claude-opus-5'), false);
    assert.equal(rejectsForcedToolChoice('gpt-oss-120b'), false);
  });

  it('lowers an effort level the model does not take to high', () => {
    assert.equal(effortFor('claude-opus-4-5-20251101', 'max'), 'high');
    assert.equal(effortFor('claude-opus-4-5', 'xhigh'), 'high');
    assert.equal(effortFor('claude-opus-4-6', 'xhigh'), 'high');
    assert.equal(effortFor('claude-opus-4-6', 'max'), 'max');
    assert.equal(effortFor('claude-sonnet-4-6', 'xhigh'), 'high');
    assert.equal(effortFor('claude-opus-4-7', 'xhigh'), 'xhigh');
    assert.equal(effortFor('claude-opus-5-5', 'max'), 'max');
    assert.equal(effortFor('claude-haiku-5-5', 'xhigh'), 'xhigh');
    assert.equal(effortFor('claude-opus-5-5', 'low'), 'low');
    assert.equal(effortFor('claude-sonnet-4-5', 'high'), undefined);
    assert.equal(effortFor('claude-opus-5-5', undefined), undefined);
  });

  it('warns before and after Opus 4.5 retires, and not for current models', () => {
    assert.match(retirementWarning('claude-opus-4-5-20251101', new Date('2026-12-19'))!, /retires on 2027-01-22/);
    assert.match(retirementWarning('claude-opus-4-5', new Date('2027-02-01'))!, /was retired on 2027-01-22/);
    assert.equal(retirementWarning('claude-opus-5-5'), undefined);
  });
});
