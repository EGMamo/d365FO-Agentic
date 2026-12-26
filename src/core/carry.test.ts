import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { TestCase, TestResult } from '../testing/types.js';
import { givenValues, priorValuesFor } from './carry.js';
import { runCases } from './runner.js';

const result = (id: string, outcome: TestResult['outcome'], data: Record<string, string>, over: Partial<TestResult> = {}): TestResult => ({
  testCaseId: id, title: `Case ${id}`, outcome, runState: 'completed', startedAt: '', finishedAt: '', durationMs: 0, steps: [], artifacts: [], data, ...over,
});

const later = (unresolved: string[]): TestCase => ({
  id: 'B', source: 'local', title: 'Use the document',
  steps: [{ index: 1, action: 'Open the document @CreatedNumber for account @AccountCode', expected: '@CreatedNumber is complete' }],
  parameters: { row: 1, rows: 1, filled: ['Currency'], unresolved },
});

describe('a run of several cases', () => {
  const orchestrator = (outcomes: Record<string, { outcome: TestResult['outcome']; data?: Record<string, string> }>) => {
    const seen: TestCase[] = [];
    return {
      seen,
      runTestCase: async (tc: TestCase): Promise<TestResult> => {
        seen.push(tc);
        const o = outcomes[tc.id] ?? { outcome: 'passed' as const };
        return result(tc.id, o.outcome, o.data ?? {});
      },
    };
  };
  const first: TestCase = { id: 'A', source: 'local', title: 'Create the document', steps: [{ index: 1, action: 'Create it' }] };

  it('leaves the next case\'s step text unchanged after a passed case', async () => {
    const o = orchestrator({ A: { outcome: 'passed', data: { CreatedNumber: 'DOC-7' } } });
    const lines: string[] = [];
    await runCases(o, [first, later(['CreatedNumber'])], (l) => lines.push(l));
    assert.equal(o.seen[1].steps[0].action, 'Open the document @CreatedNumber for account @AccountCode');
    assert.deepEqual(o.seen[1].parameters?.unresolved, ['CreatedNumber']);
    assert.ok(!lines.some((l) => /earlier cases/.test(l)));
  });

  it('leaves the step text unchanged when the earlier case failed or the later case runs alone', async () => {
    const failed = orchestrator({ A: { outcome: 'failed', data: { CreatedNumber: 'DOC-7' } } });
    await runCases(failed, [first, later(['CreatedNumber'])], () => undefined);
    assert.match(failed.seen[1].steps[0].action, /@CreatedNumber/);
    const alone = orchestrator({});
    await runCases(alone, [later(['CreatedNumber'])], () => undefined);
    assert.match(alone.seen[0].steps[0].action, /@CreatedNumber/);
  });
});

describe('values from an earlier case of the run', () => {
  const later = { id: '29', title: 'TC-S2P-088 - Confirm the purchase order', steps: [{ index: 1, action: 'Open the purchase order number assigned in TC-S2P-083.' }] };
  const earlier = { testCaseId: '30', title: 'TC-S2P-083 - Create a purchase order', outcome: 'passed' as const, data: { purchaseOrderNumber: '00000282' } };

  it('lists what a passed case recorded for a later case that names it', () => {
    assert.deepEqual(priorValuesFor(later, [earlier]), [{ from: 'TC-S2P-083', name: 'purchaseOrderNumber', value: '00000282', named: true }]);
  });

  it('lists nothing from a case that did not pass, and marks what the case does not name', () => {
    assert.deepEqual(priorValuesFor(later, [{ ...earlier, outcome: 'blocked' as const }]), []);
    assert.deepEqual(priorValuesFor({ ...later, steps: [{ index: 1, action: 'Open the order from the previous case.' }] }, [earlier]), [{ from: earlier.title, name: 'purchaseOrderNumber', value: '00000282', named: false }]);
    const third = { ...earlier, testCaseId: '31', title: 'Receive', data: Object.fromEntries(Array.from({ length: 60 }, (_, i) => [`v${i}`, String(i + 1)])) };
    const both = priorValuesFor(later, [earlier, third]);
    assert.deepEqual([both[0].named, both[1].from, both.length], [true, 'Receive', 41]);
  });

  it('uses the newest passing value from the same row, including for a local TC- id', () => {
    const local = { ...earlier, testCaseId: 'TC-S2P-083', title: 'Create the order' };
    const otherRow = { ...local, iteration: { row: 2, count: 2 }, data: { Order: 'OTHER' } };
    const newest = { ...local, data: { '@Order': 'NEW', Empty: '' } };
    assert.deepEqual(priorValuesFor(later, [local, newest, otherRow, { ...local, interrupted: true }]), [
      { from: 'TC-S2P-083', name: 'Order', value: 'NEW', named: true },
    ]);
    assert.deepEqual(priorValuesFor(later, [local], 2), []);
    assert.deepEqual(priorValuesFor({ ...later, id: local.testCaseId }, [local]), []);
  });

  it('takes a value from another company only when the case names the one that recorded it', () => {
    const unnamed = { ...later, steps: [{ index: 1, action: 'Open the order from the previous case.' }] };
    const elsewhere = { ...earlier, company: 'DEMF' };
    assert.deepEqual(priorValuesFor(unnamed, [elsewhere], 1, 'USMF'), []);
    assert.equal(priorValuesFor(unnamed, [elsewhere], 1, 'demf').length, 1);
    assert.equal(priorValuesFor(later, [elsewhere], 1, 'USMF').length, 1);
  });
});

describe('values given for the run', () => {
  it('reads a name and a value, which may itself contain an equals sign', () => {
    assert.deepEqual(givenValues(['@Order = PO=1']), [{ from: 'Given when the run was started', name: 'Order', value: 'PO=1', named: false, given: true }]);
    for (const bad of ['Order', '=PO-1', 'Order=', 'Order=a\nb']) assert.throws(() => givenValues([bad]), /--value takes a name and a value/);
  });
});
