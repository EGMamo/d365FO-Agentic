import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { runCases } from './runner.js';
import { iterationCount, testCaseForIteration } from './iterations.js';
import type { TestCase, TestResult } from '../testing/types.js';

function parameterized(id: string): TestCase {
  return {
    id, source: 'devops', title: `Case ${id}`,
    steps: [{ index: 1, action: 'Use one' }],
    sourceSteps: [{ index: 1, action: 'Use @Value and @Order', actionPath: '00000002' }],
    parameterData: [{ names: ['Value'], rows: [{ Value: 'one' }, { Value: 'two' }] }],
  };
}

const result = (tc: TestCase, outcome: TestResult['outcome'], data: Record<string, string> = {}): TestResult => ({
  testCaseId: tc.id, title: tc.title, outcome, runState: outcome === 'passed' ? 'completed' : 'failed',
  startedAt: '2026-01-01T00:00:00.000Z', finishedAt: '2026-01-01T00:00:01.000Z', durationMs: 1000,
  steps: [{ index: 1, status: outcome === 'passed' ? 'passed' : 'failed', durationMs: 1, actionPath: '00000002' }], artifacts: [], data,
});

describe('multi-row iterations', () => {
  it('retains every local/shared row and substitutes each independently, with first row as the default', async () => {
    const tc = parameterized('10');
    assert.equal(iterationCount(tc), 2);
    assert.equal(testCaseForIteration(tc, 1).steps[0].action, 'Use two and @Order');
    assert.deepEqual(testCaseForIteration(tc, 1).parameters, { row: 2, rows: 2, filled: ['Value'], unresolved: ['Order'], carried: [] });

    const seen: string[] = [];
    const one = await runCases({ async runTestCase(t) { seen.push(t.steps[0].action); return result(t, 'passed'); } }, [tc], () => {});
    assert.deepEqual(seen, ['Use one and @Order']);
    assert.equal(one.results[0].iteration?.row, 1);

    seen.length = 0;
    const all = await runCases({ async runTestCase(t) { seen.push(t.steps[0].action); return result(t, 'passed'); } }, [tc], () => {}, undefined, { allIterations: true });
    assert.deepEqual(seen, ['Use one and @Order', 'Use two and @Order']);
    assert.deepEqual(all.results.map((r) => [r.testCaseId, r.iteration]), [['10', { row: 1, count: 2 }], ['10', { row: 2, count: 2 }]]);
  });

  it('does not copy a value into the next row or the next case', async () => {
    const creator = parameterized('20');
    const consumer = parameterized('21');
    const seen: Array<[string, string]> = [];
    const out = await runCases({
      async runTestCase(tc) {
        seen.push([tc.id, tc.steps[0].action]);
        if (tc.id === '20') return result(tc, tc.parameters?.row === 2 ? 'failed' : 'passed', { Order: `SO-${tc.parameters?.row}` });
        return result(tc, 'passed');
      },
    }, [creator, consumer], () => {}, undefined, { allIterations: true });
    assert.deepEqual(seen, [
      ['20', 'Use one and @Order'], ['20', 'Use two and @Order'],
      ['21', 'Use one and @Order'], ['21', 'Use two and @Order'],
    ]);
    assert.equal(out.results.length, 4);
    assert.equal(out.results[1].outcome, 'failed');
    assert.ok(!seen.some(([, action]) => /SO-/.test(action)), 'a value from one row or case is not copied into another');
  });

  it('reruns just the requested data rows, in source order and with their original metadata', async () => {
    const cases = [parameterized('1'), parameterized('2')];
    const seen: string[] = [];
    const runner = {
      async runTestCase(tc: TestCase) {
        assert.equal(tc.steps[0].actionPath, '00000002');
        seen.push(tc.steps[0].action);
        return result(tc, 'passed');
      },
    };
    const out = await runCases(runner, cases, () => {}, undefined, { caseRows: ['1:2', '1:2', '2:2', '2:1'] });
    assert.deepEqual(seen, ['Use two and @Order', 'Use one and @Order', 'Use two and @Order']);
    assert.deepEqual(out.results.map((r) => [r.testCaseId, r.iteration?.row]), [['1', 2], ['2', 1], ['2', 2]]);
  });

  it('rejects missing rows and conflicting flags before any case starts', async () => {
    let calls = 0;
    const runner = { async runTestCase(tc: TestCase) { calls++; return result(tc, 'passed'); } };
    for (const pick of ['2:0', '2:3', '3:1', '1:x']) {
      await assert.rejects(runCases(runner, [parameterized('1'), parameterized('2')], () => {}, undefined, { caseRows: [pick] }), /row/i);
    }
    await assert.rejects(runCases(runner, [parameterized('1')], () => {}, undefined, { caseRows: ['1:1'], allIterations: true }), /all-iterations/);
    assert.equal(calls, 0);
  });
});
