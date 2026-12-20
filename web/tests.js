// @ts-check
import { syncCase } from './sync.js';
import { $, api, busy, confirmAction, el, fail, plural, promptText, store, toast } from './ui.js';

export function createTestsPage({ state, run, showTab, startJob, isVisible }) {
  /* ---------- Tests ---------- */

  const tests = {
    source: store.get('source') === 'devops' ? 'devops' : 'local',
    cases: [],
    selected: new Set(),
    points: new Map(),
    loaded: null,
    loading: null,
    editing: null,
    editorDirty: false,
    plans: null,
  };
  $('caseDir').value = store.get('caseDir', 'examples/testcases');

  // A selection belongs to a specific folder or to a specific environment, plan and suite.
  // The same numeric Azure DevOps IDs can refer to different projects.
  function caseSource() {
    const remote = tests.source === 'devops';
    const params = remote
      ? { plan: $('plan').value.trim(), suite: $('suite').value.trim(), profileId: state.activeId }
      : { local: $('caseDir').value.trim() };
    return { source: tests.source, params, key: new URLSearchParams(params).toString() };
  }

  function clearCases() {
    tests.loaded = tests.loading = null;
    tests.cases = [];
    tests.points.clear();
    tests.selected.clear();
    $('caseSearch').value = '';
    renderCases();
  }

  function autoloadCases() {
    if (tests.loaded || tests.loading) return;
    if (tests.source === 'devops') {
      if (!state.activeId) return;
      loadPlans();
      if (!$('plan').value.trim() || !$('suite').value.trim()) return;
    } else if (!$('caseDir').value.trim()) return;
    loadCases();
  }

  function setSource(source) {
    tests.source = source;
    store.set('source', source);
    for (const b of /** @type {NodeListOf<HTMLElement>} */ (document.querySelectorAll('[data-source]'))) b.setAttribute('aria-pressed', String(b.dataset.source === source));
    $('localSource').hidden = source !== 'local';
    $('devopsSource').hidden = source !== 'devops';
    clearCases();
    if (isVisible()) autoloadCases();
  }
  for (const b of /** @type {NodeListOf<HTMLElement>} */ (document.querySelectorAll('[data-source]'))) b.onclick = () => b.dataset.source !== tests.source && setSource(b.dataset.source);

  function resetDevops() {
    tests.plans = null;
    $('planList').replaceChildren();
    $('suiteList').replaceChildren();
    $('plan').value = store.get('plan:' + state.activeId);
    $('suite').value = store.get('suite:' + state.activeId);
    $('devopsHint').textContent = '';
    if (tests.source === 'devops') {
      clearCases();
      if (isVisible()) autoloadCases();
    }
  }

  async function loadPlans() {
    if (tests.plans || !state.activeId) return;
    const pending = [];
    tests.plans = pending;
    try {
      const { plans } = await api('/api/devops/plans');
      if (tests.plans !== pending) return;
      tests.plans = plans;
      $('planList').replaceChildren(...plans.map((p) => el('option', { value: p.id }, `${p.name}${p.state ? ' · ' + p.state : ''}`)));
      $('devopsHint').textContent = plans.length ? '' : 'No test plans found.';
      if ($('plan').value.trim()) loadSuites();
    } catch (e) {
      if (tests.plans !== pending) return;
      tests.plans = null;
      $('devopsHint').textContent = e.message;
    }
  }

  async function loadSuites() {
    const plan = $('plan').value.trim();
    const plans = tests.plans;
    const current = () => plans === tests.plans && plan === $('plan').value.trim();
    if (!/^\d+$/.test(plan) || !state.activeId) return;
    try {
      const { suites } = await api('/api/devops/plans/' + plan + '/suites');
      if (!current()) return;
      $('suiteList').replaceChildren(...suites.map((s) => el('option', { value: s.id }, s.name)));
      const known = plans?.find((p) => p.id === plan);
      if (!$('suite').value.trim() && known?.rootSuiteId) $('suite').value = known.rootSuiteId;
    } catch {
      if (current()) $('suiteList').replaceChildren();
    }
  }
  $('plan').addEventListener('change', loadSuites);

  for (const id of ['caseDir', 'plan', 'suite']) {
    $(id).oninput = () => {
      if (id === 'plan') {
        $('suite').value = '';
        $('suiteList').replaceChildren();
      }
      clearCases();
    };
    $(id).onkeydown = (e) => {
      if (e.key === 'Enter') $(id === 'caseDir' ? 'loadCases' : 'loadDevops').click();
    };
  }

  async function loadCases(selectId) {
    const request = caseSource();
    const { local, plan, suite, profileId } = request.params;
    clearCases();
    if (request.source === 'local') {
      if (!local) return renderCases('Enter a folder inside the project.');
      store.set('caseDir', local);
    } else {
      if (!profileId) return renderCases();
      if (!/^\d+$/.test(plan) || !/^\d+$/.test(suite)) return renderCases('Enter a numeric test plan ID and suite ID.');
      store.set('plan:' + profileId, plan);
      store.set('suite:' + profileId, suite);
    }
    tests.loading = request;
    $('caseList').replaceChildren(el('div', { class: 'empty', role: 'status' }, el('span', { class: 'spinner' }), ' Loading cases…'));
    try {
      const cases = await api('/api/cases?' + request.key);
      // Ignore late responses, including a second load of the same folder.
      if (tests.loading !== request) return;
      tests.loaded = request;
      tests.cases = cases;
      const ids = new Set(cases.filter((c) => !c.error).map((c) => c.id));
      const saved = store.get('selected:' + request.key, null);
      tests.selected = saved === null ? ids : new Set(saved.split('\n').filter((id) => ids.has(id)));
      if (ids.has(selectId)) {
        tests.selected.add(selectId);
        rememberSelection();
      }
      renderCases();
    } catch (e) {
      if (tests.loading === request) renderCases(e.message);
    } finally {
      if (tests.loading === request) tests.loading = null;
    }
  }

  function rememberSelection() {
    store.set('selected:' + tests.loaded.key, [...tests.selected].join('\n'));
  }
  $('loadCases').onclick = $('loadDevops').onclick = () => loadCases();
  $('caseSearch').oninput = () => renderCases();
  $('runSettings').onclick = () => showTab('settings');
  $('clearSelection').onclick = () => {
    tests.selected.clear();
    rememberSelection();
    renderCases();
  };
  $('onlyShown').onclick = () => {
    tests.selected = new Set(visibleCases().filter((c) => !c.error).map((c) => c.id));
    rememberSelection();
    renderCases();
  };

  function visibleCases() {
    const q = $('caseSearch').value.trim().toLowerCase();
    return q ? tests.cases.filter((c) => `${c.id} ${c.title}`.toLowerCase().includes(q)) : tests.cases;
  }

  function renderCases(error) {
    const list = $('caseList');
    const needsProfile = tests.source === 'devops' && !state.active;
    $('caseTools').hidden = $('runActions').hidden = !tests.cases.length;
    $('loadDevops').disabled = needsProfile;
    $('newCase').disabled = tests.source === 'devops' && !tests.loaded;
    if (!tests.loaded) {
      updateRunButton();
      list.replaceChildren(
        el(
          'div',
          { class: 'empty', role: error ? 'alert' : 'status' },
          el('strong', {}, error ? 'The cases could not be loaded' : needsProfile ? 'Choose an environment' : 'No cases loaded'),
          error || (needsProfile ? 'Connect Azure DevOps in Settings to load a test plan.' : tests.source === 'local' ? 'Enter a folder and choose Load cases.' : 'Enter a test plan and suite, then choose Load cases.'),
        ),
      );
      return;
    }
    if (!tests.cases.length) {
      updateRunButton();
      list.replaceChildren(
        el(
          'div',
          { class: 'empty' },
          el('strong', {}, 'No test cases here'),
          tests.source === 'local' ? 'Create one with New case.' : 'This suite has no test cases.',
        ),
      );
      return;
    }
    const shown = visibleCases();
    const selectable = shown.filter((c) => !c.error);
    const head = el(
      'div',
      { class: 'case-row head' },
      el('input', {
        type: 'checkbox',
        'aria-label': 'Select all shown cases',
        disabled: !selectable.length,
        onchange: (e) => {
          for (const c of selectable) e.target.checked ? tests.selected.add(c.id) : tests.selected.delete(c.id);
          rememberSelection();
          renderCases();
        },
      }),
      el('span', {}, 'Test case'),
      el('span', {}, 'Steps'),
    );
    const rows = shown.map((c) =>
      el(
        'div',
        { class: 'case-row' + (c.error ? ' disabled' : '') },
        el('input', {
          type: 'checkbox',
          checked: tests.selected.has(c.id),
          disabled: Boolean(c.error),
          'aria-label': 'Select ' + c.id,
          onchange: (e) => {
            e.target.checked ? tests.selected.add(c.id) : tests.selected.delete(c.id);
            rememberSelection();
            updateRunButton();
          },
        }),
        el('div', { class: 'case-name' },
          el('button', { class: 'link title', title: c.title, onclick: () => openCase(c).catch(fail) }, c.title || '(untitled)'),
          el('div', { class: 'help' }, el('span', { class: 'id' }, c.id), (c.module || c.area) && ' · ' + (c.module || c.area), c.legalEntity && ' · ' + c.legalEntity),
          c.error ? el('div', { class: 'bad' }, c.error) : null,
        ),
        el('span', { class: 'meta' }, c.error ? el('span', { class: 'chip bad', title: c.error }, 'Invalid file') : el('span', { class: 'muted' }, Array.isArray(c.steps) ? c.steps.length : c.steps)),
      ),
    );
    list.replaceChildren(el('div', { class: 'case-list' }, head, ...(rows.length ? rows : [el('div', { class: 'empty' }, 'No case matches the filter.')])));
    $('caseCount').textContent = shown === tests.cases ? plural(shown.length, 'case') : `${shown.length} of ${tests.cases.length}`;
    updateRunButton(selectable);
  }
  function selectedCases() {
    return tests.cases.filter((c) => !c.error && tests.selected.has(c.id));
  }
  const hasRows = (cases) => cases.some((c) => c.parameters?.rows > 1);
  const choice = c => c.points?.length === 1 ? c.points[0].id : tests.points.get(c.id);
  $('dryRun').onchange = $('allIterations').onchange = () => updateRunButton();
  function review(selected) {
    const activeProfile = state.profiles.find(p => p.name === state.active);
    const defaultCompany = activeProfile?.effectiveCompany || activeProfile?.company || 'USMF';
    const mode = $('dryRun').checked ? 'Diagnostic · local only' : 'Live run';
    const rows = hasRows(selected) ? ($('allIterations').checked ? ' · All rows' : ' · First row') : '';
    const summary = el('div', { class: 'review-summary' },
      el('strong', {}, [state.active || 'No environment', state.active ? defaultCompany : ''].filter(Boolean).join(' · ')),
      el('div', { class: 'help' }, mode + rows));
    let nextSelect = 0;
    const order = el('ol', { class: 'run-order' }, selected.map(c => {
      const effectiveCompany = c.legalEntity || defaultCompany;
      const companyText = c.legalEntity && c.legalEntity !== defaultCompany ? `Company ${effectiveCompany} (override)` : `Company ${effectiveCompany}`;
      const item = el('li', {}, c.title || c.id);
      if (c.points?.length > 1) {
        item.append(el('div', { class: 'help' }, companyText));
        const select = el('select', { 'aria-label': 'Configuration for ' + c.id,
          onchange: e => {
            tests.points.set(c.id, Number(e.target.value));
            updateRunButton();
            $('runReview').querySelectorAll('select')[index].focus();
          } },
          el('option', { value: '' }, 'Choose configuration'),
          c.points.map(p => el('option', { value: p.id }, (p.name || p.configurationId || 'Point') + ' · ' + p.id)));
        const index = nextSelect++;
        select.value = choice(c) || '';
        item.append(select);
      } else if (c.points?.length) item.append(el('div', { class: 'help' }, `${companyText} · ${c.points[0].name || 'Point ' + choice(c)}`));
      else if (tests.source === 'devops') item.append(el('div', { class: 'help' }, `${companyText} · No test point · local results only`));
      else item.append(el('div', { class: 'help' }, companyText));
      return item;
    }));
    $('runReview').replaceChildren(summary, selected.length ? order : el('p', { class: 'muted' }, 'Select cases to see the run order.'));
  }

  function updateRunButton(shown = visibleCases().filter((c) => !c.error)) {
    const n = tests.selected.size;
    const running = run.current?.status === 'running';
    const checked = shown.filter((c) => tests.selected.has(c.id)).length;
    const all = /** @type {HTMLInputElement | null} */ ($('caseList').querySelector('.head input'));
    if (all) {
      all.checked = checked > 0 && checked === shown.length;
      all.indeterminate = checked > 0 && checked < shown.length;
    }
    const hidden = n - checked;
    $('selectedCount').textContent = n ? `${plural(n, 'case')} selected${hidden ? ` · ${hidden} hidden by filter` : ''}` : 'Select cases to run';
    $('onlyShown').hidden = !shown.length || !$('caseSearch').value.trim() || (!hidden && checked === shown.length);
    $('clearSelection').hidden = !n;
    $('iterationOption').hidden = !hasRows(selectedCases());
    const hint = !state.active ? 'Choose an environment before running tests.' : !state.aiConfigured ? 'Set up the AI connection before running tests.' : '';
    $('runSetup').hidden = !hint || (!tests.cases.length && !(tests.source === 'devops' && !state.active));
    $('runHint').textContent = hint;
    const button = $('runSelected');
    button.textContent = running ? 'Run in progress' : n ? `Run ${plural(n, 'case')}` : 'Run';
    const selected = selectedCases();
    review(selected);
    button.disabled = selected.some(c => c.points?.length > 1 && !choice(c)) || !n || running || !!hint || button.classList.contains('busy');
  }

  $('runSelected').onclick = () =>
    busy($('runSelected'), async () => {
      const loaded = tests.loaded;
      if (!loaded || loaded.key !== caseSource().key) throw new Error('Load the cases again before running.');
      if (tests.editorDirty) throw new Error('Save your test-case edits before running.');
      const selected = selectedCases();
      const ids = selected.map((c) => c.id);
      if (!ids.length) throw new Error('Select at least one case.');
      const diagnostic = $('dryRun').checked;
      const multipleRows = hasRows(selected);
      const allIterations = multipleRows && $('allIterations').checked;
      const rows = allIterations ? selected.reduce((n, c) => n + Math.max(1, c.parameters?.rows || 1), 0) : ids.length;
      const list = ids.length > 6 ? ids.slice(0, 6).join(', ') + ` and ${ids.length - 6} more` : ids.join(', ');
      const scope = plural(ids.length, 'case') + (allIterations ? `, ${plural(rows, 'iteration')}` : multipleRows ? ' (first row only)' : '');
      const profileId = state.activeId;
      const { local, plan, suite } = loaded.params;
      const source = local || `Azure DevOps plan ${plan}, suite ${suite}`;
      const hidden = ids.length - visibleCases().filter((c) => tests.selected.has(c.id)).length;
      const warning = hidden ? `\nIncludes ${plural(hidden, 'case')} hidden by the filter.` : '';
      const casePoints = selected.filter(choice).map(c => c.id + ':' + choice(c));
      const configurations = casePoints.length ? '\nTest points (case:point) ' + casePoints.slice(0, 6).join(', ') + (casePoints.length > 6 ? '…' : '') : '';
      const mode = diagnostic ? 'Run diagnostics (no clicks or typing) for' : 'Run';
      if (!(await confirmAction(`${mode} ${scope} in ${state.active}?\n${source}${configurations}${warning}\n\n${list}`, diagnostic ? 'Run diagnostics' : 'Run tests'))) return;
      if (tests.loaded !== loaded || state.activeId !== profileId) throw new Error('The selection changed. Review the cases and try again.');
      await startJob('/api/run', { ...(casePoints.length ? { casePoints } : {}), source: loaded.source, ...loaded.params, profileId, cases: ids, dryRun: diagnostic, allIterations });
    }, updateRunButton);

  /* Drawer: view or edit one case */

  async function closeDrawer(force = false) {
    if (!force && $('drawer').inert) return;
    if (!force && tests.editorDirty && !(await confirmAction('Discard unsaved test-case edits?', 'Discard'))) return;
    tests.editing = null;
    tests.editorDirty = false;
    $('drawer').close();
  }
  $('drawer').oncancel = (e) => {
    e.preventDefault();
    closeDrawer();
  };
  $('drawer').onclick = (e) => {
    if (e.target === $('drawer') && e.clientX < $('drawer').getBoundingClientRect().left) closeDrawer();
  };

  async function openCase(c) {
    const loaded = tests.loaded;
    const remote = loaded.source === 'devops';
    const dir = loaded.params.local;
    const draft = remote ? c : await api('/api/testcases?' + new URLSearchParams({ dir, file: c.file }));
    if (loaded !== tests.loaded || !isVisible() || tests.editing) return;
    tests.editing = { file: c.file, dir, draft, remote, profileId: state.activeId, target: loaded.params };
    renderEditor();
  }
  $('newCase').onclick = () => {
    const remote = tests.source === 'devops';
    if (remote && tests.loaded?.key !== caseSource().key) return toast('Load the Azure suite first.', true);
    const dir = $('caseDir').value.trim();
    if (!remote && !dir) {
      $('caseDir').focus();
      return renderCases('Enter a folder for the new case.');
    }
    tests.editing = { dir, remote, profileId: state.activeId, target: tests.loaded?.params, draft: { id: '', title: '', steps: [{ action: '', expected: '' }] }, isNew: true };
    renderEditor();
  };

  function renderEditor(message = '') {
    const { draft, remote: azure } = tests.editing;
    const readOnly = Boolean(azure && !tests.editing.isNew && (!draft.rev || draft.parameters || draft.problems?.length || draft.sourceSteps?.some(s => s.sharedStepId)));
    const drawer = $('drawer');
    const markDirty = () => {
      tests.editorDirty = true;
      $('caseStatus').textContent = '';
      $('saveCase').disabled = false;
    };
    const id = el('input', { id: 'caseId', value: draft.id || '', disabled: azure, placeholder: azure ? 'Assigned by Azure' : 'TC-001', 'aria-label': 'Case ID', style: 'width:100%' });
    const title = el('input', { id: 'caseTitle', value: draft.title || '', disabled: readOnly, placeholder: 'What the case checks', 'aria-label': 'Case title', style: 'width:100%' });
    const stepBox = el('div', { id: 'steps' });
    function renumber() {
      [...stepBox.children].forEach((row, i) => {
        row.querySelector('.num').textContent = i + 1;
        if (readOnly) return;
        row.querySelector('[data-up]').disabled = !row.previousElementSibling;
        row.querySelector('[data-down]').disabled = !row.nextElementSibling;
      });
    }
    function stepButton(label, icon, action, props = {}) {
      return el('button', {
        type: 'button', class: 'ghost icon', title: label, 'aria-label': label, ...props,
        onclick: () => {
          action();
          renumber();
          markDirty();
        },
      }, icon);
    }
    function stepRow(s) {
      const row = el(
        'div',
        { class: 'step-edit' },
        el('span', { class: 'num' }),
        el(
          'div',
          {},
          el('textarea', { 'data-action': '', placeholder: 'Action', 'aria-label': 'Step action', value: s.action || '', disabled: readOnly }),
          el('textarea', { 'data-expected': '', placeholder: 'Expected result (checked against the page)', 'aria-label': 'Expected result', value: s.expected || '', disabled: readOnly }),
        ),
        readOnly
          ? el('span')
          : el(
              'div',
              { class: 'tools' },
              stepButton('Move step up', '↑', () => row.previousElementSibling.before(row), { 'data-up': '' }),
              stepButton('Move step down', '↓', () => row.nextElementSibling.after(row), { 'data-down': '' }),
              stepButton('Remove step', '✕', () => row.remove(), { class: 'ghost icon danger' }),
            ),
      );
      return row;
    }
    for (const s of draft.steps || []) stepBox.append(stepRow(s ?? {}));
    renumber();
    const foot = readOnly
      ? [el('span', { class: 'help grow' }, 'Edit shared or parameterized cases in Azure DevOps.'), el('button', { onclick: () => closeDrawer() }, 'Close')]
      : [
          el('button', { class: 'primary', id: 'saveCase', disabled: !tests.editing.isNew, onclick: () => editAction(azure ? () => synchronize('push', formDraft()) : saveCase) }, azure ? 'Review Azure changes' : 'Save'),
          el(
            'button',
            {
              onclick: () => {
                stepBox.append(stepRow({}));
                renumber();
                markDirty();
                stepBox.lastElementChild.querySelector('textarea').focus();
              },
            },
            'Add step',
          ),
          el('span', { class: 'spacer' }),
          tests.editing.file
            ? el(
                'button',
                {
                  onclick: async () => {
                    const name = await promptText('ID of the copy', (id.value.trim() || 'TC') + '-COPY', 'Create copy');
                    if (!name) return;
                    await editAction(() => saveCase(name));
                  },
                },
                'Duplicate',
              )
            : null,
          tests.editing.file
            ? el(
                'button',
                {
                  class: 'danger',
                  onclick: async () => {
                    if (!(await confirmAction(`Delete ${tests.editing.file} and discard any unsaved edits?`, 'Delete'))) return;
                    await editAction(async () => {
                      await api('/api/testcases?' + new URLSearchParams({ dir: tests.editing.dir, file: tests.editing.file }), 'DELETE');
                      await closeDrawer(true);
                      await loadCases();
                      toast('Test case deleted.');
                    });
                  },
                },
                'Delete',
              )
            : null,
        ];
    if (azure && !tests.editing.isNew && !readOnly) foot.push(el('button', { onclick: () => editAction(() => synchronize('pull')) }, 'Import linked copy'));
    if (tests.editing.file && state.activeId) {
      foot.push(el('button', { onclick: () => editAction(() => synchronize('push')) }, 'Publish to Azure'),
        el('button', { onclick: () => editAction(() => synchronize('pull')) }, 'Refresh from Azure'));
    }
    const heading = azure ? 'Azure DevOps case' : tests.editing.isNew ? 'New test case' : 'Edit test case';
    drawer.replaceChildren(
      el('div', { class: 'drawer-head' },
        el('h2', { id: 'caseHeading', class: 'grow', style: 'margin:0' }, heading),
        el('button', { class: 'ghost icon', 'aria-label': 'Close', onclick: () => closeDrawer() }, '✕'),
      ),
      el(
        'div',
        { class: 'drawer-body' },
        el('label', { for: 'caseId', class: 'help' }, 'ID'),
        id,
        azure && draft.url && el('p', { class: 'help' }, draft.url),
        el('label', { for: 'caseTitle', class: 'help', style: 'display:block;margin-top:10px' }, 'Title'),
        title,
        draft.preconditions ? el('div', { class: 'callout info' }, el('strong', {}, 'Preconditions: '), draft.preconditions) : null,
        el('h3', { style: 'margin-top:18px' }, 'Steps'),
        stepBox,
      ),
      el('div', { id: 'caseStatus', role: 'status', class: 'good' }, message),
      el('div', { class: 'drawer-foot' }, ...foot),
    );
    drawer.oninput = markDirty;
    tests.editorDirty = false;
    if (!drawer.open) drawer.showModal();
    (readOnly ? drawer.querySelector('button') : tests.editing.isNew && !azure ? id : title).focus();
  }

  async function editAction(action) {
    const drawer = $('drawer');
    if (drawer.inert) return;
    drawer.inert = true;
    try {
      await action();
    } catch (e) {
      $('caseStatus').className = 'bad';
      $('caseStatus').textContent = e.message;
    } finally {
      drawer.inert = false;
      if (drawer.open && !drawer.contains(document.activeElement)) $('caseTitle').focus();
    }
  }

  async function synchronize(direction, draft) {
    if (!draft && tests.editorDirty) throw new Error('Save or discard your edits before syncing.');
    const saved = await syncCase(tests.editing, state.activeId, direction, draft);
    if (saved) {
      await closeDrawer(true);
      await loadCases();
    }
  }

  function formDraft(copyId) {
    const { draft } = tests.editing;
    return {
      ...draft,
      id: copyId || $('caseId').value.trim(),
      title: $('caseTitle').value.trim(),
      steps: [...$('steps').children].map((row) => ({ action: /** @type {HTMLInputElement} */ (row.querySelector('[data-action]')).value, expected: /** @type {HTMLInputElement} */ (row.querySelector('[data-expected]')).value })),
    };
  }
  async function saveCase(copyId) {
    const { dir, file, draft } = tests.editing;
    const testCase = formDraft(copyId);
    if (!testCase.id) throw new Error('Give the case an ID.');
    const q = new URLSearchParams({ dir });
    if (file && !copyId) q.set('file', file);
    $('caseStatus').className = 'muted';
    $('caseStatus').textContent = 'Saving…';
    const saved = await api('/api/testcases?' + q, 'PUT', { testCase });
    tests.editing = { dir, profileId: state.activeId, file: saved.file, draft: saved.testCase };
    const select = copyId || !file || tests.selected.has(draft.id);
    await loadCases(select ? saved.testCase.id : undefined);
    renderEditor(copyId ? 'Copy saved. You are editing the copy.' : 'Test case saved.');
  }

  setSource(tests.source);

  return { show: autoloadCases, resetDevops, updateRunButton, dirty: () => tests.editorDirty };
}
