import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { AppConfig } from '../config/index.js';
import type { TestCase } from '../testing/types.js';
import { baseSystemPrompt, caseActionRules, dialogTitleHasStepWords, isLineStep, pathPages, stepActionLine, stepModulePath, stepNamesDialog, stepSearchWords, testCaseUserPrompt, titleNamesPage } from './prompts.js';

const cfg = {
  D365_BASE_URL: 'https://x.example', D365_COMPANY: 'USMF', AGENT_JUDGE_UNSET: true, AGENT_IGNORE_USER_ROLE: true,
  AGENT_ODATA: true, AGENT_FILL_FROM_ERP: true,
} as AppConfig;

const tc = (action: string): TestCase => ({ id: '1', source: 'local', title: 'A case', steps: [{ index: 1, action }] });

describe('case action rules', () => {
  it('states the four rules once and does not name a form, a button, or another case', () => {
    const rules = caseActionRules();
    assert.match(rules, /Open the form the step names/);
    assert.match(rules, /Add a line on the open record/);
    assert.match(rules, /value from another case/);
    assert.match(rules, /choose a suitable existing record/);
    assert.match(rules, /same data query/);
    assert.match(rules, /form already open/);
    assert.match(rules, /not missing data/);
    assert.match(rules, /step stays in progress/);
    assert.doesNotMatch(rules, /asked again, stops/);
    const prompt = baseSystemPrompt(cfg);
    assert.equal(prompt.split('On every case:').length, 2);
    assert.doesNotMatch(prompt, /Supplier requests|Supplier payment journal|SystemDefinedNewButton|Work items assigned to me/);
  });

  it('explains the run budget line only when the meter is on', () => {
    assert.match(baseSystemPrompt({ ...cfg, AGENT_USAGE_METER: true }), /`\[Run budget\]` after your tool results comes from the test runner/);
    assert.doesNotMatch(baseSystemPrompt({ ...cfg, AGENT_USAGE_METER: false }), /Run budget/);
  });

  it('states the repeat rules once and does not ask for a snapshot after every action', () => {
    const prompt = baseSystemPrompt(cfg);
    assert.equal(prompt.split('the same browser snapshot').length, 2);
    assert.doesNotMatch(prompt, /After every action that opens or saves a form, or runs a lookup, take a fresh/);
    assert.match(prompt, /read it instead of taking another `browser_snapshot`/);
  });

  it('takes the page name the current step wrote', () => {
    assert.equal(stepSearchWords('Navigate to: One module > Another area > Words the step wrote. Then stop.', 'Other caption'), 'Words the step wrote');
    assert.equal(stepSearchWords('Open the page named here', 'page named here'), 'page named here');
    assert.equal(stepSearchWords('Check the total', 'Asked caption'), 'Asked caption');
  });

  it('ends the path where the step goes on, and searches for another page once the named one was open', () => {
    const action = 'Navigate to: Sales > Orders > Orders prepared by me, open the order, then select Actions > Approve. Check it in Order history.';
    assert.equal(stepSearchWords(action, 'Work items'), 'Orders prepared by me');
    assert.equal(stepSearchWords(action, 'Orders'), 'Orders prepared by me');
    assert.equal(stepSearchWords(action, 'Order history'), 'Order history');
    assert.equal(stepSearchWords(action, 'Common > Work items', true), 'Work items');
    assert.deepEqual(stepModulePath(action, 'Orders prepared by me'), ['Sales', 'Orders']);
    assert.deepEqual(stepModulePath('Navigate to: Sales > Orders > All orders then select New > Line.', 'All orders'), ['Sales', 'Orders']);
  });

  it('keeps a dialog whose title contains the step words, and rejects one that does not', () => {
    assert.equal(dialogTitleHasStepWords('Open record', 'Open record'), true);
    assert.equal(dialogTitleHasStepWords('Open records', 'Open record'), true);
    assert.equal(dialogTitleHasStepWords('Other title', 'Open record'), false);
    assert.equal(dialogTitleHasStepWords('', 'Open record'), false);
    // A page asked for as a list may be titled without that word, but another page is still another page.
    assert.equal(titleNamesPage('Stock', 'Stock list'), true);
    assert.equal(titleNamesPage('Orders', 'Stock list'), false);
    assert.equal(titleNamesPage('Stock', 'List'), false);
  });

  it('quotes the step when it names a form, and says nothing extra otherwise', () => {
    const action = 'Open the page the step wrote';
    assert.equal(stepActionLine(action), `Open the form this step names: ${action}`);
    assert.equal(stepActionLine('Check the total'), '');
    for (const describes of ['Pre-requisites: a paid record and another open transaction exist', 'Filter the posted and open lines', 'Check that no open, unpaid items are left']) {
      assert.equal(stepActionLine(describes), '', describes);
    }
    for (const asks of ['Sign in. Open Some page', 'Select a record and open the details', 'Find the record, then open it', '1. Open Some page', 'Please open Some page', 'Select it. Then open Some page', 'PLEASE OPEN SOME PAGE', 'Search for it and open @Created', 'As @User, open @Created', 'Search for it and open 00042', 'Sign in\nOpen Some page', 'Go to Some page']) {
      assert.match(stepActionLine(asks), /^Open the form/, asks);
    }
    assert.equal(stepSearchWords('Check one open record. Open the page named here, then stop'), 'page named here');
    assert.equal(stepSearchWords('Go to First page. Open Second page'), 'First page');
    assert.equal(isLineStep('Add a line for the item'), true);
    assert.equal(stepActionLine('Add a line for the item'), '');
    assert.equal(stepActionLine('Add a line for the item', { recordOpen: true }), 'Add the line on the open record. Do not create a new header.');
    assert.equal(stepActionLine('Use @CreatedNumber', { hasRecorded: true }), 'Use the value this case created. Do not look one up.');
  });

  it('puts one line from the step in the user prompt and does not restate a catalog', () => {
    assert.doesNotMatch(baseSystemPrompt(cfg), /take over approvals/);
    assert.match(baseSystemPrompt({ ...cfg, AGENT_REASSIGN_APPROVALS: true }), /take over approvals[\s\S]*only for a document this case submitted/);
    assert.match(testCaseUserPrompt(tc('Approve it'), [], [], [], undefined, true, undefined, true), /take over approvals/);
    const prompt = testCaseUserPrompt(tc('Go to the page named in this step'), [], [], [], undefined, true);
    assert.doesNotMatch(prompt, /take over approvals/);
    assert.match(prompt, /Open the form this step names: Go to the page named in this step/);
    assert.doesNotMatch(prompt, /Supplier requests|SystemDefinedNewButton|earlier cases of this run|Work items assigned to me/);
    assert.match(prompt, /on the document already open/);
  });
});

describe('stepNamesDialog', () => {
  it('keeps a dialog the step opens or works in, named in its action or expected result', () => {
    const step2 = 'On the All purchase orders page, on the Action Pane select the Purchase order tab, then select New. The Create purchase order dialog opens.';
    const step3 = 'In the Create purchase order dialog, enter 1001 in the Vendor account field, select USD in the Currency field, then select OK.';
    assert.equal(stepNamesDialog('Create purchase order', step2), true);
    assert.equal(stepNamesDialog('Create purchase order', step3), true);
    assert.equal(stepNamesDialog('Delete record', step3), false);
    assert.equal(stepNamesDialog('', step3), false);
  });
});

describe('pathPages', () => {
  it('takes the page a step navigates to, and no path inside the open form', () => {
    assert.deepEqual(pathPages('Navigate to: Sales > Orders > All orders. Then select Line details > Delivery.'), ['All orders']);
    assert.deepEqual(pathPages('Go to Sales > Setup > Terms and select New.'), ['Terms']);
    assert.deepEqual(pathPages('Select Actions > Approve, then open Line details > Delivery.'), []);
  });
});
