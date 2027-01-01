// @ts-check
import { $, api, readLink, busy, confirmAction, duration, el, fail, store, toast } from './ui.js';
import { createSettingsPage } from './settings.js';
import { createTestsPage } from './tests.js';
import { createResultsPage } from './results.js';

/* ---------- App state and navigation ---------- */

const state = { profiles: [], active: null, catalog: [], categoryHints: {} };
const tabs = ['chat', 'cases', 'results', 'settings'];
let currentTab = null;
const run = { current: null, lines: [], lineCount: 0, hidden: false, logOpen: store.get('logOpen') === '1', request: 0 };
const tests = createTestsPage({ state, run, showTab, startJob, isVisible: () => currentTab === 'cases' });
const settings = createSettingsPage({ state, run, showTab, refreshState, useEnvironment, resetDevops: tests.resetDevops });
const results = createResultsPage({ state, run, showTab, startJob });

/** For the desktop shell's side strip: the environment in use, all environments and whether a run is going. */
function appInfo() {
  return { tab: currentTab, active: state.active, profiles: state.profiles.map((p) => p.name), busy: run.current?.status === 'running' };
}
/** Tells the desktop shell to re-read appInfo. */
const appChanged = () => console.log('d365fo:app-changed');

async function refreshState() {
  const previous = state.activeId;
  Object.assign(state, await api('/api/state'));
  if (previous !== state.activeId) tests.resetDevops();
  tests.updateRunButton();
  const env = $('environment');
  env.textContent = state.active ? state.active : 'No environment';
  env.className = 'chip ' + (state.active ? 'accent' : 'warn');
  env.title = state.active ? 'Environment in use' : 'Choose an environment in Settings';
  appChanged();
}

async function showTab(id) {
  if (!tabs.includes(id)) return;
  const leavingChat = currentTab === 'chat' && id !== 'chat';
  for (const tab of tabs) $('tab-' + tab).hidden = tab !== id;
  for (const b of /** @type {NodeListOf<HTMLElement>} */ (document.querySelectorAll('[data-tab]')))
    if (b.dataset.tab === id) b.setAttribute('aria-current', 'page');
    else b.removeAttribute('aria-current');
  currentTab = id;
  appChanged();
  if (id === 'chat') await window.chatPage?.show();
  else window.chatPage?.hide();
  // Chat can switch the active profile through use_profile.
  if (leavingChat) await refreshState().catch(fail);
  if (currentTab !== id) return;
  if (id === 'results') await results.show().catch(fail);
  if (id === 'cases') tests.show();
  if (id === 'settings') settings.show();
}
for (const b of /** @type {NodeListOf<HTMLElement>} */ (document.querySelectorAll('[data-tab]'))) b.onclick = () => showTab(b.dataset.tab);

async function refresh() {
  await refreshState();
  await settings.refresh();
}

async function useEnvironment(name) {
  await api('/api/active', 'POST', { name });
  await refreshState();
  settings.show();
  toast(`Using ${name}.`);
}

/* ---------- Run bar ---------- */

async function startJob(path, body) {
  const r = await api(path, 'POST', body);
  if (r.error) throw new Error(r.error);
  run.hidden = false;
  await refreshRun();
}

async function refreshRun() {
  const request = ++run.request;
  const query = run.current ? '?' + new URLSearchParams({ id: run.current.id, since: String(run.lineCount) }) : '';
  const r = await api('/api/run' + query);
  if (request === run.request) applyRun(r);
}
function applyRun(r) {
  const wasRunning = run.current?.status === 'running';
  const same = r && r.id === run.current?.id;
  run.current = r;
  if (!r) {
    $('runBar').hidden = true;
    tests.updateRunButton();
    return;
  }
  if (!same) {
    run.lines = [];
    run.lineCount = 0;
    run.hidden = false;
  }
  if (r.lineCount >= run.lineCount) {
    // The event stream may already have delivered the first few lines of this response.
    if (r.from > run.lineCount) run.lines = [];
    run.lines.push(...r.lines.slice(Math.max(0, run.lineCount - r.from)));
    if (run.lines.length > 2000) run.lines.splice(0, run.lines.length - 2000);
    run.lineCount = r.lineCount ?? run.lines.length;
  }
  renderRun();
  if (same && wasRunning && r.status !== 'running' && r.lineCount) onRunEnded(r);
  if (wasRunning !== (r.status === 'running')) {
    appChanged();
    tests.updateRunButton();
    settings.show();
  }
}
function renderRun() {
  const r = run.current;
  $('runBar').hidden = !r || run.hidden;
  if (!r) return;
  const running = !r.settled;
  const p = r.progress;
  const kind = r.args?.[0] === 'save-parameters' ? 'Saving parameters' : r.kind === 'upload' ? 'Upload' : r.args?.includes('--dry-run') ? 'Diagnostic run' : 'Run';
  const chip = $('runChip');
  chip.textContent = running ? (r.phase === 'finalizing' ? 'Saving' : 'Running') : { passed: 'Finished', failed: 'Finished with failures', stopped: 'Stopped' }[r.status] || r.status;
  chip.className = 'chip ' + (running ? 'running' : r.status === 'passed' ? 'passed' : r.status === 'stopped' ? 'warn' : 'failed');
  let title = `${kind} · ${r.profile || 'no environment'}`;
  if (p && running && p.current) title += ` · ${p.current}`;
  if (p && p.total !== undefined) title += ` · ${p.finished} of ${p.total} iterations done`;
  $('runTitle').textContent = title;
  $('runEta').textContent = running && p?.remainingSeconds ? `about ${duration(p.remainingSeconds * 1000)} left` : !running && r.finishedAt ? `took ${duration(Date.parse(r.finishedAt) - Date.parse(r.startedAt))}` : '';
  const bar = $('runProgress');
  const known = p && p.total;
  bar.classList.toggle('indeterminate', running && !known);
  /** @type {HTMLElement} */ (bar.firstElementChild).style.width = known ? `${Math.round((p.finished / p.total) * 100)}%` : running ? '' : '100%';
  $('stopRun').hidden = !running || r.phase === 'finalizing';
  $('openRunResults').hidden = !r.savedAs || running;
  $('dismissRun').hidden = running;
  $('runLog').hidden = !run.logOpen;
  $('toggleLog').textContent = run.logOpen ? 'Hide log' : 'Show log';
  $('toggleLog').setAttribute('aria-expanded', String(run.logOpen));
  if (run.logOpen) {
    const log = $('runLog');
    const atEnd = log.scrollTop + log.clientHeight >= log.scrollHeight - 30;
    log.textContent = run.lines.join('\n');
    if (atEnd) log.scrollTop = log.scrollHeight;
  }
}
async function onRunEnded(r) {
  if (r.kind === 'upload') {
    const saving = r.args?.[0] === 'save-parameters';
    const success = saving ? 'Parameters saved.' : 'Upload finished.';
    const failure = saving ? 'Parameters could not be saved. Check the log.' : 'Upload did not finish. Check the log.';
    toast(r.status === 'passed' ? success : failure, r.status !== 'passed');
    if (currentTab === 'results') results.show().catch(() => undefined);
    return;
  }
  if (r.savedAs) results.select(r.savedAs);
  const t = r.savedAs ? (await api('/api/history').catch(() => [])).find((m) => m.id === r.savedAs)?.totals : undefined;
  const summary = t?.total ? ` ${t.passed} passed, ${t.failed} failed, ${t.blocked} blocked, ${t.skipped} skipped.` : '';
  const msg = (r.status === 'stopped' ? 'Run stopped.' : !summary && r.status === 'failed' ? 'Run failed. Check the log.' : 'Run finished.') + summary;
  toast(msg, Boolean(t && (t.failed || t.blocked)) || (!t && r.status === 'failed'));
  if (currentTab === 'results') results.show().catch(() => undefined);
}
$('toggleLog').onclick = () => {
  run.logOpen = !run.logOpen;
  store.set('logOpen', run.logOpen ? '1' : '0');
  renderRun();
};
$('stopRun').onclick = () =>
  busy($('stopRun'), async () => {
    const { id, kind } = run.current;
    const message = kind === 'run' ? 'Stop the run? The case in progress will be marked as interrupted.' : 'Stop this operation? Changes already sent to Azure DevOps may remain.';
    if (!(await confirmAction(message, 'Stop'))) return;
    await api('/api/run/stop', 'POST', { id });
    await refreshRun();
  });
$('openRunResults').onclick = () => {
  if (run.current?.savedAs) results.select(run.current.savedAs);
  showTab('results');
};
$('dismissRun').onclick = () => {
  run.hidden = true;
  renderRun();
};

/* Live updates: the server pushes each log line, progress and status. Polling is only the fallback. */
let events;
let fallbackTimer;
let retryTimer;
let connection = 0;
function disconnectEvents() {
  connection++;
  events?.close();
  clearInterval(fallbackTimer);
  fallbackTimer = undefined;
  clearTimeout(retryTimer);
}
async function connectEvents() {
  const mine = ++connection;
  const retry = () => {
    if (mine !== connection) return;
    if (!fallbackTimer) fallbackTimer = setInterval(() => refreshRun().catch(() => undefined), 3000);
    retryTimer = setTimeout(connectEvents, 5000);
  };
  try {
    const url = await readLink('/api/run/events');
    if (mine !== connection) return;
    events = new EventSource(url);
  } catch {
    retry();
    return;
  }
  events.addEventListener('line', (e) => {
    const d = JSON.parse(e.data);
    if (!run.current || d.id !== run.current.id || d.n !== run.lineCount) return void refreshRun().catch(() => undefined);
    run.lines.push(d.line);
    if (run.lines.length > 2000) run.lines.shift();
    run.lineCount++;
    if (run.logOpen && !run.hidden) scheduleRender();
  });
  events.addEventListener('progress', (e) => {
    const d = JSON.parse(e.data);
    if (run.current && d.id === run.current.id) {
      run.current.progress = d.progress;
      scheduleRender();
    }
  });
  events.addEventListener('status', () => refreshRun().catch(() => undefined));
  events.onopen = () => {
    clearInterval(fallbackTimer);
    fallbackTimer = undefined;
    refreshRun().catch(() => undefined);
  };
  events.onerror = () => {
    if (mine !== connection) return;
    events.close();
    retry();
  };
}
let renderPending = false;
function scheduleRender() {
  if (renderPending) return;
  renderPending = true;
  requestAnimationFrame(() => {
    renderPending = false;
    renderRun();
  });
}

/* ---------- Start ---------- */

window.addEventListener('beforeunload', (e) => {
  if (settings.dirty() || tests.dirty()) {
    e.preventDefault();
    e.returnValue = '';
  }
});
document.addEventListener('keydown', (e) => {
  if ((e.metaKey || e.ctrlKey) && e.key === 's') {
    if ($('question').open || $('wizard').open) return;
    if ($('drawer').open && $('saveCase')) {
      e.preventDefault();
      $('saveCase').click();
    } else if (currentTab === 'settings' && !$('saveProfile').disabled) {
      e.preventDefault();
      $('saveProfile').click();
    }
  }
});

// Electron supplies its own navigation on each page load, including reloads.
if (window.rail) document.body.classList.add('embedded');
Object.assign(window, { appInfo, showTab, useEnvironment, refresh, fail });
window.chatPage = window.createChatPage({ root: $('chatRoot'), notify: appChanged, node: el });
const signIn = document.createElement('dialog');
signIn.id = 'signInRequired';
signIn.append(el('div', { role: 'alert' },
  el('h2', {}, 'Open the current sign-in link'),
  el('p', {}, 'Paste the private link into the address bar of this tab to reconnect and keep your unsaved entries.'),
  el('p', {}, 'Get the link from the desktop app or run ', el('code', {}, 'd365fo-agent ui --no-open'), ' in an interactive terminal.'),
));
document.body.append(signIn);
signIn.addEventListener('cancel', (event) => event.preventDefault());
function requestSignIn() {
  disconnectEvents();
  sessionStorage.removeItem('d365fo.ui');
  if (!signIn.open) signIn.showModal();
}
async function resumeSession() {
  disconnectEvents();
  const token = sessionStorage.getItem('d365fo.ui');
  if (!token) return requestSignIn();
  try {
    // An existing tab keeps the same composer, editor and settings controls.
    if (currentTab) await refreshState();
    else await refresh();
    if (token !== sessionStorage.getItem('d365fo.ui')) return;
    signIn.close();
    connectEvents();
    if (currentTab) return;
    if (!state.profiles.length) {
      await showTab('settings');
      settings.openWizard();
    } else if (!state.active || !state.aiConfigured) await showTab('settings');
    else await showTab('chat');
  } catch (error) {
    if (token === sessionStorage.getItem('d365fo.ui')) fail(error);
  }
}
window.addEventListener('ui-expired', requestSignIn);
window.addEventListener('ui-sign-in', resumeSession);
void resumeSession();
