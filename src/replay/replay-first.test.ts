import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { describe, it } from 'node:test';
import { testCaseForIteration } from '../core/iterations.js';
import { valuesForRow } from '../devops/parameters.js';
import type { TestCase } from '../testing/types.js';
import { loadReplayPlan, parseRecordedSpec, readStepResult, replayableStep, replayFirstSkipReason, replayRecordedSteps, replayStepCode, unknownStatements } from './replay-first.js';
import { renderSpec, writeSpec, type SpecInput } from './spec.js';
import { fakePage, vmRunner } from './replay-first.fakes.js';

const BASE = 'https://x.sandbox.operations.dynamics.com';
const tc: TestCase = {
  id: '30', source: 'devops', title: 'Create purchase order',
  steps: [
    { index: 1, action: 'Open purchase orders and create a new one for vendor @Vendor' },
    { index: 2, action: 'Save the order', expected: 'A purchase order number is assigned' },
  ],
};

function specInput(dir: string, testCase = tc, steps = [
  { index: 1, code: ["await page.goto('" + BASE + "/?cmp=USMF&mi=PurchTableListPage');", "await page.getByTestId('SystemDefinedNewButton').click();", "await page.getByTestId('PurchTable_OrderAccount').fill('1001');"] },
  { index: 2, code: ["await page.getByTestId('SystemDefinedSaveButton').click();", "await expect(page.getByTestId('PurchTable_PurchId')).toHaveValue('PO-000123');"] },
]): SpecInput {
  return {
    cfg: { REPORT_DIR: dir, testsDir: path.join(dir, 'replay'), D365_BASE_URL: BASE, PW_BROWSER: 'chromium', PW_HEADLESS: true } as SpecInput['cfg'],
    testCase: { ...testCase, parameterData: [{ names: ['Vendor'], rows: [{ Vendor: '1001' }] }], parameters: { row: 1, rows: 1, filled: ['Vendor'], unresolved: [] } },
    rows: [{ Vendor: '1001' }], recordedRow: 0, setup: [], steps,
    vars: [{ name: 'purchId', value: 'PO-000123', expression: "page.getByTestId('PurchTable_PurchId').inputValue()", step: 2, at: 2 }],
    result: { outcome: 'passed', summary: 'ok' },
  };
}

describe('parseRecordedSpec', () => {
  it('reads back each step block of a generated spec, with data and variable references kept', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'replay-first-'));
    const parsed = parseRecordedSpec(renderSpec(specInput(dir)))!;
    assert.deepEqual([...parsed.steps.keys()], [1, 2]);
    assert.ok(parsed.steps.get(1)!.some((l) => l.includes("page.goto('./?cmp=USMF&mi=PurchTableListPage')")), 'URLs stay environment-relative');
    assert.ok(parsed.steps.get(1)!.some((l) => l.includes('.fill(data.Vendor)')), 'the data row is referenced, not the literal');
    assert.ok(parsed.steps.get(2)!.some((l) => /toHaveValue\('PO-000123'\)/.test(l)), 'a check made before the capture keeps the literal it saw');
    assert.ok(parsed.steps.get(2)!.at(-1)!.startsWith('vars.purchId = await'));
    assert.ok(!parsed.steps.get(2)!.some((l) => l.startsWith('// Expected')), 'comments are not code');
  });

  it('refuses a file that is not in the generated shape', () => {
    assert.equal(parseRecordedSpec("    await test.step('Step 1: x', async () => {\n      await page.click('a');\n"), undefined);
  });
});

describe('replayableStep', () => {
  it('needs recorded code, and a recorded check when the step has an expected result', () => {
    assert.deepEqual(replayableStep(['await page.click()'], undefined), { ok: true });
    assert.equal(replayableStep(['// TODO: no browser actions were recorded for this step – add them or verify manually.'], undefined).ok, false);
    assert.equal(replayableStep(undefined, undefined).ok, false);
    const unchecked = replayableStep(['await page.getByTestId("Save").click();'], 'Order is saved');
    assert.equal(unchecked.ok, false);
    assert.match((unchecked as { reason: string }).reason, /no check/);
    assert.deepEqual(replayableStep(["await expect(page.getByText('Saved')).toBeVisible();"], 'Order is saved'), { ok: true });
  });
});

describe('replayFirstSkipReason', () => {
  it('leaves cases that use another case\'s values to the agent', () => {
    assert.equal(replayFirstSkipReason(tc), undefined);
    assert.match(replayFirstSkipReason({ ...tc, steps: [{ index: 1, action: 'Open the purchase order assigned in TC-S2P-083' }] })!, /another test case/);
    assert.match(replayFirstSkipReason({ ...tc, priorValues: [{ name: 'PurchId', value: 'PO-1', from: '30', named: true }] })!, /earlier cases/);
    assert.match(replayFirstSkipReason({ ...tc, priorValues: [{ name: 'PurchId', value: 'PO-1', from: 'Given', named: false, given: true }] })!, /given for this run/);
  });
});

describe('replayStepCode', () => {
  it('runs in a sandbox that has only page: relative URLs, data, captured vars and the D365 wait work', async () => {
    const page = fakePage({ PurchTable_PurchId: 'PO-000777' });
    const run = vmRunner(page);
    const res = await run(replayStepCode([
      "await page.goto('./?cmp=USMF&mi=PurchTableListPage');",
      'await waitForD365(page);',
      'await page.getByTestId("PurchTable_OrderAccount").fill(data.Vendor);',
      'vars.purchId = await page.getByTestId("PurchTable_PurchId").inputValue();',
      'await expect(page.getByTestId("PurchTable_PurchId")).toHaveValue(vars.purchId);',
      'await new Promise(f => setTimeout(f, 1000));',
    ], { Vendor: '1001' }, { earlier: 'kept' }, BASE));
    assert.deepEqual(res, { ok: true, vars: { earlier: 'kept', purchId: 'PO-000777' } });
    assert.deepEqual(page.calls, [`goto ${BASE}/?cmp=USMF&mi=PurchTableListPage`, "fill getByTestId('PurchTable_OrderAccount') 1001"]);
  });

  it('fails a check that does not hold, supports .not, and refuses matchers it does not implement', async () => {
    const page = fakePage({ Status: 'Draft' }, ['Error']);
    const run = vmRunner(page);
    const failed = await run(replayStepCode(["await expect(page.getByTestId('Status')).toHaveValue('Confirmed');"], {}, {}, BASE));
    assert.equal(failed.ok, false);
    assert.match((failed as { error: string }).error, /Replay check failed: expect\(getByTestId\('Status'\)\)\.toHaveValue \(value "Draft"\)/);
    assert.deepEqual(await run(replayStepCode(["await expect(page.getByText('Error')).not.toBeVisible();", "await expect(page.getByTestId('Status')).toContainText('Dra');"], {}, {}, BASE)), { ok: true, vars: {} });
    const unknown = await run(replayStepCode(["await expect(page.getByTestId('Grid')).toMatchAriaSnapshot(`- row`);"], {}, {}, BASE));
    assert.equal(unknown.ok, false);
    assert.match((unknown as { error: string }).error, /cannot check expect\(\.\.\.\)\.toMatchAriaSnapshot/);
  });
});

describe('the page a replay works on', () => {
  const click = "await page.getByTestId('Save').click();";
  const run = (page: ReturnType<typeof fakePage>, lines: string[], hosts?: string[]) => vmRunner(page)(replayStepCode(lines, {}, {}, BASE, hosts));

  it('stops between two actions if the first changes company', async () => {
    const page = fakePage({}, [], { Save: BASE + '/?cmp=USMF&CMP=DEMF' });
    page.moveTo(BASE + '/?cmp=USMF');
    const result = await vmRunner(page)(replayStepCode([click, click], {}, {}, BASE, undefined, 'USMF'));
    assert.equal(result.ok, false);
    assert.equal(page.calls.length, 1);
  });

  it('does not start a step on another host', async () => {
    const page = fakePage();
    page.moveTo('https://other.example/a');
    const res = await run(page, [click]);
    assert.match((res as { error: string }).error, /other\.example/);
    assert.deepEqual(page.calls, []);
  });

  it('stops after a navigation or a wait that ended on another host', async () => {
    const opened = fakePage();
    assert.equal((await run(opened, ["await page.goto('https://other.example/');", click])).ok, false);
    assert.deepEqual(opened.calls, ['goto https://other.example/']);

    const redirected = fakePage();
    redirected.moveTo(`${BASE}/`);
    redirected.waitForLoadState = async () => { redirected.moveTo('https://x.sandbox.operations.dynamics.com.other.example/'); return undefined; };
    assert.equal((await run(redirected, ['await waitForD365(page);', click])).ok, false);
    assert.deepEqual(redirected.calls, []);
  });

  it('returns the F&O pages it went through, but not the one on another host that stopped it', async () => {
    const page = fakePage({}, [], { Save: 'https://other.example/?mi=CustTable' });
    const evaluated: string[] = [];
    page.evaluate = async () => { evaluated.push(page.url()); return false; };
    const fn = vm.runInNewContext(`(${replayStepCode([`await page.goto('${BASE}/?mi=PurchTable');`, click], {}, {}, BASE)})`, { page }) as (p: unknown) => Promise<unknown>;
    const ran = readStepResult(JSON.parse(JSON.stringify(await fn(page))));
    assert.match(ran.error ?? '', /other\.example/);
    assert.deepEqual(ran.pages.map((p) => p.url), [`${BASE}/?mi=PurchTable`]);
    assert.ok(evaluated.every((url) => url.startsWith(BASE)), 'nothing is read on the other host');
  });

  it('works on the F&O host, the Microsoft sign-in and a host the user allowed', async () => {
    for (const [url, hosts] of [[`${BASE}/?mi=A`], [`${BASE}:443/`], ['https://login.microsoftonline.com/x'], ['https://a.help.example/', ['*.help.example']]] as Array<[string, string[]?]>) {
      const page = fakePage();
      page.moveTo(url);
      assert.deepEqual(await run(page, [click], hosts), { ok: true, vars: {} }, url);
    }
  });
});

describe('replayRecordedSteps', () => {
  it('does not use a saved value from another row when shared parameter sets have different lengths', async () => {
    const input = specInput(await mkdtemp(path.join(tmpdir(), 'replay-first-')));
    const original = {
      ...tc, sourceSteps: tc.steps, parameterData: [
        { names: ['Vendor'], rows: [{ Vendor: '1001' }] },
        { names: ['Item'], rows: [{ Item: 'ABC' }, { Item: 'DEF' }] },
      ],
    };
    input.testCase = testCaseForIteration(original, 0);
    input.rows = [0, 1].map(i => valuesForRow(original.parameterData, i));
    const { dataFile } = writeSpec(input);
    assert.deepEqual(JSON.parse(fs.readFileSync(dataFile, 'utf8'))[1], { Item: 'DEF' });
    const second = testCaseForIteration(original, 1);
    assert.deepEqual(second.parameters?.unresolved, ['Vendor']);
    // An older recording might already have copied row one's value into the second row.
    fs.writeFileSync(dataFile, JSON.stringify([input.rows[0], { ...input.rows[1], Vendor: '1001' }]));
    assert.ok('skip' in loadReplayPlan(input.cfg, second, input.rows[1]));
  });

  it('requires a matching data row and all its referenced values before replay', async () => {
    const input = specInput(await mkdtemp(path.join(tmpdir(), 'replay-first-')));
    input.rows.push({ Vendor: '2002' });
    const second = testCaseForIteration({ ...tc, parameterData: [{ names: ['Vendor'], rows: input.rows }] }, 1);
    const { dataFile } = writeSpec(input);
    const loaded = loadReplayPlan(input.cfg, second);
    assert.ok('plan' in loaded);
    assert.equal(loaded.plan.data.Vendor, '2002');
    assert.ok('skip' in loadReplayPlan(input.cfg, second, { Vendor: 'lookup: active' }));
    for (const rows of [[input.rows[0]], [input.rows[0], {}], [input.rows[0], { Vendor: '  ' }]]) {
      fs.writeFileSync(dataFile, JSON.stringify(rows));
      assert.ok('skip' in loadReplayPlan(input.cfg, second));
    }
    fs.unlinkSync(dataFile);
    assert.ok('skip' in loadReplayPlan(input.cfg, second));
  });

  it('replays a passing recording end to end and reports each checked step as verified', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'replay-first-'));
    const input = specInput(dir);
    writeSpec(input);
    const loaded = loadReplayPlan(input.cfg, input.testCase, { Vendor: '1002' });
    assert.ok('plan' in loaded);
    assert.equal(loaded.plan.data.Vendor, '1002', 'this run\'s parameter value wins over the saved row');
    const page = fakePage({ PurchTable_PurchId: 'PO-000123' });
    const out = await replayRecordedSteps(input.testCase, loaded.plan, BASE, vmRunner(page));
    assert.equal(out.handoff, undefined);
    assert.deepEqual(out.replayed.map((s) => [s.index, s.status, s.verified]), [[1, 'passed', undefined], [2, 'passed', true]]);
    assert.deepEqual(out.vars, { purchId: 'PO-000123' }, 'captured values come back for later steps and cases');
    assert.ok(page.calls.includes("fill getByTestId('PurchTable_OrderAccount') 1002"));
  });

  // A check of a number F&O generates (a new PO number) cannot hold on the next run: the step goes to the agent.
  it('hands over at the first step that fails, with the error', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'replay-first-'));
    const input = specInput(dir);
    writeSpec(input);
    const loaded = loadReplayPlan(input.cfg, input.testCase);
    assert.ok('plan' in loaded);
    const out = await replayRecordedSteps(input.testCase, loaded.plan, BASE, vmRunner(fakePage({ PurchTable_PurchId: 'PO-000124' })));
    assert.deepEqual(out.replayed.map((s) => s.index), [1]);
    assert.equal(out.handoff?.index, 2);
    assert.match(out.handoff!.reason, /The recorded actions failed: Replay check failed/);
  });

  it('does not start from a spec with a statement the app does not record', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'replay-first-'));
    const input = specInput(dir);
    const { specFile } = writeSpec(input);
    const source = fs.readFileSync(specFile, 'utf8');
    fs.writeFileSync(specFile, source.replace("      await page.getByTestId('SystemDefinedNewButton').click();", "$&\n      console.log('added by hand');"));
    const loaded = loadReplayPlan(input.cfg, input.testCase);
    assert.match((loaded as { skip: string }).skip, /statement the app does not record/);
    assert.deepEqual(unknownStatements(input.cfg.testsDir), [path.basename(specFile)]);
    fs.writeFileSync(specFile, source.replace("      await page.getByTestId('SystemDefinedNewButton').click();", "$&\n      await page.screenshot({\n        path: 'a.png'\n      });"));
    const plan = loadReplayPlan(input.cfg, input.testCase);
    assert.ok('plan' in plan && ![...plan.plan.steps.values()].flat().join().includes('screenshot'), 'a screenshot of an older recording is left out');
    assert.deepEqual(unknownStatements(input.cfg.testsDir), []);
  });

  it('does not start from a draft (fixme) recording or a missing one', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'replay-first-'));
    const input = specInput(dir);
    assert.deepEqual(loadReplayPlan(input.cfg, input.testCase), { skip: 'no recording yet' });
    const { specFile } = writeSpec({ ...input, result: { outcome: 'failed', summary: 'x' } });
    assert.match(fs.readFileSync(specFile, 'utf8'), /test\.fixme/);
    assert.deepEqual(loadReplayPlan(input.cfg, input.testCase), { skip: 'the recording did not pass (fixme)' });
  });

  it('tracks D365_COMPANY in fingerprints when legalEntity is unset and tolerates CRLF specs', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'replay-first-'));
    const input = specInput(dir);
    input.cfg = { ...input.cfg, D365_COMPANY: 'USMF' };
    const { specFile } = writeSpec(input);
    const crlf = fs.readFileSync(specFile, 'utf8').replace(/\r?\n/g, '\r\n');
    fs.writeFileSync(specFile, crlf, 'utf8');
    assert.ok('plan' in loadReplayPlan(input.cfg, input.testCase), 'CRLF fingerprint must still load');
    assert.ok('skip' in loadReplayPlan({ ...input.cfg, D365_COMPANY: 'GBSI' }, input.testCase), 'company change invalidates default-company recording');

    const explicit = { ...input.testCase, legalEntity: 'DEMF' };
    writeSpec({ ...input, testCase: explicit });
    assert.ok('plan' in loadReplayPlan({ ...input.cfg, D365_COMPANY: 'GBSI' }, explicit), 'explicit legalEntity keeps recording valid across D365_COMPANY changes');
  });
});
