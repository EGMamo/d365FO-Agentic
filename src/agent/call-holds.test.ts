import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { CallHolds } from './call-holds.js';
import { OBSERVATION_LIMIT, OBSERVATION_LIMIT_MESSAGE, REPEAT_REFUSAL } from './run-guard.js';
import type { StepResult } from '../testing/types.js';

const SNAPSHOT = 'playwright__browser_snapshot';
const CLICK = 'playwright__browser_click';
const passed = (index: number): StepResult => ({ index, status: 'passed', durationMs: 0 });

function holds() {
  const metrics = { repeated: 0, held: 0 };
  return { metrics, h: new CallHolds(2, metrics) };
}

describe('CallHolds', () => {
  it('warns once, then stops, on an action repeated past the limit, but never on a page read', () => {
    const { metrics, h } = holds();
    const click = { id: '1', name: CLICK, arguments: { ref: 'e1' } };
    assert.equal(h.repeat(click), undefined);
    assert.equal(h.repeat(click), undefined);
    assert.match(JSON.stringify(h.repeat(click)), /"hold".*once more ends the test/);
    const other = { id: '3', name: CLICK, arguments: { ref: 'e2' } };
    assert.equal(h.repeat(other), undefined);
    assert.equal(h.repeat(other), undefined);
    assert.match(JSON.stringify(h.repeat(other)), /"stop".*called 3 times in a row with identical arguments \(limit 2/);
    assert.equal(metrics.repeated, 4);
    const read = { id: '2', name: SNAPSHOT, arguments: {} };
    for (let i = 0; i < 5; i++) assert.equal(h.repeat(read), undefined);
  });

  it('gives the reason once per signature, then a short refusal, and counts refusals in a row until a call runs', () => {
    const { metrics, h } = holds();
    assert.equal(h.refuse('a', 'why'), 'why');
    assert.equal(h.refuse('a', 'why'), REPEAT_REFUSAL);
    assert.equal(h.refuse('observation:1', 'limit'), 'limit');
    assert.equal(h.refuse('observation:1', 'limit'), 'limit');
    assert.equal(metrics.held, 4);
    assert.equal(h.refusedInARow, 4);
    h.ran(CLICK, {}, { content: '' }, 1, new Set(), []);
    assert.equal(h.refusedInARow, 0);
  });

  it('lets a check of an earlier step read more than one page after the last step succeeded', () => {
    const { h } = holds();
    const steps = [passed(1)];
    h.ran('report_step', {}, { content: '{}' }, 1, new Set(), steps);
    assert.match(h.hold(SNAPSHOT, {}, 1, steps)?.signature ?? '', /^succeeded:/);
    h.needRead();
    assert.equal(h.hold(SNAPSHOT, {}, 1, steps), undefined);
    h.ran(CLICK, {}, { content: '' }, 1, new Set([1]), steps);
    assert.equal(h.hold(SNAPSHOT, {}, 1, steps), undefined);
    assert.ok(h.hold(SNAPSHOT, {}, 1, steps), 'the same page read twice is still held');
  });

  it('holds page reads after a step succeeded, until the next step begins', () => {
    const { h } = holds();
    const steps: StepResult[] = [];
    assert.equal(h.hold('report_step', {}, 1, steps), undefined);
    steps.push(passed(1));
    h.ran('report_step', {}, { content: '' }, 1, new Set(), steps);
    assert.match(h.hold(SNAPSHOT, {}, 2, steps)?.signature ?? '', /^succeeded:/);
    assert.equal(h.hold('begin_step', { index: '2' }, 2, steps), undefined);
    assert.equal(h.hold(SNAPSHOT, {}, 2, steps), undefined);
  });

  it('holds reads of an open form past the limit, and lets them run again after an action', () => {
    const { h } = holds();
    h.hold(CLICK, {}, 1, []);
    h.progress.formOpen = true;
    for (let i = 0; i < OBSERVATION_LIMIT; i++) {
      const args = { ref: `e${i}` };
      assert.equal(h.hold(SNAPSHOT, args, 1, []), undefined);
      h.ran(SNAPSHOT, args, { content: '' }, 1, new Set(), []);
    }
    assert.deepEqual(h.hold(SNAPSHOT, { ref: 'next' }, 1, []), { signature: 'observation:1', content: OBSERVATION_LIMIT_MESSAGE });
    h.ran(CLICK, {}, { content: '' }, 1, new Set(), []);
    assert.equal(h.hold(SNAPSHOT, { ref: 'again' }, 1, []), undefined);
  });

  it('starts each step with no form open', () => {
    const { h } = holds();
    h.hold(CLICK, {}, 1, []);
    h.progress.formOpen = true;
    h.hold(CLICK, {}, 2, []);
    assert.equal(h.progress.formOpen, false);
    assert.equal(h.progress.step, 2);
  });
});
