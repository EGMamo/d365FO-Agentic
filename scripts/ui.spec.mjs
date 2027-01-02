// Browser checks against the real local server. All files live in a temporary workspace and
// the only child command is a local fixture, so these tests never contact F&O, AI or Azure.
import { execFileSync } from 'node:child_process';
import { expect, test as base } from '@playwright/test';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startUiServer } from '../dist/ui/server.js';
import { RunHistory } from '../dist/ui/history.js';
import { TestCaseFiles } from '../dist/testing/store.js';

const test = base.extend({
  workspace: async ({}, use) => {
    const root = await mkdtemp(join(tmpdir(), 'd365-browser-'));
    try {
      await use(root);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
  app: async ({ page, workspace: root }, use) => {
    const cliPath = join(root, 'fixture.mjs');
    await writeFile(cliPath, `
      console.log('fixture ' + process.argv.slice(2).join(' '));
      if (process.argv[2] === 'run') {
        console.log('Running 1 test case(s), 1 iteration(s).');
        console.log('▶ Running [B] Buy');
        console.log('  → passed (1 attempt) in 1.0s');
      }
    `);
    const files = new TestCaseFiles(root);
    for (const [id, title] of [['A', 'Add'], ['B', 'Buy']]) {
      await files.save('examples/testcases', { id, title, steps: [{ action: 'Check the page' }] });
    }
    const ui = await startUiServer({ root, home: join(root, 'home'), port: 0, cliPath, childEnv: () => ({}) });
    const errors = [];
    page.on('pageerror', (error) => errors.push(error.message));
    try {
      await page.goto(ui.openUrl);
      await expect(page.locator('#wizard')).toBeVisible();
      await use(page);
      expect(errors).toEqual([]);
    } finally {
      await page.close();
      await ui.close();
    }
  },
});
test.use({ launchOptions: { executablePath: process.env.CHROMIUM_EXECUTABLE_PATH } });

test('the offline harness can start without a live server or tokenless API calls', () => {
  execFileSync(process.execPath, ['scripts/offline-ui.mjs'], { timeout: 25_000 });
});

test('signs in and reconnects without session storage, including Chat', async ({ app }) => {
  const token = await app.evaluate(() => sessionStorage.getItem('d365fo.ui'));
  const other = await app.context().newPage();
  const errors = [];
  other.on('pageerror', e => errors.push(e.message));
  await other.addInitScript(() => Object.defineProperty(window, 'sessionStorage', {
    get() { throw new DOMException('Storage blocked', 'SecurityError'); },
  }));
  try {
    await other.goto(app.url() + '#token=' + token);
    await expect(other.locator('#wizard')).toBeVisible();
    expect(new URL(other.url()).hash).toBe('');
    await other.click('#wizardCancel');
    await other.click('[data-tab=chat]');
    await other.getByRole('button', { name: 'New chat', exact: true }).click();
    await expect(other.locator('.chat-composer-input')).toBeVisible();
    await other.goto(app.url() + '#token=expired');
    await expect(other.locator('#signInRequired')).toBeVisible();
    await other.goto(app.url() + '#token=' + token);
    await expect(other.locator('#signInRequired')).not.toBeVisible();
    expect(errors).toEqual([]);
  } finally { await other.close(); }
});

test('a tokenless background retry preserves the current Chat draft across sign-in', async ({ app }) => {
  const token = await app.evaluate(() => sessionStorage.getItem('d365fo.ui'));
  await app.click('#wizardCancel');
  await app.click('[data-tab=chat]');
  await app.getByRole('button', { name: 'New chat', exact: true }).click();
  const draft = app.locator('.chat-composer-input');
  await draft.fill('Keep this unsent message');
  await app.evaluate(async () => {
    sessionStorage.setItem('d365fo.ui', 'expired');
    const { readLink } = await import('/ui.js');
    await readLink('/api/run/events').catch(() => undefined);
  });
  await expect(app.locator('#signInRequired')).toBeVisible();
  await app.goto(app.url() + '#token=' + token);
  await expect(app.locator('#signInRequired')).not.toBeVisible();
  await expect(draft).toHaveValue('Keep this unsent message');
});

test('a tokenless or expired tab shows sign-in guidance and can accept a new private link', async ({ app }) => {
  const token = await app.evaluate(() => sessionStorage.getItem('d365fo.ui'));
  const other = await app.context().newPage();
  const requests = [];
  other.on('request', (request) => {
    if (new URL(request.url()).pathname.startsWith('/api/')) requests.push(request.url());
  });
  try {
    await other.goto(app.url());
    await expect(other.getByRole('alert')).toContainText('Open the current sign-in link');
    expect(requests).toEqual([]);
    await other.goto(app.url() + '#token=expired');
    await expect.poll(() => requests.length).toBeGreaterThan(0);
    await expect(other.getByRole('alert')).toContainText('Open the current sign-in link');
    await other.goto(app.url() + '#token=' + token);
    await expect(other.locator('#wizard')).toBeVisible();
    expect(new URL(other.url()).hash).toBe('');
  } finally {
    await other.close();
  }
});

async function setup(app, key = '') {
  await app.fill('#w_url', 'https://demo.sandbox.operations.dynamics.com');
  await app.click('#wizardNext');
  await app.check('[name=wizardMethod][value=password]');
  await app.fill('#w_username', 'test@example.com');
  await app.fill('#w_password', 'fixture-password');
  await app.click('#wizardNext');
  await app.fill('#w_company', 'USMF');
  await app.click('#wizardNext');
  const needsConnection = await app.locator('#w_apiKey').isVisible();
  if (needsConnection) {
    if (key) await app.fill('#w_apiKey', key);
    await app.click('#wizardNext');
  }
  await expect(app.locator('#wizardNext')).toHaveText(needsConnection && !key ? 'Set up AI' : 'Go to Tests');
  await app.click('#wizardNext');
}

test('keeps validation inside the wizard and lets users connect a model later', async ({ app }) => {
  await app.click('#wizardNext');
  await expect(app.locator('#wizard [role=alert]')).toContainText('HTTPS');
  await expect(app.locator('#w_url')).toBeFocused();
  await setup(app);
  await expect(app.locator('#f_LLM_API_FORMAT')).toBeFocused();
  await app.fill('#f_ANTHROPIC_API_KEY', 'fixture-key');
  await app.click('#saveAi');
  await expect(app.locator('#aiBadge')).toContainText('Configured');
  await expect(app.locator('#saveAi')).toBeDisabled();
  await expect(app.locator('#f_ANTHROPIC_API_KEY')).not.toHaveValue('fixture-key');
  await app.click('[data-edit="demo"]');
  await app.fill('#f_D365_COMPANY', 'GBSI');
  await app.click('[data-edit="demo"]');
  await expect(app.locator('#f_D365_COMPANY')).toHaveValue('GBSI');
  await app.click('#saveProfile');
  await expect(app.locator('#profileStatus')).toHaveText('Saved');
  await expect(app.locator('#saveProfile')).toBeDisabled();
});

test('preserves edits made while browser sign-in finishes', async ({ app }) => {
  await setup(app, 'fixture-key');
  await app.click('[data-tab=settings]');
  await app.click('[data-edit="demo"]');
  await app.check('[name=signInMethod][value=session]');
  let finish;
  const complete = new Promise((resolve) => { finish = resolve; });
  const path = '**/api/profiles/demo/session-login';
  await app.route(path, async (route) => {
    await complete;
    await route.fulfill({ json: { saved: 'session.json' } });
  });
  const signingIn = app.waitForRequest(path);
  await app.click('#sessionLogin');
  await signingIn;
  await app.fill('#f_D365_COMPANY', 'GBSI');
  finish();
  await expect(app.locator('#f_D365_STORAGE_STATE')).toHaveValue('session.json');
  await expect(app.locator('#saveProfile')).toBeEnabled();
  await app.fill('#f_D365_COMPANY', 'USMF');
  await expect(app.locator('#saveProfile')).toBeDisabled();
});

test('keeps unsent Chat drafts with the right conversation across page switches', async ({ app }) => {
  await app.click('#wizardCancel');
  await app.click('[data-tab=chat]');
  const create = app.getByRole('button', { name: 'New chat', exact: true });
  const composer = app.locator('.chat-composer-input');
  await create.click();
  await app.getByRole('button', { name: 'Rename', exact: true }).click();
  await app.fill('.chat-rename-input', 'First chat');
  await app.press('.chat-rename-input', 'Enter');
  await expect(app.locator('.chat-heading-wrap h2')).toHaveText('First chat');
  await composer.fill('Draft for the first conversation');
  await expect(app.locator('.chat-send')).toBeEnabled();
  await create.click();
  await expect(composer).toHaveValue('');
  await app.click('[data-tab=cases]');
  await app.click('[data-tab=chat]');
  await app.getByRole('button', { name: 'Open First chat' }).click();
  await expect(composer).toHaveValue('Draft for the first conversation');
});

test('counts only selected data rows and clears stale suites when changing plans', async ({ app }) => {
  await setup(app, 'fixture-key');
  await app.route('**/api/devops/plans', (route) => route.fulfill({ json: {
    plans: [{ id: '100', name: 'Finance', rootSuiteId: '101' }, { id: '200', name: 'Sales', rootSuiteId: '201' }],
  } }));
  await app.route('**/api/devops/plans/*/suites', (route) => route.fulfill({ json: { suites: [] } }));
  await app.route('**/api/cases?plan=*', (route) => route.fulfill({ json: [
    { id: '1', title: 'Order', steps: [], parameters: { rows: 3 } },
    { id: '2', title: 'Approve', steps: [] },
  ] }));
  await app.click('[data-source=devops]');
  await app.fill('#plan', '100');
  await app.press('#plan', 'Tab');
  await expect(app.locator('#suite')).toHaveValue('101');
  await app.click('#loadDevops');
  await app.check('#allIterations');
  await app.click('#runSelected');
  await expect(app.locator('#questionText')).toContainText('2 cases, 4 iterations');
  await app.click('#questionCancel');
  await app.uncheck('[aria-label="Select 1"]');
  await expect(app.locator('#iterationOption')).toBeHidden();
  await app.click('#runSelected');
  await expect(app.locator('#questionText')).toContainText('Run 1 case in demo');
  await app.click('#questionCancel');
  await app.fill('#plan', '200');
  await expect(app.locator('#suite')).toHaveValue('');
  await expect(app.locator('#runActions')).toBeHidden();
  await app.press('#plan', 'Tab');
  await expect(app.locator('#suite')).toHaveValue('201');
});

test('reconnects with a fresh event ticket and catches up on missed progress and logs', async ({ app }) => {
  await setup(app, 'fixture-key');
  await app.addInitScript(() => {
    window.streams = [];
    window.EventSource = class extends EventSource {
      constructor(...args) {
        super(...args);
        window.streams.push(this);
      }
    };
  });
  await app.reload();
  await app.waitForFunction(() => window.streams[0]?.readyState === 1);
  await app.evaluate(() => window.streams[0].dispatchEvent(new Event('error')));
  const response = await app.request.post(new URL('/api/run', app.url()).href, {
    headers: { 'x-requested-with': 'd365fo-ui', Authorization: 'Bearer ' + await app.evaluate(() => sessionStorage.getItem('d365fo.ui')) },
    data: { source: 'local', local: 'examples/testcases', cases: ['B'] },
  });
  expect(response.ok()).toBe(true);
  await app.waitForFunction(() => window.streams[1]?.readyState === 1);
  const tickets = await app.evaluate(() => window.streams.map(stream => new URL(stream.url).searchParams.get('ticket')));
  expect(tickets[0]).toBeTruthy();
  expect(tickets[1]).toBeTruthy();
  expect(tickets[1]).not.toBe(tickets[0]);
  await expect(app.locator('#runTitle')).toContainText('1 of 1');
  await app.click('#toggleLog');
  await expect(app.locator('#runLog')).toContainText('--case B');
});

test('binds selections to the loaded folder and runs only the confirmed cases', async ({ app }) => {
  await setup(app, 'fixture-key');
  await app.uncheck('[aria-label="Select A"]');
  await expect(app.locator('.head input')).toHaveJSProperty('indeterminate', true);
  await app.click('#clearSelection');
  await app.click('#loadCases');
  await expect(app.locator('.case-row')).toHaveCount(3);
  await expect(app.locator('#runSelected')).toBeDisabled();
  await app.check('.head input');
  await app.fill('#caseSearch', 'Buy');
  await expect(app.locator('#selectedCount')).toContainText('1 hidden');
  await app.click('#onlyShown');
  await app.click('#runSelected');
  await expect(app.locator('#questionText')).toContainText('1 case in demo');
  await app.click('#questionOk');
  await expect(app.locator('#runChip')).toHaveText('Finished');
  await expect(app.locator('#runTitle')).toContainText('1 of 1');
  await app.click('#toggleLog');
  await expect(app.locator('#runLog')).toContainText('--case B --fail-on');
  await app.fill('#caseDir', 'another-folder');
  await expect(app.locator('#runSelected')).toBeHidden();
  await expect(app.locator('.case-row')).toHaveCount(0);
});

test('reorders steps, saves with the keyboard and selects just the newly created case', async ({ app }) => {
  await app.click('#wizardCancel');
  await app.click('[data-tab=cases]');
  await app.click('#clearSelection');
  await app.click('#newCase');
  await app.fill('#caseId', 'C');
  await app.fill('#caseTitle', 'Check an order');
  await app.fill('[data-action]', 'Check');
  await app.getByRole('button', { name: 'Add step' }).click();
  await app.locator('[data-action]').last().fill('Open');
  await expect(app.locator('[data-up]').first()).toBeDisabled();
  await expect(app.locator('[data-down]').last()).toBeDisabled();
  await app.locator('[data-up]').last().click();
  await expect(app.locator('[data-action]').first()).toHaveValue('Open');
  await app.keyboard.press('Control+s');
  await expect(app.locator('#caseStatus')).toContainText('saved');
  await app.keyboard.press('Escape');
  await expect(app.locator('#selectedCount')).toHaveText('1 case selected');
  await expect(app.locator('[aria-label="Select C"]')).toBeChecked();
  await app.getByRole('button', { name: 'Check an order' }).click();
  await expect(app.locator('[data-action]').first()).toHaveValue('Open');
  await expect(app.locator('[data-action]').last()).toHaveValue('Check');
});

test('does not let a failed duplicate redirect a later save to another file', async ({ app }) => {
  await app.click('#wizardCancel');
  await app.click('[data-tab=cases]');
  await app.getByRole('button', { name: 'Add', exact: true }).click();
  await app.fill('#caseTitle', 'Edited');
  await app.getByRole('button', { name: 'Duplicate' }).click();
  await app.fill('#questionInput', 'B');
  await app.press('#questionInput', 'Enter');
  await expect(app.locator('#caseStatus')).toContainText('already uses');
  await expect(app.locator('#caseId')).toHaveValue('A');
  await app.click('#saveCase');
  await expect(app.locator('#caseStatus')).toContainText('saved');
  await app.keyboard.press('Escape');
  await expect(app.locator('#drawer')).toBeHidden();
  await expect(app.locator('.case-row .title')).toHaveText(['Edited', 'Buy']);
});

test('keeps late responses from restoring the old source', async ({ app }) => {
  await app.click('#wizardCancel');
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  await app.route('**/api/cases?*', async (route) => {
    await gate;
    await route.fulfill({ json: [{ id: 'old', title: 'Stale', steps: 1 }] });
  });
  await app.click('[data-tab=cases]');
  await expect(app.locator('#caseList')).toContainText('Loading cases');
  await app.click('[data-source=devops]');
  const loaded = app.waitForResponse('**/api/cases?*');
  release();
  await loaded;
  await expect(app.locator('#caseList')).toContainText('Choose an environment');
  await expect(app.locator('#runActions')).toBeHidden();
});

test('shows a single empty state and readable IDs on a narrow screen', async ({ app }) => {
  await app.setViewportSize({ width: 375, height: 740 });
  await app.click('#wizardCancel');
  await app.click('[data-tab=results]');
  await expect(app.locator('#tab-results .empty')).toHaveCount(1);
  await app.getByRole('button', { name: 'Choose tests' }).click();
  await expect(app.locator('.case-row:not(.head) .id').first()).toBeVisible();
  expect(await app.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});

test('rejects an environment change while confirming writes for an ownerless CLI run', async ({ app, workspace }) => {
  await setup(app, 'fixture-key');
  const headers = { Authorization: 'Bearer ' + await app.evaluate(() => sessionStorage.getItem('d365fo.ui')) };
  const post = async (path, data) => {
    const reply = await app.request.post(new URL(path, app.url()).href, { headers: { ...headers, 'x-requested-with': 'd365fo-ui' }, data });
    expect(reply.ok()).toBe(true);
  };
  const { activeId } = await (await app.request.get(new URL('/api/state', app.url()).href, { headers })).json();
  await post('/api/profiles', { name: 'Beta', entries: [] });
  const dir = join(workspace, 'reports');
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'results.json'), JSON.stringify([
    { testCaseId: '11', testPointId: 102, title: 'Purchase order', steps: [], outcome: 'passed', suggestedParameters: [{ name: 'Company', value: 'USMF' }] },
  ]));
  const meta = await new RunHistory(async () => dir).record({
    profileId: null, profile: null, destination: 'https://dev.azure.com/org/p', origin: 'cli', mode: 'live', args: ['run', '--case', '11'],
    source: { source: 'devops', plan: '100', suite: '101' },
    startedAt: new Date(Date.now() - 10000).toISOString(), status: 'passed',
  }, 1);
  await app.click('[data-tab=results]');
  for (const [action, name] of [['upload', 'Upload to Azure DevOps'], ['parameters', 'Save to test case parameters…']]) {
    await app.getByRole('button', { name }).click();
    await expect(app.locator('#questionText')).toContainText('demo');
    if (action === 'upload') await expect(app.locator('#questionInput')).toHaveValue('100');
    await post('/api/active', { name: 'Beta' });
    const submitted = app.waitForResponse(`**/api/history/${meta.id}/${action}`);
    await app.click('#questionOk');
    const reply = await submitted;
    expect(reply.request().postDataJSON().profileId).toBe(activeId);
    expect(reply.status()).toBe(409);
    await post('/api/active', { name: 'demo' });
  }
});

test('keeps the reports readable after deleting and reusing an environment name', async ({ app, workspace }) => {
  await setup(app, 'fixture-key');
  const headers = { Authorization: 'Bearer ' + await app.evaluate(() => sessionStorage.getItem('d365fo.ui')) };
  const state = await app.request.get(new URL('/api/state', app.url()).href, { headers });
  const { activeId } = await state.json();
  const dir = join(workspace, 'reports', activeId);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'results.json'), JSON.stringify([
    { testCaseId: '11', testPointId: 102, title: 'Purchase order', steps: [], outcome: 'passed', suggestedParameters: [{ name: 'Company', value: 'USMF' }] },
  ]));
  await writeFile(join(dir, 'report.html'), '<p>Purchase order report</p>');
  await writeFile(join(dir, 'results.junit.xml'), '<testsuite name="Purchase order"/>');
  await new RunHistory(async () => dir).record({
    profileId: activeId, profile: 'demo', destination: 'https://dev.azure.com/org/p', mode: 'live', args: ['run', '--plan', '100', '--suite', '101'],
    startedAt: new Date(Date.now() - 10000).toISOString(), status: 'passed',
  }, 1);
  await app.click('[data-tab=results]');
  const upload = app.getByRole('button', { name: 'Upload to Azure DevOps' });
  const save = app.getByRole('button', { name: /Save to test case parameters/ });
  await expect(upload).toBeVisible();
  await expect(save).toBeVisible();
  // Hold the ticket response. The isolated popup must already exist, even if
  // the request takes longer than the browser's transient user activation.
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const pause = async route => {
    if (route.request().postDataJSON().path.startsWith('/report')) await gate;
    await route.continue();
  };
  await app.route('**/api/read-ticket', pause);
  const opened = app.context().waitForEvent('page', { timeout: 10000 });
  await app.getByRole('button', { name: 'HTML report', exact: true }).click();
  const report = await opened.finally(() => release());
  await expect(report.locator('body')).toContainText('Purchase order report');
  await app.unroute('**/api/read-ticket', pause);
  expect(await report.evaluate(() => window.opener === null)).toBe(true);
  // The report CSP creates an opaque origin. Navigate to a public same-origin
  // response in this tab to check whether it inherited the app's storage.
  await report.goto(new URL('/api/health', app.url()).href);
  expect(await report.evaluate(() => sessionStorage.getItem('d365fo.ui'))).toBeNull();
  await report.close();
  await app.evaluate(() => {
    window.addEventListener('beforeunload', () => { document.body.dataset.unloading = 'yes'; });
  });
  for (const [button, file] of [['JSON', 'results.json'], ['JUnit', 'results.junit.xml']]) {
    const pending = app.waitForEvent('download');
    await app.getByRole('button', { name: button, exact: true }).click();
    const download = await pending;
    expect(download.suggestedFilename().endsWith(file)).toBe(true);
    expect(await readFile(await download.path(), 'utf8')).toBe(await readFile(join(dir, file), 'utf8'));
    expect(await app.locator('body').getAttribute('data-unloading')).toBeNull();
  }
  await app.click('[data-tab=settings]');
  await app.click('[aria-label="More actions for demo"]');
  await app.getByRole('button', { name: 'Delete', exact: true }).click();
  await app.click('#questionOk');
  await expect(app.locator('[data-edit="demo"]')).toHaveCount(0);
  await app.click('#addEnvironment');
  await setup(app);
  await app.click('[data-tab=results]');
  await expect(app.locator('#resultDetail')).toContainText('original environment was deleted');
  await expect(app.locator('.result-case')).toContainText('Purchase order');
  await expect(upload).toHaveCount(0);
  await expect(save).toHaveCount(0);
});

test('requires a new run before publishing results without an Azure destination', async ({ app }) => {
  await setup(app, 'fixture-key');
  await app.route('**/api/history', (route) => route.fulfill({ json: [
    { id: 'legacy', profile: 'demo', startedAt: '2026-04-01T01:00:00Z', mode: 'live' },
  ] }));
  await app.route('**/api/history/legacy', (route) => route.fulfill({ json: {
    rows: [{ testCaseId: '11', title: 'Purchase order', outcome: 'passed', steps: [] }],
    suggestions: [{ testCaseId: '11', name: 'Company', value: 'USMF' }],
  } }));
  await app.click('[data-tab=results]');
  await expect(app.locator('#resultDetail')).toContainText('no recorded Azure destination');
  await expect(app.getByRole('button', { name: 'Upload to Azure DevOps' })).toHaveCount(0);
  await expect(app.getByRole('button', { name: /Save to test case parameters/ })).toHaveCount(0);
});

test('shows the selected run even when the previous request arrives late', async ({ app }) => {
  await setup(app, 'fixture-key');
  const history = ['old', 'new'].map((id) => ({ id, profile: 'demo', destination: 'https://dev.azure.com/org/p', startedAt: '2026-04-01T01:00:00Z', mode: 'live' }));
  await app.route('**/api/history', (route) => route.fulfill({ json: history }));
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  await app.route('**/api/history/old', async (route) => {
    await gate;
    await route.fulfill({ json: { rows: [{ testCaseId: 'old', title: 'Stale', outcome: 'passed' }] } });
  });
  await app.route('**/api/history/new', (route) => route.fulfill({ json: {
    rows: [1, 2].map((row) => ({ testCaseId: '11', title: 'Purchase order', iteration: { row, count: 2 }, outcome: row === 1 ? 'passed' : 'blocked' })),
    rerun: { cases: ['11'], caseRows: ['11:2'] },
  } }));
  const pending = app.waitForRequest('**/api/history/old');
  await app.click('[data-tab=results]');
  await pending;
  await app.locator('.run-item').last().click();
  await expect(app.locator('.result-case')).toHaveCount(2);
  const loaded = app.waitForResponse('**/api/history/old');
  release();
  await loaded;
  await app.click('[data-outcome=blocked]');
  await expect(app.locator('.result-case')).toHaveCount(1);
  await expect(app.locator('.result-case')).toContainText('Row 2 of 2');
  await app.getByRole('button', { name: 'Rerun 1 case' }).click();
  await expect(app.locator('#questionText')).toContainText('11 (row 2)');
  await app.click('#questionCancel');
  await app.getByRole('button', { name: 'Upload to Azure DevOps' }).click();
  await expect(app.locator('#questionInput')).toHaveValue('');
  await app.click('#questionCancel');
});

test('shows the estimated model cost of each case and of the run', async ({ app }) => {
  await setup(app, 'fixture-key');
  const metrics = { modelMs: 60000, browserMs: 30000, lookupMs: 0, snapshots: 4, replays: 0, replayed: 0, costUsd: 0.4249, unpricedCases: 1, priceSource: 'list' };
  await app.route('**/api/history', (route) => route.fulfill({ json: [{ id: 'run1', profile: 'demo', startedAt: '2026-04-01T01:00:00Z', mode: 'live', metrics }] }));
  const usage = { turns: 12, inputTokens: 2000, outputTokens: 3000, cacheReadTokens: 90000, cacheWriteTokens: 8000, modelMs: 60000 };
  await app.route('**/api/history/run1', (route) => route.fulfill({ json: { rows: [
    { testCaseId: '11', title: 'Purchase order', outcome: 'passed', usage: { ...usage, costUsd: 0.4249, priceSource: 'list' } },
    { testCaseId: '12', title: 'Sales order', outcome: 'passed', usage },
  ] } }));
  await app.click('[data-tab=results]');
  await expect(app.locator('.run-metrics')).toContainText('Cost ≈ $0.42 + 1 case without a price');
  await expect(app.locator('.run-metrics [title*="Anthropic list prices"]')).toHaveCount(1);
  const [priced, unpriced] = await app.locator('.result-case').all();
  await priced.locator('summary').click();
  await expect(priced.locator('.stats')).toContainText('12 model turns · 100k tokens in, 3k out · 90% cached · ≈ $0.42');
  await unpriced.locator('summary').click();
  await expect(unpriced.locator('.stats')).not.toContainText('$');
});
