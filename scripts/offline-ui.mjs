// No listening socket. Chromium receives the shared app bundle and synthetic API responses in memory.
import { chromium } from 'playwright';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';

const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_EXECUTABLE_PATH || (existsSync('/usr/bin/chromium') ? '/usr/bin/chromium' : undefined) });
try {
  for (const width of [1280, 390]) {
    const page = await browser.newPage({ viewport: { width, height: 880 }, serviceWorkers: 'block' });
    page.setDefaultTimeout(4000);
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.addInitScript(() => { window.EventSource = class { addEventListener() {} close() {} }; });
    const draft = { id: '42', title: 'Review purchase order', rev: 4, steps: [{ index: 1, action: 'Open orders', expected: 'Orders visible' }] };
    const state = { profiles: [{ name: 'Training', company: '', effectiveCompany: 'USMF', id: 'p' }], active: 'Training', activeId: 'p', aiConfigured: true, catalog: [] };
    let submitted;
    await page.route('**/*', async route => {
      const req = route.request();
      const url = new URL(req.url());
      if (url.origin !== 'https://offline.invalid') return route.abort();
      const path = url.pathname;
      if (path.startsWith('/api/')) {
        const remote = url.searchParams.has('plan');
        const fixtures = {
          '/api/read-ticket': { ticket: 'fixture-ticket' },
          '/api/state': state, '/api/ai': { entries: [] }, '/api/testcases': draft,
          '/api/cases': [remote ? { ...draft, points: [{ id: 7, name: 'Edge' }, { id: 8, name: 'Chrome' }] } :
            { ...draft, module: 'Procurement', legalEntity: 'GBSI', file: 'order.json', steps: 1 }],
          '/api/devops/plans': { plans: [] }, '/api/devops/plans/1/suites': { suites: [] },
          '/api/devops/sync': { token: 'preview', destination: 'Demo', plan: '1', suite: '2', azure: draft, proposed: draft },
        };
        if (path === '/api/run' && req.method() === 'POST') submitted = req.postDataJSON();
        return route.fulfill({ json: fixtures[path] ?? {} });
      }
      const file = path === '/' ? 'index.html' : path.slice(1);
      if (!/^[\w.-]+\.(html|js|css|svg)$/.test(file)) return route.abort();
      return route.fulfill({ body: await readFile('web/' + file), contentType: file.endsWith('js') ? 'text/javascript' : file.endsWith('css') ? 'text/css' : file.endsWith('svg') ? 'image/svg+xml' : 'text/html' });
    });
    await page.goto('https://offline.invalid/#token=fixture');
    await page.waitForFunction(() => document.getElementById('environment').textContent === 'Training');
    await page.evaluate(() => window.showTab('cases'));
    const localReview = await page.locator('#runReview').innerText();
    assert.ok(localReview.includes('Training · USMF') && localReview.includes('Company GBSI (override)'));
    await page.click('.case-name .title');
    assert.equal(await page.inputValue('[data-action]'), 'Open orders');
    await page.click('#drawer .drawer-head button');
    await page.click('[data-source=devops]');
    await page.fill('#plan', '1');
    await page.fill('#suite', '2');
    await page.click('#loadDevops');
    await page.waitForSelector('#runReview select');
    assert.ok((await page.locator('#runReview').innerText()).includes('Company USMF'));
    assert.ok(await page.isDisabled('#runSelected'));
    await page.selectOption('#runReview select', '8');
    assert.ok(await page.isEnabled('#runSelected'));
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await page.click('.case-name .title');
    await page.fill('#caseTitle', 'Updated order');
    await page.click('#saveCase');
    await page.click('.sync-preview button[value=cancel]');
    await page.click('#drawer .drawer-head button');
    await page.click('#questionOk');
    await page.check('#dryRun');
    await page.click('#runSelected');
    await Promise.all([
      page.waitForResponse(r => r.url().endsWith('/api/run') && r.request().method() === 'POST'),
      page.click('#questionOk'),
    ]);
    assert.deepEqual(submitted.casePoints, ['42:8']);
    assert.equal(submitted.dryRun, true);
    assert.deepEqual(errors, []);
    await page.close();
    console.log('Offline UI passed at ' + width + 'px');
  }
} finally { await browser.close(); }
