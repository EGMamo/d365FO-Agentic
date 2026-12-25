import assert from 'node:assert/strict';
import { afterEach, it } from 'node:test';
import type { AppConfig } from '../config/index.js';
import { selectPoints } from '../core/points.js';
import { caseFingerprint, publicationBlock } from '../core/verdict.js';
import type { TestResult } from '../testing/types.js';
import { AzureDevOpsClient } from './client.js';
import { casePatch, editableCase, stepField } from './authoring.js';
import { matchResultIds } from './publication.js';

const original = globalThis.fetch;
afterEach(() => { globalThis.fetch = original; });
const client = new AzureDevOpsClient({
  AZDO_ORG_URL: 'https://offline.invalid', AZDO_PROJECT: 'demo', AZDO_AUTH: 'pat', AZDO_PAT: 'fixture', AZDO_TRUSTED_HOST: 'offline.invalid',
  AZDO_HTTP_MAX_RETRIES: 2, AZDO_HTTP_TIMEOUT_MS: 500, AZDO_HTTP_RETRY_BASE_MS: 1,
} as AppConfig);

it('loads 501 cases in suite order, requires a configuration and refuses omitted work items', async () => {
  const ids = Array.from({ length: 501 }, (_, i) => ({ testCase: { id: String(i + 1) } }));
  const sizes: number[] = [];
  let omit = false;
  globalThis.fetch = async input => {
    const url = new URL(String(input));
    if (url.pathname.endsWith('/testcases')) return url.searchParams.has('continuationToken')
      ? Response.json({ value: ids.slice(300) })
      : Response.json({ value: ids.slice(0, 300) }, { headers: { 'x-ms-continuationtoken': 'next' } });
    if (url.pathname.endsWith('/points')) {
      const start = Number(url.searchParams.get('$skip'));
      const value = [...ids, ids[0]].slice(start, start + 200).map((item, i) => ({ ...item, id: start + i + 1 }));
      return Response.json({ value });
    }
    const batch = url.searchParams.get('ids')!.split(',');
    sizes.push(batch.length);
    if (omit) batch.shift();
    return Response.json({ value: batch.reverse().map(id => ({ id: Number(id), fields: { 'System.Title': id } })) });
  };
  const cases = await client.listTestCases('1', '2');
  assert.deepEqual(sizes, [200, 200, 101]);
  assert.deepEqual(cases.map(c => c.id), ids.map(c => c.testCase.id));
  assert.throws(() => selectPoints(cases), /configuration/);
  assert.throws(() => selectPoints(cases, ['1:2']), /configuration/);
  assert.equal(selectPoints(cases, ['1:502'])[0], '1:502');
  assert.equal(cases.at(-1)?.testPointId, 501);
  omit = true;
  await assert.rejects(client.listTestCases('1', '2'), /omitted case 1/);
});

it('does not repeat writes on outage or roll back another revision', async () => {
  let calls = 0;
  globalThis.fetch = async () => { calls++; return new Response('offline', { status: 503 }); };
  await assert.rejects(client.saveCase({ title: 'Test', steps: [] }), /503/);
  assert.equal(calls, 1);
  const replies = [{ rev: 4, fields: {} }, { rev: 5 }, { rev: 6, fields: {} }];
  calls = 0;
  globalThis.fetch = async () => Response.json(replies[calls++]);
  await assert.rejects(client.saveParameterValues('1', { Vendor: 'A' }), /No rollback/);
  assert.equal(calls, 3);
});

it('matches reversed results and rejects ambiguous mappings', () => {
  const key = (id: string) => ({ testPoint: { id } });
  const reversed = [{ id: 5, ...key('2') }, { id: 6, ...key('1') }];
  assert.deepEqual(matchResultIds([key('1'), key('2')], reversed), [6, 5]);
  assert.throws(() => matchResultIds([key('1'), key('2')], [{ id: 1 }, { id: 2 }]), /unique/);
});

it('blocks diagnostic, interrupted and unverified outcomes even under live metadata', () => {
  for (const flags of [{ executionMode: 'diagnostic' }, { executionState: 'interrupted' }, { verification: { required: [1], verified: [] } }]) {
    assert.ok(publicationBlock([{ outcome: 'passed', ...flags } as TestResult], 'live'));
  }
  const tc = { id: '1', source: 'local' as const, title: 'Test', steps: [{ index: 1, action: 'Inspect', expected: 'Posted' }] };
  assert.notEqual(caseFingerprint(tc), caseFingerprint({ ...tc, steps: [{ ...tc.steps[0], expected: 'Pending' }] }));
});

it('round trips plain Azure steps and refuses lossy formatting and shared steps', () => {
  const content = { title: 'Test', steps: [{ index: 1, action: 'a < b & c', expected: 'x > y' }] };
  const xml = String(casePatch(content).at(-1)!.value);
  const read = (text: string) => editableCase('3', { rev: 7, fields: { 'System.Title': 'Test', 'System.WorkItemType': 'Test Case', [stepField]: text } });
  const remote = read(xml);
  assert.deepEqual(remote.steps, content.steps);
  assert.deepEqual(casePatch(content, remote)[0], { op: 'test', path: '/rev', value: 7 });
  assert.throws(() => read(xml.replace('false', 'true')), /preserve/);
  assert.throws(() => read('<steps><compref ref="1"/></steps>'), /preserve/);
});
