// @ts-check
import { $, api, readLink, busy, confirmAction, duration, el, fail, menuAction, plural, promptText, toast } from './ui.js';

// Open synchronously while the click is active. A noopener popup has no usable
// window handle, so wait for a private ready signal before requesting its ticket.
async function openReport(path) {
  const id = crypto.randomUUID();
  const channel = new BroadcastChannel('report-' + id);
  try {
    window.open('/opening-report#' + id, '_blank', 'noopener,noreferrer');
    await new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error('Allow pop-ups and reopen the HTML report from Results.')), 8000);
      channel.onmessage = ({ data }) => {
        if (data !== 'ready') return;
        clearTimeout(timeout);
        resolve(true);
      };
    });
    channel.postMessage(await readLink(path));
  } catch (error) {
    channel.postMessage(null);
    throw error;
  } finally { channel.close(); }
}

export function createResultsPage({ state, run, showTab, startJob }) {
  const OUTCOME_ICON = { passed: '✓', failed: '✕', blocked: '!', skipped: '–' };
  const when = (iso) => {
    const d = new Date(iso);
    const today = new Date();
    const time = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    if (d.toDateString() === today.toDateString()) return `Today ${time}`;
    const y = new Date(today);
    y.setDate(today.getDate() - 1);
    if (d.toDateString() === y.toDateString()) return `Yesterday ${time}`;
    return `${d.toLocaleDateString([], { day: 'numeric', month: 'short' })} ${time}`;
  };

  /* ---------- Results ---------- */

  const results = { selected: '', history: [], request: 0 };

  async function loadResults() {
    const request = ++results.request;
    const history = await api('/api/history');
    if (request !== results.request) return;
    results.history = history;
    if (!results.history.some((m) => m.id === results.selected)) results.selected = results.history[0]?.id || '';
    renderRunList();
    await renderResults();
  }
  function totalsChips({ totals: t, status }) {
    if (!t?.total) {
      const stopped = status === 'stopped';
      return [el('span', { class: stopped ? 'chip warn' : 'chip bad' }, stopped ? 'Stopped' : 'No results')];
    }
    return [
      t.passed ? el('span', { class: 'chip passed' }, `${t.passed} passed`) : null,
      t.failed ? el('span', { class: 'chip failed' }, `${t.failed} failed`) : null,
      t.blocked ? el('span', { class: 'chip blocked' }, `${t.blocked} blocked`) : null,
      t.skipped ? el('span', { class: 'chip' }, `${t.skipped} skipped`) : null,
    ];
  }
  function renderRunList() {
    const list = $('runList');
    list.hidden = !results.history.length;
    list.replaceChildren(
      ...results.history.map((m) =>
        el(
          'button',
          {
            class: 'run-item',
            'aria-current': m.id === results.selected ? 'true' : undefined,
            onclick: () => {
              results.selected = m.id;
              renderRunList();
              renderResults().catch(fail);
            },
          },
          el('div', { class: 'when' }, when(m.startedAt)),
          el('div', { class: 'sub' }, [m.profile || 'No environment', m.mode === 'dry-run' ? 'diagnostic' : null, m.origin === 'cli' ? 'terminal' : null].filter(Boolean).join(' · ')),
          el('div', { class: 'chips' }, ...totalsChips(m),
            m.upload ? el('span', { class: 'chip accent', title: 'Uploaded to Azure DevOps' }, 'Uploaded') : null,
          ),
        ),
      ),
    );
  }

  async function renderResults() {
    const box = $('resultDetail');
    const request = ++results.request;
    const meta = results.history.find((m) => m.id === results.selected);
    const q = results.selected ? '?run=' + encodeURIComponent(results.selected) : '';
    if (!meta && results.history.length) return void box.replaceChildren();
    box.replaceChildren(el('div', { class: 'empty' }, el('span', { class: 'spinner' }), ' Loading…'));
    let detail;
    try {
      detail = meta ? await api('/api/history/' + meta.id) : { rows: await api('/api/results') || [] };
    } catch (e) {
      if (request === results.request) box.replaceChildren(el('p', { class: 'bad', role: 'alert' }, e.message + ' Choose Refresh to try again.'));
      return;
    }
    if (request !== results.request) return;
    const { rows, source, rerun, suggestions = [], publishBlock: reason, uploadBlock, caseHistory = {} } = detail;
    const publishBlock = reason || (meta && !meta.destination ? 'This report has no recorded Azure destination. Run the tests again with the intended Azure project before publishing.' : '');
    if (!meta && !rows.length) {
      const running = run.current?.kind === 'run' && !run.current.settled;
      box.replaceChildren(el('div', { class: 'empty' },
        el('strong', {}, running ? 'Run in progress' : 'No runs yet'),
        el('p', {}, running ? 'Results will appear here when the run finishes.' : 'Run a test case to see outcomes, steps and reports here.'),
        !running && el('button', { class: 'primary', onclick: () => showTab('cases') }, 'Choose tests'),
      ));
      return;
    }
    const owner = state.profiles.find((p) => meta?.profileId ? p.id === meta.profileId : p.name.toLowerCase() === meta?.profile?.toLowerCase());
    const missingOwner = (meta?.profileId || meta?.profile) && !owner;
    const needsProfile = !state.activeId || (owner && owner.id !== state.activeId);
    const ownerNotice = missingOwner
      ? el('div', { class: 'callout info' }, 'The original environment was deleted. You can still review the reports. Uploads and parameter saves are unavailable.')
      : needsProfile ? el('div', { class: 'callout info' }, owner ? 'Select ' + owner.name + ' in Settings to publish this run.' : 'Select an environment in Settings to upload or save parameters.') : null;
    // Capture the ID with the label shown in the dialog, even for a CLI run without an owner.
    const destination = { name: state.active, id: state.activeId };
    const head = el('div', {},
      el('h2', { style: 'margin:0' }, meta ? new Date(meta.startedAt).toLocaleString() : 'Latest results'),
      meta ? el('div', { class: 'muted' }, [
        meta.profile || 'No environment',
        meta.mode === 'dry-run' ? 'Diagnostic run' : meta.mode === 'live' ? 'Live run' : 'Mode unknown',
        meta.company,
        meta.finishedAt ? `took ${duration(Date.parse(meta.finishedAt) - Date.parse(meta.startedAt))}` : null,
      ].filter(Boolean).join(' · ')) : null,
    );
    const failedCount = rerun?.cases.length ?? 0;
    const actions = el(
      'div',
      { class: 'actions' },
      failedCount ? el('button', { class: 'primary', onclick: (e) => busy(e.currentTarget, () => rerunFailed(meta, rerun)) }, `Rerun ${plural(failedCount, 'case')}`) : null,
      meta && rows.length ? el('button', { onclick: (e) => busy(e.currentTarget, () => compareRun(meta)) }, 'Compare with previous') : null,
      meta && !needsProfile && !missingOwner && !uploadBlock && !publishBlock && meta.mode !== 'dry-run' && !['completed', 'publishing', 'uncertain'].includes(meta.publishState) && rows.some((r) => !r.interrupted)
        ? el('button', { onclick: (e) => busy(e.currentTarget, () => uploadRun(meta, destination, source?.plan)) }, meta.publishState === 'partial' ? 'Resume upload' : meta.upload ? 'Upload again' : 'Upload to Azure DevOps')
        : null,
      el('span', { class: 'spacer' }),
      ...['/report', '/download/results.json', '/download/results.junit.xml'].map((path, index) =>
        rows.length ? el('button', { onclick: (e) => busy(e.currentTarget, async () => {
          if (index === 0) return openReport(path + q);
          const link = document.createElement('a');
          link.href = await readLink(path + q);
          // Let the response supply the filename without navigating away from edits.
          link.download = '';
          link.click();
        }) }, ['HTML report', 'JSON', 'JUnit'][index]) : null),
      meta
        ? el(
            'details',
            { class: 'menu' },
            el('summary', { 'aria-label': 'More actions', title: 'More' }, '⋯'),
            el('div', {}, el('button', { class: 'danger', onclick: (e) => menuAction(e, () => deleteRun(meta)) }, 'Delete run')),
          )
        : null,
    );
    const upload = meta?.upload?.url ? el('div', { class: 'callout info' },
      'Uploaded to Azure DevOps ',
      el('a', { href: meta.upload.url, target: '_blank', rel: 'noopener' }, meta.upload.runId ? `run #${meta.upload.runId}` : 'run'),
      ` on ${new Date(meta.upload.at).toLocaleString()}.`,
    ) : null;
    const params = !needsProfile && !missingOwner && !publishBlock && suggestions.length
      ? el(
          'div',
          { class: 'callout info' },
          el('strong', {}, 'Suggested parameters from passing cases'),
          el('div', {}, 'Only empty fields in the first data row will be filled.'),
          ...suggestions.map((s) => el('div', { class: 'muted' }, suggestionText(s))),
          el('div', { style: 'margin-top:8px' }, el('button', { onclick: (e) => busy(e.currentTarget, () => saveParameters(meta, destination, suggestions)) }, 'Save to test case parameters…')),
        )
      : null;
    if (!rows.length) {
      box.replaceChildren(head, actions, el('div', { class: 'empty' }, el('strong', {}, 'No test results in this run'), meta?.status === 'stopped' ? 'It was stopped before a case finished.' : meta?.status === 'empty' ? 'No cases matched the selection.' : 'It ended before a case finished; the run log has the reason.'));
      return;
    }
    const counts = {};
    for (const r of rows) counts[r.outcome] = (counts[r.outcome] || 0) + 1;
    const list = el('div', { id: 'caseResults' });
    const order = { failed: 0, blocked: 1, skipped: 3, passed: 4 };
    rows.sort((a, b) => (order[a.outcome] ?? 2) - (order[b.outcome] ?? 2));
    function filterRows(key) {
      for (const b of filters.children) b.setAttribute('aria-pressed', String(b.dataset.outcome === key));
      const shown = rows.filter((r) => key === 'all' || r.outcome === key);
      list.replaceChildren(...shown.map((r) => caseResult(r, shown.length <= 12, caseHistory[`${r.testCaseId}#${r.iteration?.row ?? 1}#${r.testPointId ?? ''}#${r.company ?? ''}`])));
    }
    const filters = el(
      'div',
      { class: 'row tight', role: 'group', 'aria-label': 'Filter by outcome', style: 'margin:14px 0 4px' },
      ...[['all', `All ${rows.length}`], ...['failed', 'blocked', 'passed', 'skipped'].filter((o) => counts[o]).map((o) => [o, `${counts[o]} ${o}`])].map(([key, label]) =>
        el(
          'button',
          {
            class: 'chip ' + (key === 'all' ? '' : key),
            'data-outcome': key,
            onclick: () => filterRows(key),
          },
          label,
        ),
      ),
    );
    const diagnostic = meta?.mode === 'dry-run' ? el('div', { class: 'callout info' }, 'Diagnostic only. Clicks and typing were skipped, so these results do not verify the business workflow.') : null;
    const notice = (publishBlock || uploadBlock) && !diagnostic ? el('div', { class: 'callout info' }, publishBlock || uploadBlock) : null;
    const stats = meta?.metrics;
    const metrics = stats ? el('div', { class: 'muted run-metrics' },
      `Model ${duration(stats.modelMs)} · Browser ${duration(stats.browserMs)} · Lookups ${duration(stats.lookupMs)} · ${stats.snapshots} snapshots · ${stats.replayed} of ${stats.replays} replays completed`,
      runCostText(stats) ? el('span', { title: costTitle(stats.priceSource, stats.unpricedCases) }, ` · ${runCostText(stats)}`) : null) : null;
    const warnings = (meta?.publishWarnings || []).map(message => el('div', { class: 'callout info' }, message));
    const publishing = meta?.publishState && meta.publishState !== 'completed'
      ? el('div', { class: 'callout info' }, `Upload ${meta.publishState}. Review the run in Azure DevOps before retrying.`) : null;
    box.replaceChildren(...[head, actions, metrics, notice, publishing, ...warnings, diagnostic, ownerNotice, upload, params, el('div', { id: 'comparison' }), filters, list].filter(Boolean));
    filterRows('all');
  }
  function usageSummary({ turns = 0, inputTokens = 0, outputTokens = 0, cacheReadTokens = 0, cacheWriteTokens = 0, costUsd }) {
    const input = inputTokens + cacheReadTokens + cacheWriteTokens;
    const cached = cacheReadTokens ? ` · ${Math.round(100 * cacheReadTokens / input)}% cached` : '';
    const cost = costUsd === undefined ? '' : ` · ${money(costUsd)}`;
    return `${plural(turns, 'model turn')} · ${Math.round(input / 1000)}k tokens in, ${Math.round(outputTokens / 1000)}k out${cached}${cost}`;
  }
  /** An estimate, so never more precise than a cent: `≈ $0.42`, `< $0.01`. */
  function money(usd) {
    if (usd > 0 && usd < 0.005) return '< $0.01';
    return `≈ $${usd.toFixed(2)}`;
  }
  /** The run's cost line: the total, and how many cases had no price (the total is then a lower bound). */
  function runCostText({ costUsd, unpricedCases }) {
    if (costUsd === undefined) return unpricedCases ? 'Cost unknown (no price for this model; set LLM_PRICE)' : '';
    return `Cost ${money(costUsd)}${unpricedCases ? ` + ${plural(unpricedCases, 'case')} without a price` : ''}`;
  }
  function costTitle(source, unpricedCases) {
    const basis = source === 'configured' ? 'Estimated at the prices set in LLM_PRICE.'
      : source === 'mixed' ? 'Estimated partly at Anthropic list prices and partly at the prices set in LLM_PRICE.'
        : source === 'list' ? 'Estimated at Anthropic list prices. A company gateway, cloud platform or negotiated rate can differ: set LLM_PRICE to use your own.'
          : 'Set LLM_PRICE (input,output in US dollars per million tokens) to estimate cost for this model.';
    return unpricedCases ? `${basis} Cases without a price are not in the total.` : basis;
  }

  /**
   * The case's recent live results in this environment, oldest on the left, and a flag when they both pass and fail.
   * Shown only when there is more than this run's own result.
   */
  function caseTrend(history) {
    const outcomes = history?.outcomes || [];
    if (outcomes.length < 2) return [];
    const recent = outcomes.slice().reverse();
    const label = `Last ${outcomes.length} live results, oldest first: ${recent.map((o) => o.outcome).join(', ')}`;
    return [
      history.flaky ? el('span', { class: 'chip warn', title: 'Passed and failed within its last 5 live runs.' }, 'flaky') : null,
      el('span', { class: 'trend', role: 'img', 'aria-label': label, title: label },
        ...recent.map((o) => el('span', { class: 'dot ' + (TREND_CLASS[o.outcome] || ''), title: `${new Date(o.startedAt).toLocaleString()}: ${o.outcome}` }))),
    ];
  }
  const TREND_CLASS = { passed: 'good', failed: 'bad', blocked: 'warn' };
  function caseResult(r, expandFailures, history) {
    const bad = r.outcome !== 'passed' && r.outcome !== 'skipped';
    const hint = r.failureCategory && bad ? state.categoryHints?.[r.failureCategory] : '';
    const usage = r.usage;
    return el(
      'details',
      { class: 'result-case', open: bad && expandFailures },
      el(
        'summary',
        {},
        el('span', { class: 'icon-status ' + r.outcome, 'aria-label': r.outcome }, OUTCOME_ICON[r.outcome] || '?'),
        el('span', { class: 'grow' }, el('strong', {}, r.testCaseId), ' ', r.title,
          r.iteration?.count > 1 ? el('span', { class: 'muted' }, ` · Row ${r.iteration.row} of ${r.iteration.count}`) : null),
        r.interrupted ? el('span', { class: 'chip warn' }, 'interrupted') : null,
        r.failureCategory && bad ? el('span', { class: 'chip' }, r.failureCategory.replace(/_/g, ' ')) : null,
        ...caseTrend(history),
        el('span', { class: 'muted' }, duration(r.durationMs)),
      ),
      el(
        'div',
        { class: 'body' },
        r.errorMessage && bad ? el('div', { class: 'callout' }, r.errorMessage, hint ? el('div', { class: 'help', style: 'margin-top:4px' }, 'What to do: ', hint) : null) : null,
        ...(r.steps || []).map((s) =>
          el(
            'div',
            { class: 'result-step' },
            el('span', { class: 'icon-status ' + s.status, 'aria-label': s.status }, OUTCOME_ICON[s.status] || '?'),
            el('span', { class: 'n' }, `#${s.index}`),
            el(
              'div',
              {},
              s.observed ? el('div', {}, s.observed) : null,
              s.errorMessage ? el('div', { class: 'bad' }, s.errorMessage) : null,
              s.status === 'passed' && s.verified === false ? el('div', { class: 'help' }, 'Expected result not verified.') : null,
              s.status === 'passed' && s.verified && r.executionMode !== 'replay' ? el('div', { class: 'help' }, 'Expected result judged by the AI from the text it quotes.') : null,
              !s.observed && !s.errorMessage ? el('div', { class: 'muted' }, s.status) : null,
            ),
          ),
        ),
        r.data && Object.keys(r.data).length ? el('div', { style: 'margin-top:10px' }, el('h3', {}, 'Recorded values'), el('dl', { class: 'kv' }, ...Object.entries(r.data).flatMap(([k, v]) => [el('dt', {}, k), el('dd', {}, v)]))) : null,
        r.menuItems?.length ? el('details', { class: 'section' }, el('summary', {}, plural(r.menuItems.length, 'menu item') + ' opened'), el('pre', {}, r.menuItems.join('\n'))) : null,
        r.forms?.length ? el('details', { class: 'section' }, el('summary', {}, plural(r.forms.length, 'form') + ' and dialogs opened'), el('pre', {}, r.forms.join('\n'))) : null,
        r.policyBlocks?.length ? el('details', { class: 'section' }, el('summary', {}, plural(r.policyBlocks.length, 'action') + ' refused by the guardrails'), el('pre', {}, r.policyBlocks.join('\n'))) : null,
        r.timeouts?.length ? el('details', { class: 'section' }, el('summary', {}, plural(r.timeouts.length, 'timeout')), el('pre', {}, r.timeouts.join('\n'))) : null,
        el(
          'div',
          { class: 'stats', style: 'margin-top:10px' },
          el('span', {}, `${r.steps?.length ?? 0} steps reported`),
          r.artifacts?.length ? el('span', {}, plural(r.artifacts.length, 'evidence file') + ' (in the HTML report)') : null,
          r.testPointId && el('span', {}, 'Point ' + r.testPointId),
          r.metrics && el('span', {}, r.metrics.actions + ' actions · ' + (r.metrics.repeated || 0) + ' repeated calls · ' + (r.metrics.held || 0) + ' held'),
          usage ? el('span', { title: usage.costUsd === undefined ? 'Model turns and tokens used' : `Model turns and tokens used. ${costTitle(usage.priceSource)}` }, usageSummary(usage)) : null,
        ),
      ),
    );
  }

  async function rerunFailed(meta, { cases, caseRows }) {
    if (!state.active) throw new Error('Choose an environment in Settings first.');
    const profileId = state.activeId;
    const dryRun = meta.mode === 'dry-run';
    const mode = dryRun ? 'Repeat diagnostics for' : 'Rerun';
    const list = cases.map((id) => {
      const rows = caseRows.filter((entry) => entry.startsWith(id + ':')).map((entry) => entry.split(':')[1]);
      return rows.length ? `${id} (row${rows.length === 1 ? '' : 's'} ${rows.join(', ')})` : id;
    });
    if (!(await confirmAction(`${mode} ${plural(cases.length, 'case')} in ${state.active}?\nFailed, blocked or interrupted only.\n\n${list.join(', ')}`, dryRun ? 'Run diagnostics' : 'Rerun'))) return;
    await startJob('/api/history/' + meta.id + '/rerun', { dryRun, profileId });
  }
  async function compareRun(meta) {
    const comparison = $('comparison');
    const c = await api('/api/history/' + meta.id + '/compare');
    const prev = results.history.find((m) => m.id === c.previous);
    const line = (label, ids, cls) => (ids.length ? el('div', {}, el('span', { class: 'chip ' + cls }, `${ids.length} ${label}`), ' ', ids.join(', ')) : null);
    comparison.replaceChildren(
      el(
        'div',
        { class: 'callout info' },
        el('strong', {}, 'Compared with ', prev ? when(prev.startedAt) : c.previous),
        line('fixed', c.fixed, 'passed'),
        line('regressed', c.regressed, 'failed'),
        line('still failing', c.stillFailing, 'blocked'),
        line('new', c.added, 'accent'),
        c.unchanged ? el('div', { class: 'muted' }, `${c.unchanged} unchanged`) : null,
      ),
    );
  }
  async function uploadRun(meta, destination, originalPlan = '') {
    const warning = meta.mode === 'dry-run' ? 'These diagnostic results do not verify the workflow.\n\n' : '';
    const plan = await promptText(`${warning}Upload to Azure DevOps using ${destination.name}?\n\nTest plan ID`, originalPlan, 'Upload');
    if (!plan) return;
    if (!/^\d+$/.test(plan)) throw new Error('Enter a numeric test plan ID.');
    await startJob('/api/history/' + meta.id + '/upload', { plan, profileId: destination.id });
  }
  const suggestionText = (s) => `Case ${s.caseId}: ` + s.values.map((p) => `@${p.name} = ${p.value}`).join(', ');
  async function saveParameters(meta, destination, suggested) {
    const list = suggested.map(suggestionText).join('\n');
    if (!(await confirmAction(`Save these values to Azure DevOps (${destination.name})? Only empty fields in the first row are filled.\n\n${list}`, 'Save parameters'))) return;
    await startJob('/api/history/' + meta.id + '/parameters', { profileId: destination.id });
  }
  async function deleteRun(meta) {
    if (!(await confirmAction('Delete this run and its reports?', 'Delete run'))) return;
    await api('/api/history/' + meta.id, 'DELETE');
    results.selected = '';
    await loadResults();
    toast('Run deleted.');
  }
  $('refreshResults').onclick = () => busy($('refreshResults'), loadResults);

  return { show: loadResults, select: (id) => { results.selected = id; } };
}
