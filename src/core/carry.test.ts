import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { TestCase, TestResult } from '../testing/types.js';
import { applyCarriedValues, carryKey, rememberValues, type CarriedValues } from './carry.js';
import { runCases } from './runner.js';

const result = (id: string, outcome: TestResult['outcome'], data: Record<string, string>, over: Partial<TestResult> = {}): TestResult => ({
  testCaseId: id, title: `Case ${id}`, outcome, runState: 'completed', startedAt: '', finishedAt: '', durationMs: 0, steps: [], artifacts: [], data, ...over,
});

const later = (unresolved: string[]): TestCase => ({
  id: 'B', source: 'local', title: 'Use the document',
  steps: [{ index: 1, action: 'Open the document @CreatedNumber for account @AccountCode', expected: '@CreatedNumber is complete' }],
  parameters: { row: 1, rows: 1, filled: ['Currency'], unresolved },
});

describe('a value stays with the case that created it', () => {
  it('treats case, spaces, underscores and a leading @ as the same name', () => {
    assert.equal(carryKey('@Field_Name'), carryKey('fieldname'));
    assert.notEqual(carryKey('AccountCode'), carryKey('AccountCodeName'));
  });

  it('remembers values only from a case that passed, and not from an interrupted one', () => {
    const c: CarriedValues = new Map();
    rememberValues(c, result('1', 'failed', { CreatedNumber: 'DOC-1' }));
    rememberValues(c, result('2', 'blocked', { CreatedNumber: 'DOC-2' }));
    rememberValues(c, result('3', 'passed', { CreatedNumber: 'DOC-3' }, { interrupted: true }));
    assert.equal(c.size, 0);
    rememberValues(c, result('4', 'passed', { '@AccountCode': 'AC-1', 'created number': 'DOC-4', empty: '' }));
    assert.deepEqual([...c.values()].map((v) => [v.name, v.value, v.from]), [['AccountCode', 'AC-1', '4'], ['created number', 'DOC-4', '4']]);
    rememberValues(c, result('5', 'passed', { CreatedNumber: 'DOC-5' }));
    assert.equal(c.get(carryKey('CreatedNumber'))?.value, 'DOC-5', 'the latest passing case wins inside the store');
  });

  it('does not fill a later case from another case', () => {
    const c: CarriedValues = new Map();
    rememberValues(c, result('A', 'passed', { CreatedNumber: 'DOC-7', Currency: 'EUR' }));
    const next = later(['CreatedNumber', 'AccountCode']);
    const { tc, used } = applyCarriedValues(next, c);
    assert.deepEqual(used, []);
    assert.equal(tc, next);
    assert.match(tc.steps[0].action, /@CreatedNumber/);
    assert.match(tc.steps[0].expected ?? '', /@CreatedNumber/);
  });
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
