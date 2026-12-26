import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { newRecording } from '../replay/recording.js';
import type { TestCase } from '../testing/types.js';
import { PageEvidence } from './evidence.js';
import type { AttemptGuard } from './run-guard.js';
import { finishTest, normalizeStepStatus, reportStep, reportSteps, type VerdictContext } from './step-verdicts.js';

const clean = (text: string, max: number) => text.slice(0, max);

function context(): VerdictContext {
  const tc = {
    id: '1', title: 't',
    steps: [1, 2, 3].map((index) => ({ index, action: `Do ${index}`, expected: '' })),
  } as unknown as TestCase;
  return {
    tc,
    steps: [],
    recording: newRecording(tc),
    guard: { authStop: () => undefined } as unknown as AttemptGuard,
    progress: { step: undefined, formOpen: false, observations: 0 },
    placeholders: new Map(),
    verdicts: { preflight: new Set(), derived: new Map(), converted: [], confirmAsked: false, refused: new Set(), unreportedAsked: false, pages: new Map() },
    learnings: [],
  };
}

describe('step verdicts', () => {
  it('maps the short status words smaller models use', () => {
    assert.equal(normalizeStepStatus(' Pass '), 'passed');
    assert.equal(normalizeStepStatus('block'), 'blocked');
    assert.equal(normalizeStepStatus('done'), undefined);
  });

  it('records a failure after a blocked step as blocked, and restores it when that step is no longer blocked', () => {
    const ctx = context();
    reportStep({ index: 1, status: 'blocked', cause: 'not_found', errorMessage: 'No such page' }, ctx, clean);
    const reply = JSON.parse(reportStep({ index: 2, status: 'failed', errorMessage: 'Record not found' }, ctx, clean).content);
    assert.equal(reply.recordedAs, 'blocked');
    assert.equal(ctx.steps.find((s) => s.index === 2)?.status, 'blocked');
    assert.deepEqual(ctx.verdicts.converted, [2]);
    const again = JSON.parse(reportStep({ index: 1, status: 'passed' }, ctx, clean).content);
    assert.deepEqual(again.restoredAsFailed, [2]);
    assert.equal(ctx.steps.find((s) => s.index === 2)?.status, 'failed');
  });

  it('keeps a failure the model marks independent', () => {
    const ctx = context();
    reportStep({ index: 1, status: 'blocked', cause: 'missing_data' }, ctx, clean);
    reportStep({ index: 2, status: 'failed', independent: true }, ctx, clean);
    assert.equal(ctx.steps.find((s) => s.index === 2)?.status, 'failed');
  });

  it('keeps finish_test open once after a failure was just recorded as blocked', () => {
    const ctx = context();
    reportStep({ index: 1, status: 'blocked', cause: 'no_access' }, ctx, clean);
    reportStep({ index: 2, status: 'failed' }, ctx, clean);
    const first = finishTest({ outcome: 'failed' }, ctx, clean);
    assert.equal(first.done, undefined);
    assert.match(first.content, /testStillOpen/);
    const second = finishTest({ outcome: 'blocked', summary: 'Stopped at step 1' }, ctx, clean);
    assert.equal(second.done, true);
    assert.equal(second.outcome, 'blocked');
    assert.deepEqual(ctx.learnings, ['Stopped at step 1']);
  });

  it('keeps finish_test open once for steps left without a verdict', () => {
    const ends = (reports: Array<Record<string, unknown>>, outcome: string) => {
      const ctx = context();
      ctx.tc.steps[1].expected = 'Saved';
      for (const r of reports) reportStep(r, ctx, clean);
      const first = finishTest({ outcome }, ctx, clean);
      if (!first.done) assert.equal(finishTest({ outcome }, ctx, clean).done, true, 'asked only once');
      return first.done ? 'ended' : JSON.parse(first.content).note;
    };
    const passed = (index: number) => ({ index, status: 'passed' });
    assert.match(ends([passed(1), passed(2)], 'blocked'), /^Step 2 has no verdict yet \(a refused report/);
    assert.match(ends([{ index: 3, status: 'blocked' }], 'blocked'), /^Step 1, 2 have no verdict yet\. /);
    assert.match(ends([passed(1)], 'passed'), /^Step 2, 3 have/);
    assert.equal(ends([passed(1), { index: 2, status: 'blocked', cause: 'other' }], 'blocked'), 'ended', 'a later step was not reached');
    assert.equal(ends([], 'blocked'), 'ended');
  });

  it('asks once to recheck a step that passed unverified, when nothing else stops the case', () => {
    const first = (third: string, outcome: string) => {
      const ctx = { ...context(), evidence: new PageEvidence() };
      ctx.tc.steps[0].expected = 'The workflow is active';
      reportStep({ index: 1, status: 'passed', verified: false }, ctx, clean);
      reportStep({ index: 2, status: 'passed' }, ctx, clean);
      reportStep({ index: 3, status: third }, ctx, clean);
      return finishTest({ outcome }, ctx, clean);
    };
    for (const outcome of ['passed', 'blocked']) assert.match(first('passed', outcome).content, /Step 1 passed without its expected result being verified/);
    assert.equal(first('failed', 'failed').done, true);
  });

  it('report_steps records each entry and marks the call errored only when every entry fails', () => {
    const ctx = context();
    const some = reportSteps({ steps: [{ index: 1, status: 'passed' }, { index: 9, status: 'passed' }] }, ctx, clean);
    assert.equal(some.errored, undefined);
    assert.equal(ctx.steps.length, 1);
    const none = reportSteps({ steps: [{ index: 9, status: 'passed' }] }, ctx, clean);
    assert.equal(none.errored, true);
    assert.equal(reportSteps({ steps: [] }, ctx, clean).errored, true);
  });
});
