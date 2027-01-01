#!/usr/bin/env node
// End-to-end check of an installed desktop app: starts it with Chromium's remote debugging port, attaches with the
// Playwright bundled inside the app, and drives the app-owned Chat, Tests, Results and Settings the way a user would. Profiles and the
// workspace go to fresh folders under E2E_OUT, so the computer's own profiles are never touched.
//
//   E2E_APP          path of the installed "D365FO Agent.exe" (required)
//   E2E_OUT          folder for screenshots, logs and summary.md (required)
//   E2E_APP_ARGS     extra command-line switches for the app (optional)
//   E2E_MODEL          'true' to send a real Chat request after saving an E2E Anthropic key (optional)
//   E2E_ANTHROPIC_API_KEY, E2E_D365_BASE_URL, E2E_D365_USERNAME, E2E_D365_PASSWORD (optional, all four): also run the
//                    sample login test case in dry-run mode against that F&O environment. E2E_D365_COMPANY is optional.
import { spawn, spawnSync } from 'node:child_process';
import { appendFileSync, createWriteStream, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import { dirname, join } from 'node:path';

const exe = process.env.E2E_APP;
const out = process.env.E2E_OUT;
if (!exe || !out) {
  console.error('Set E2E_APP (the installed app) and E2E_OUT (an output folder).');
  process.exit(1);
}
const aiKey = Boolean(process.env.E2E_ANTHROPIC_API_KEY);
const testChatModel = process.env.E2E_MODEL === 'true' && aiKey;
const creds = ['E2E_ANTHROPIC_API_KEY', 'E2E_D365_BASE_URL', 'E2E_D365_USERNAME', 'E2E_D365_PASSWORD'].every((k) => process.env[k]);

const home = join(out, 'agent-home');
const workspace = join(out, 'workspace');
const shots = join(out, 'screenshots');
for (const d of [home, workspace]) rmSync(d, { recursive: true, force: true });
for (const d of [home, workspace, shots]) mkdirSync(d, { recursive: true });

const results = [];
let failed = false;
async function check(name, fn, { required = true } = {}) {
  const started = Date.now();
  try {
    const detail = (await fn()) ?? '';
    results.push({ name, ok: true, detail, secs: (Date.now() - started) / 1000 });
    console.log(`PASS ${name}${detail ? `: ${detail}` : ''}`);
    return true;
  } catch (e) {
    if (required) failed = true;
    results.push({ name, ok: false, required, detail: e?.message ?? String(e), secs: (Date.now() - started) / 1000 });
    console.log(`${required ? 'FAIL' : 'WARN'} ${name}: ${e?.message ?? e}`);
    return false;
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(what, ms, fn, every = 1000) {
  const end = Date.now() + ms;
  let last;
  while (Date.now() < end) {
    try {
      const v = await fn();
      if (v) return v;
    } catch (e) {
      last = e;
    }
    await sleep(every);
  }
  throw new Error(`Timed out after ${Math.round(ms / 1000)} s waiting for ${what}${last ? ` (last error: ${last.message})` : ''}`);
}

function freePort() {
  return new Promise((resolve, reject) => {
    const s = createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
}

// The Playwright the app ships for its own test runs (asar is off, so it is a plain folder next to the exe).
const resources = process.platform === 'darwin' ? join(dirname(dirname(exe)), 'Resources') : join(dirname(exe), 'resources');
const appRequire = createRequire(join(resources, 'app', 'package.json'));
const { chromium } = appRequire('playwright-core');

const cdpPort = await freePort();
const log = createWriteStream(join(out, 'app.log'));
// --disable-gpu: build VMs often have no usable GPU. E2E_APP_ARGS adds switches, e.g. --no-sandbox when run as root on Linux.
const extraArgs = (process.env.E2E_APP_ARGS ?? '').split(' ').filter(Boolean);
// An inherited ELECTRON_RUN_AS_NODE (set by Electron-based IDEs and terminals) would make the app run as plain Node and reject its switches.
const appEnv = { ...process.env };
delete appEnv.ELECTRON_RUN_AS_NODE;
const child = spawn(exe, [`--remote-debugging-port=${cdpPort}`, '--disable-gpu', ...extraArgs], {
  env: { ...appEnv, D365FO_AGENT_HOME: home, D365FO_WORKSPACE: workspace, D365FO_DESKTOP_DATA: join(out, 'desktop-data'), ELECTRON_ENABLE_LOGGING: '1' },
  stdio: ['ignore', 'pipe', 'pipe'],
  windowsHide: false,
});
child.stdout.pipe(log);
child.stderr.pipe(log);
let exited;
child.on('exit', (code) => (exited = code));
child.on('error', (e) => (exited = `not started: ${e.message}`));

function stopApp() {
  if (exited !== undefined || !child.pid) return;
  if (process.platform === 'win32') spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
  else child.kill('SIGTERM');
}

let browser;
const allPages = () => browser.contexts().flatMap((c) => c.pages());
const findPage = (what, ms, test) =>
  until(what, ms, async () => {
    if (exited !== undefined) throw new Error(`the app exited with code ${exited}`);
    for (const p of allPages()) if (await test(p).catch(() => false)) return p;
    return undefined;
  });
const shot = (page, name) => page.screenshot({ path: join(shots, `${name}.png`) }).catch((e) => console.log(`(screenshot ${name} failed: ${e.message})`));

/** Calls the settings app's API from inside its own page, so the session header and origin checks apply as for a user. */
const api = (page, path, method = 'GET', body) =>
  page.evaluate(
    async ([path, method, body]) => {
      const r = await fetch(path, { method, mode: 'same-origin', headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'd365fo-ui', Authorization: 'Bearer ' + sessionStorage.getItem('d365fo.ui') }, body: body === undefined ? undefined : JSON.stringify(body) });
      const text = await r.text();
      let json;
      try {
        json = JSON.parse(text);
      } catch {
        json = text;
      }
      return { status: r.status, body: json };
    },
    [path, method, body],
  );
function expectStatus(res, ...ok) {
  if (!ok.includes(res.status)) throw new Error(`HTTP ${res.status}: ${JSON.stringify(res.body).slice(0, 400)}`);
  return res.body;
}

let settings;
let rail;
try {
  await check('App starts and exposes its windows', async () => {
    await until('the remote debugging port', 90_000, async () => {
      if (exited !== undefined) throw new Error(`the app exited with code ${exited}`);
      return (await fetch(`http://127.0.0.1:${cdpPort}/json/version`)).ok;
    });
    browser = await chromium.connectOverCDP(`http://127.0.0.1:${cdpPort}`);
    rail = await findPage('the side strip', 60_000, async (p) => p.url().endsWith('rail.html'));
    await shot(rail, '01-rail');
    return `${allPages().length} views`;
  });

  await check('Settings app loads', async () => {
    settings = await findPage('the settings app', 120_000, async (p) => /^http:\/\/127\.0\.0\.1:\d+\//.test(p.url()) && (await p.evaluate(() => typeof showTab === 'function')));
    const state = expectStatus(await api(settings, '/api/state'), 200);
    if (state.home !== home) throw new Error(`settings app uses ${state.home}, expected ${home}`);
    return settings.url().replace(/\?.*/, '');
  });

  if (settings) {
    await check('Sample test cases are copied to the workspace', async () => {
      const cases = expectStatus(await api(settings, '/api/cases?local=examples/testcases'), 200);
      if (!Array.isArray(cases) || cases.length < 1) throw new Error(`no cases listed: ${JSON.stringify(cases)}`);
      return `${cases.length} cases (${cases.map((c) => c.id).join(', ')})`;
    });

    if (aiKey) {
      await check('Shared AI connection works', async () => {
        expectStatus(await api(settings, '/api/ai', 'PUT', { entries: [{ key: 'ANTHROPIC_API_KEY', value: process.env.E2E_ANTHROPIC_API_KEY }] }), 200);
        const result = expectStatus(await api(settings, '/api/ai/check', 'POST'), 200);
        if (!result.ok) throw new Error(result.detail || 'The model connection failed.');
        return result.detail;
      });
    }

    await check('Profile can be created and selected', async () => {
      const entries = [
        { key: 'D365_BASE_URL', value: process.env.E2E_D365_BASE_URL || 'https://e2e-placeholder.sandbox.operations.dynamics.com' },
        ...(creds
          ? [
              { key: 'D365_USERNAME', value: process.env.E2E_D365_USERNAME },
              { key: 'D365_PASSWORD', value: process.env.E2E_D365_PASSWORD },
              ...(process.env.E2E_D365_COMPANY ? [{ key: 'D365_COMPANY', value: process.env.E2E_D365_COMPANY }] : []),
            ]
          : []),
      ];
      expectStatus(await api(settings, '/api/profiles', 'POST', { name: 'e2e', entries }), 201);
      const active = expectStatus(await api(settings, '/api/active', 'POST', { name: 'e2e' }), 200).active;
      if (active !== 'e2e') throw new Error(`active profile is ${active}`);
      // The calls above bypass the page's own form, so let it re-read the state as it does after a save.
      await settings.evaluate(() => refresh());
      // On a fresh home the first-run wizard opens itself as a modal; dismiss it like a user would,
      // or it intercepts every click on the settings form that follows.
      await settings.evaluate(() => {
        const w = document.querySelector('#wizard');
        if (w?.open) w.close();
      });
    });

    await check('Settings save through the form and survive a reload', async () => {
      const before = process.env.E2E_D365_COMPANY || 'USMF';
      const sentinel = before === 'GBSI' ? 'USMF' : 'GBSI';
      await rail.click('button[data-id="settings"]');
      await settings.click('[data-edit="e2e"]');
      await settings.locator('#f_D365_COMPANY').fill(sentinel);
      if (!(await settings.locator('#saveProfile').isEnabled())) throw new Error('Editing the legal entity did not enable Save.');
      await settings.click('#saveProfile');
      await settings.waitForFunction(() => document.querySelector('#profileStatus').textContent === 'Saved');
      await settings.reload();
      await settings.evaluate(() => showTab('settings'));
      if (await settings.locator('header nav').isVisible()) throw new Error('The desktop shows duplicate navigation after reload.');
      await settings.click('[data-edit="e2e"]');
      await settings.waitForFunction((value) => document.querySelector('#f_D365_COMPANY')?.value === value, sentinel);
      // Restore the configured entity before any sandbox diagnostic runs.
      await settings.locator('#f_D365_COMPANY').fill(before);
      await settings.click('#saveProfile');
      await settings.waitForFunction(() => document.querySelector('#profileStatus').textContent === 'Saved');
    });

    await check('App-owned Chat persists and renders a conversation without Python', async () => {
      const created = expectStatus(await api(settings, '/api/chat/conversations', 'POST', { title: 'E2E original' }), 201);
      const title = 'E2E persisted chat';
      expectStatus(await api(settings, `/api/chat/conversations/${created.id}`, 'PATCH', { title }), 200);
      await rail.click('button[data-id="chat"]');
      await settings.waitForSelector('.chat-page');
      await settings.waitForFunction((value) => Array.from(document.querySelectorAll('.chat-history-title')).some((n) => n.textContent === value), title);
      await settings.reload();
      // A fresh page opens Settings when no AI key is configured, just like a user's first launch; return to Chat.
      await settings.waitForFunction(() => typeof showTab === 'function' && Boolean(window.chatPage));
      await rail.click('button[data-id="chat"]');
      await until('the Chat page after reload', 15_000, async () => (await rail.getAttribute('button[data-id="chat"]', 'aria-current')) === 'page');
      await settings.waitForFunction((value) => Array.from(document.querySelectorAll('.chat-history-title')).some((n) => n.textContent === value), title);
      const saved = expectStatus(await api(settings, `/api/chat/conversations/${created.id}`), 200);
      if (saved.title !== title) throw new Error(`Conversation title did not persist: ${saved.title}`);
      await shot(settings, '20-app-chat');
      expectStatus(await api(settings, `/api/chat/conversations/${created.id}`, 'DELETE'), 200);
      return `${created.id}; reload retained ${title}`;
    });

    if (testChatModel) {
      await check('Chat answers through the shared AI connection', async () => {
        const { id } = expectStatus(await api(settings, '/api/chat/conversations', 'POST', { title: 'E2E model check' }), 201);
        const response = expectStatus(await api(settings, `/api/chat/conversations/${id}/messages`, 'POST', { text: 'Reply with exactly OK.' }), 200);
        if (typeof response !== 'string' || !response.includes('OK')) throw new Error(`No OK answer in the event stream: ${JSON.stringify(response).slice(0, 500)}`);
        const saved = expectStatus(await api(settings, `/api/chat/conversations/${id}`), 200);
        if (!saved.messages.some((m) => m.role === 'assistant' && m.content.includes('OK'))) throw new Error('No assistant message was persisted.');
        return saved.messages.at(-1).content.slice(0, 80);
      });
    }

    await check("The agent's own CLI runs on the app's Electron (profile check)", async () => {
      const res = expectStatus(await api(settings, '/api/profiles/e2e/check', 'POST'), 200);
      writeFileSync(join(out, 'doctor.txt'), res.output ?? '');
      if (!/Settings profile: e2e/.test(res.output ?? '')) throw new Error(`unexpected output: ${(res.output ?? '').slice(0, 400)}`);
      if (creds && res.exitCode !== 0) throw new Error('Setup check failed; see doctor.txt.');
      return `exit code ${res.exitCode}${creds ? '' : ' (expected to list missing settings without credentials)'}`;
    });

    await check('Every page opens from the side strip', async () => {
      const tabs = ['chat', 'cases', 'results', 'settings'];
      for (const [i, tab] of tabs.entries()) {
        await rail.click(`button[data-id="${tab}"]`);
        await until(`the ${tab} page`, 10_000, async () => (await rail.getAttribute(`button[data-id="${tab}"]`, 'aria-current')) === 'page');
        await sleep(500);
        await shot(settings, `${String(i + 2).padStart(2, '0')}-${tab}`);
      }
      const name = await until('the strip to show the e2e profile', 10_000, async () => ((await rail.textContent('#pname'))?.trim() === 'e2e' ? 'e2e' : undefined));
      return `${tabs.join(', ')}; strip shows profile ${name}`;
    });

    await check('Results opens a ticketed HTML report in an isolated Electron window', async () => {
      const { activeId } = expectStatus(await api(settings, '/api/state'), 200);
      if (!activeId) throw new Error('Missing active profile for the report fixture.');
      const id = '20260101-120000-1';
      const dir = join(workspace, 'reports', activeId, 'history', id);
      mkdirSync(dir, { recursive: true });
      try {
        writeFileSync(join(dir, 'meta.json'), JSON.stringify({
          id, profileId: activeId, profile: 'e2e', mode: 'dry-run', args: ['run', '--dry-run'],
          startedAt: new Date().toISOString(), status: 'passed', totals: { total: 1, passed: 1, failed: 0, blocked: 0, skipped: 0 },
        }));
        writeFileSync(join(dir, 'results.json'), JSON.stringify([
          { testCaseId: 'TC-REPORT', title: 'Report fixture', steps: [], outcome: 'passed' },
        ]));
        writeFileSync(join(dir, 'report.html'), '<p>Electron report fixture TC-REPORT</p>');
        await rail.click('button[data-id="results"]');
        await settings.getByRole('button', { name: 'HTML report', exact: true }).click({ timeout: 15000 });
        const popup = await findPage('the selected report', 15000, async p => {
          const url = new URL(p.url());
          return url.origin === new URL(settings.url()).origin && url.pathname === '/report'
            && url.searchParams.get('run') === id && !!url.searchParams.get('ticket');
        });
        try {
          await popup.getByText('Electron report fixture TC-REPORT', { exact: true }).waitFor({ timeout: 10000 });
          if (!await popup.evaluate(() => window.opener === null)) throw new Error('The report window retained an opener.');
        } finally { await popup.close(); }
      } finally {
        rmSync(dir, { recursive: true, force: true });
        await rail.click('button[data-id="settings"]');
      }
      return 'Verified the selected report content and opener isolation';
    });

    if (creds) {
      await check('Diagnostic sample run produces structured results (business outcome not validated)', async () => {
        expectStatus(await api(settings, '/api/run', 'POST', { source: 'local', local: 'examples/testcases', cases: ['TC-SMOKE-LOGIN'], dryRun: true }), 200);
        const run = await until('the test run to finish', 20 * 60_000, async () => {
          const r = expectStatus(await api(settings, '/api/run'), 200);
          return r && r.status !== 'running' ? r : undefined;
        }, 5000);
        writeFileSync(join(out, 'run.log'), (run.lines ?? []).join('\n'));
        await rail.click('button[data-id="results"]');
        await sleep(1000);
        await shot(settings, '10-results-after-run');
        const results = expectStatus(await api(settings, '/api/results'), 200);
        if (!Array.isArray(results) || results.length !== 1 || results[0].testCaseId !== 'TC-SMOKE-LOGIN') throw new Error('The expected case produced no current structured result.');
        if (!['passed', 'failed', 'blocked', 'skipped'].includes(results[0].outcome)) throw new Error('Unknown outcome.');
        return `diagnostic outcome ${results[0].outcome}; no live business pass claimed`;
      });
    }
  }

} finally {
  if (browser) await browser.close().catch(() => {});
  stopApp();
  log.end();
}

const lines = [
  `## Desktop e2e (${process.platform}-${process.arch})`,
  '',
  '| Check | Result | Time | Detail |',
  '| --- | --- | --- | --- |',
  ...results.map((r) => `| ${r.name} | ${r.ok ? 'pass' : r.required === false ? 'warn' : '**fail**'} | ${r.secs.toFixed(0)} s | ${String(r.detail).replace(/\|/g, '\\|').replace(/\r?\n/g, ' ').slice(0, 300)} |`),
  '',
  creds ? 'F&O credentials were set; the sample diagnostic ran with mutations skipped. This does not establish that sign-in or the business workflow works.' : 'No F&O credentials set, so no test case was run against F&O.',
];
writeFileSync(join(out, 'summary.md'), `${lines.join('\n')}\n`);
if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${lines.join('\n')}\n`);
process.exit(failed || !results.length ? 1 : 0);
