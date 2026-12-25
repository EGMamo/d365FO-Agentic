// @ts-check
import { $, api, busy, confirmAction, el, fail, menuAction, promptText, toast } from './ui.js';

export function createSettingsPage({ state, run, showTab, refreshState, useEnvironment, resetDevops }) {
  /* ---------- Settings: AI connection ---------- */

  const settings = { editing: null, entries: [], aiEntries: [], snapshot: '[]', aiSnapshot: '[]' };

  function values(root) {
    return [.../** @type {NodeListOf<PageElement>} */ ($(root).querySelectorAll('[data-key]'))].map((i) => ({ key: i.dataset.key, value: i.value }));
  }

  // Keep settings without a visible field. Replace newly saved secrets in the form and snapshots
  // with the same mask the server returns on reload, without overwriting newer edits.
  async function saveFields(root, path, previous) {
    const fields = [.../** @type {NodeListOf<PageElement>} */ ($(root).querySelectorAll('[data-key]'))];
    const form = values(root);
    const keys = new Set(form.map((e) => e.key));
    const entries = [...previous.filter((e) => !keys.has(e.key)), ...form];
    const cleared = (await api(path, 'PUT', { entries })).cleared || [];
    fields.forEach((field, i) => {
      if (cleared.includes(form[i].key)) {
        if (field.value === form[i].value) field.value = '';
        form[i].value = '';
        return;
      }
      if (field.type !== 'password' || !form[i].value) return;
      if (field.value === form[i].value) field.value = state.secretMask;
      form[i].value = state.secretMask;
    });
    return { entries: entries.map((e) => (cleared.includes(e.key) ? { ...e, value: '' } : e)), snapshot: JSON.stringify(form), cleared };
  }

  function groupFields(group, map, advanced = false) {
    return state.catalog
      .filter((s) => s.group === group && Boolean(s.advanced) === advanced)
      .map((s) => field(s, map.get(s.key)));
  }
  function field(spec, value, opts = {}) {
    const id = 'f_' + spec.key;
    const props = { id, 'data-key': spec.key };
    if (spec.key === 'LLM_MODEL') props.list = 'modelOptions';
    const labels = spec.key === 'LLM_API_FORMAT'
      ? { '': 'Claude (Anthropic)', openai: 'Local or OpenAI-compatible' }
      : { '': 'Default', 'azure-cli': 'Microsoft account', pat: 'Personal access token' };
    const input = spec.options
      ? el('select', props, spec.options.map((o) => el('option', { value: o }, labels[o] || o)))
      : el('input', {
          ...props,
          type: spec.secret ? 'password' : spec.type === 'url' ? 'url' : 'text',
          placeholder: spec.placeholder || '',
          autocomplete: spec.secret ? 'new-password' : 'off',
          spellcheck: 'false',
        });
    input.value = value || '';
    return el(
      'div',
      { class: 'field' + (opts.stack ? ' stack' : '') },
      el('label', { for: id }, spec.label),
      input,
      spec.help ? el('small', { class: 'help' }, spec.help) : null,
    );
  }
  const spec = (key) => state.catalog.find((s) => s.key === key) || { key, label: key };

  async function loadAi() {
    const { entries } = await api('/api/ai');
    settings.aiEntries = entries;
    const map = new Map(entries.map((e) => [e.key, e.value]));
    const box = $('aiFields');
    box.replaceChildren(
      ...groupFields('AI model', map),
      el(
        'details',
        { class: 'section' },
        el('summary', {}, 'Advanced connection settings'),
        ...groupFields('AI model', map, true),
      ),
    );
    settings.aiSnapshot = JSON.stringify(values('aiFields'));
    renderAiBadge();
    updateDirty();
    if ($('f_LLM_API_FORMAT')?.value === 'openai' && $('f_ANTHROPIC_BASE_URL')?.value.trim()) {
      discoverModels(true).catch(() => {});
    }
  }
  function renderAiBadge() {
    const needsUrl = $('f_LLM_API_FORMAT')?.value === 'openai' && !$('f_ANTHROPIC_BASE_URL')?.value.trim();
    $('aiBadge').replaceChildren(
      el('span', { class: 'dot ' + (state.aiConfigured ? 'good' : 'warn') }),
      el('span', { class: 'muted' }, needsUrl ? 'Needs an API URL' : state.aiConfigured ? 'Configured' : 'Needs an API key'),
    );
  }

  /* Asks the endpoint which models it serves, and offers them on the model field. */
  async function discoverModels(quiet = false) {
    const status = $('aiStatus');
    if (!quiet) {
      status.textContent = 'Looking for models…';
      status.className = 'muted';
    }
    const entries = values('aiFields');
    const r = await api('/api/ai/models', 'POST', { entries });
    if (JSON.stringify(entries) !== JSON.stringify(values('aiFields'))) return;
    const models = Array.isArray(r.models) ? r.models : [];
    $('modelOptions').replaceChildren(...models.map((m) => el('option', { value: m })));
    const input = $('f_LLM_MODEL');
    if (!quiet && input && models.length && !input.value.trim()) input.value = models[0];
    renderAiBadge();
    updateDirty();
    if (!quiet) {
      status.textContent = models.length ? `${r.detail}: ${models.slice(0, 6).join(', ')}${models.length > 6 ? ', …' : ''}` : r.detail;
      status.className = r.reachable && r.authorized && models.length ? 'good' : 'bad';
    }
    return models;
  }
  async function saveAi() {
    const saved = await saveFields('aiFields', '/api/ai', settings.aiEntries);
    settings.aiEntries = saved.entries;
    settings.aiSnapshot = saved.snapshot;
    await refreshState();
    renderAiBadge();
    updateDirty();
    $('aiStatus').textContent = '';
    toast('AI connection saved.');
  }
  $('aiForm').onsubmit = (e) => {
    e.preventDefault();
    busy($('saveAi'), async () => {
      await saveAi();
      if ($('f_LLM_API_FORMAT')?.value === 'openai') await discoverModels(true).catch(() => {});
    }, updateDirty);
  };
  $('discoverModels').onclick = () =>
    busy($('discoverModels'), async () => {
      await discoverModels();
    });
  $('checkAi').onclick = () =>
    busy($('checkAi'), async () => {
      if (!$('aiForm').reportValidity()) return;
      if (aiDirty()) await saveAi();
      $('aiStatus').textContent = 'Testing…';
      $('aiStatus').className = 'muted';
      const r = await api('/api/ai/check', 'POST');
      if (aiDirty()) return;
      $('aiStatus').textContent = r.detail;
      $('aiStatus').className = r.ok ? 'good' : 'bad';
    });

  const aiDirty = () => JSON.stringify(values('aiFields')) !== settings.aiSnapshot;
  const profileDirty = () => settings.editing && JSON.stringify(values('profileFields')) !== settings.snapshot;
  function updateDirty() {
    $('saveAi').disabled = !aiDirty() || $('saveAi').classList.contains('busy');
    $('saveProfile').disabled = !profileDirty() || $('saveProfile').classList.contains('busy');
  }
  $('aiForm').oninput = () => {
    $('aiStatus').textContent = '';
    renderAiBadge();
    updateDirty();
  };
  $('profileForm').oninput = () => {
    $('profileStatus').textContent = profileDirty() ? 'Unsaved changes' : '';
    updateDirty();
  };
  function dirty() {
    return aiDirty() || profileDirty();
  }

  /* ---------- Settings: environment cards ---------- */

  const SIGN_IN = { session: 'Browser session (MFA)', password: 'Username and password', none: 'Sign-in not set' };

  function renderEnvGrid() {
    const cards = state.profiles.map((p) => {
      const check = p.check
        ? el(
            'span',
            { class: 'chip ' + (p.check.ok ? 'good' : 'bad'), title: 'Last checked ' + new Date(p.check.at).toLocaleString() },
            p.check.ok ? 'Setup OK' : 'Setup needs attention',
          )
        : el('span', { class: 'chip' }, 'Not checked');
      return el(
        'div',
        { class: 'env-card' + (p.active ? ' active' : '') + (settings.editing === p.name ? ' editing' : '') },
        el('div', { class: 'row tight' }, el('span', { class: 'name grow', title: p.name }, p.name), p.active ? el('span', { class: 'chip accent' }, 'In use') : null),
        el('div', { class: 'host', title: p.host }, p.host || 'No F&O address yet'),
        el(
          'div',
          { class: 'facts' },
          p.company ? el('span', { class: 'chip' }, p.company) : null,
          p.type ? el('span', { class: 'chip' + (p.type === 'production' ? ' bad' : '') }, p.type) : null,
          el('span', { class: 'chip' + (p.signIn === 'none' ? ' warn' : '') }, SIGN_IN[p.signIn] || SIGN_IN.none),
          p.devops ? el('span', { class: 'chip' }, 'Azure DevOps') : null,
          check,
        ),
        el(
          'div',
          { class: 'card-actions' },
          p.active
            ? null
            : el('button', { class: 'primary', 'data-use': p.name, onclick: (e) => busy(e.currentTarget, () => useEnvironment(p.name)), disabled: run.current?.status === 'running' }, 'Use'),
          el('button', { 'data-edit': p.name, onclick: () => openEditor(p.name).catch(fail) }, 'Edit'),
          el(
            'button',
            {
              'data-check': p.name,
              onclick: (e) =>
                busy(e.currentTarget, async () => {
                  const r = await api('/api/profiles/' + encodeURIComponent(p.name) + '/check', 'POST');
                  await refreshState();
                  renderEnvGrid();
                  if (r.exitCode === 0) toast(`${p.name}: setup is OK.`);
                  else {
                    await openEditor(p.name);
                    $('setupOutput').textContent = r.output || 'No output.';
                    toast(`${p.name}: setup needs attention. See the details below.`, true);
                  }
                }),
            },
            'Check',
          ),
          el('span', { class: 'spacer' }),
          el(
            'details',
            { class: 'menu' },
            el('summary', { 'aria-label': 'More actions for ' + p.name, title: 'More' }, '⋯'),
            el(
              'div',
              {},
              el('button', { onclick: (e) => menuAction(e, () => renameEnvironment(p.name)) }, 'Rename'),
              el('button', { onclick: (e) => menuAction(e, () => duplicateEnvironment(p.name)) }, 'Duplicate'),
              el('button', { class: 'danger', onclick: (e) => menuAction(e, () => deleteEnvironment(p.name)) }, 'Delete'),
            ),
          ),
        ),
      );
    });
    cards.push(
      el(
        'button',
        { class: 'env-card add', id: 'addEnvironment', onclick: () => openWizard() },
        el('span', { style: 'font-size:22px' }, '+'),
        'Add environment',
      ),
    );
    $('envGrid').replaceChildren(...cards);
  }
  async function renameEnvironment(name) {
    const to = await promptText('New name for ' + name, name);
    if (!to || to === name) return;
    await api('/api/profiles/' + encodeURIComponent(name), 'PATCH', { name: to });
    if (settings.editing === name) settings.editing = to;
    await refreshState();
    renderEnvGrid();
    if (settings.editing === to) $('editorTitle').textContent = to;
    toast(`Renamed to ${to}.`);
  }
  async function duplicateEnvironment(name) {
    const to = await promptText('Name of the copy', name + ' copy');
    if (!to) return;
    await api('/api/profiles', 'POST', { name: to, copyFrom: name });
    await refreshState();
    renderEnvGrid();
    await openEditor(to);
    toast(`Created ${to}.`);
  }
  async function deleteEnvironment(name) {
    if (!(await confirmAction(`Delete the environment "${name}"? Its saved settings are removed; its earlier results stay.`))) return;
    await api('/api/profiles/' + encodeURIComponent(name), 'DELETE');
    if (settings.editing === name) closeEditor(true);
    await refreshState();
    renderEnvGrid();
    toast(`Deleted ${name}.`);
  }

  /* ---------- Settings: environment editor ---------- */

  function signInMethod(map) {
    return map.get('D365_STORAGE_STATE') ? 'session' : 'password';
  }
  function signInChoice(name, method, onChange) {
    const option = (value, title, help) =>
      el(
        'label',
        { class: 'choice' },
        el('input', { type: 'radio', name, value, checked: method === value, onchange: () => onChange(value) }),
        el('span', {}, el('strong', {}, title), el('br'), el('span', { class: 'help' }, help)),
      );
    return el(
      'div',
      { role: 'radiogroup', 'aria-label': 'Sign-in method' },
      option('session', 'Sign in with a browser', 'Recommended, and required with MFA. You sign in once; the session is saved for runs.'),
      option('password', 'Username and password', 'A test account without MFA.'),
    );
  }

  async function openEditor(name) {
    if (profileDirty()) {
      if (settings.editing === name) return $('envEditor').scrollIntoView({ block: 'start' });
      if (!(await confirmAction('Discard the unsaved environment changes?', 'Discard'))) return;
    }
    const profile = await api('/api/profiles/' + encodeURIComponent(name));
    settings.editing = profile.name;
    settings.entries = profile.entries;
    const map = new Map(profile.entries.map((e) => [e.key, e.value]));
    let method = signInMethod(map);
    const box = $('profileFields');
    const pw = el('div', {}, field(spec('D365_USERNAME'), map.get('D365_USERNAME')), field(spec('D365_PASSWORD'), map.get('D365_PASSWORD')));
    const session = el(
      'div',
      {},
      field({ ...spec('D365_STORAGE_STATE'), help: 'Filled in when you sign in with the button below.' }, map.get('D365_STORAGE_STATE')),
      el(
        'div',
        { class: 'field' },
        el('span'),
        el(
          'div',
          { class: 'row' },
          el('button', { type: 'button', id: 'sessionLogin', onclick: (e) => busy(e.currentTarget, () => browserSignIn(settings.editing)) }, 'Sign in with browser…'),
          el('span', { class: 'help' }, 'A browser opens; sign in, wait for the dashboard, then close it.'),
        ),
      ),
      el(
        'div',
        { class: 'field' },
        el('span'),
        el(
          'div',
          { class: 'row' },
          el('button', { type: 'button', id: 'dataLogin', onclick: (e) => busy(e.currentTarget, () => profileCommand('d365-data-login')) }, 'Sign in for data access…'),
          el('span', { class: 'help' }, 'Optional, once: lets the agent read F&O data (read only) to check prerequisites. MFA is fine.'),
        ),
      ),
    );
    const show = () => {
      pw.hidden = method !== 'password';
      session.hidden = method !== 'session';
    };
    box.replaceChildren(
      el('h3', {}, 'Dynamics 365 F&O'),
      field(spec('D365_BASE_URL'), map.get('D365_BASE_URL')),
      field(spec('D365_COMPANY'), map.get('D365_COMPANY')),
      el('h3', { style: 'margin-top:16px' }, 'Sign-in'),
      signInChoice('signInMethod', method, (m) => {
        method = m;
        if (m === 'password') {
          const ss = $('f_D365_STORAGE_STATE');
          if (ss) ss.value = '';
        }
        show();
        updateDirty();
      }),
      pw,
      session,
      el(
        'details',
        { class: 'section', open: Boolean(map.get('AZDO_ORG_URL')) },
        el('summary', {}, 'Azure DevOps (optional)'),
        ...groupFields('Azure DevOps', map),
        el(
          'div',
          { class: 'field' },
          el('span'),
          el('div', {}, el('button', { type: 'button', id: 'devopsLogin', onclick: (e) => busy(e.currentTarget, () => profileCommand('devops-login')) }, 'Sign in with Microsoft…')),
        ),
        el('details', { class: 'section' }, el('summary', {}, 'Advanced'), ...groupFields('Azure DevOps', map, true)),
      ),
      el('details', { class: 'section' }, el('summary', {}, 'Advanced'), ...groupFields('Dynamics 365 F&O', map, true)),
    );
    show();
    $('editorTitle').textContent = profile.name;
    $('envEditor').hidden = false;
    $('setupOutput').textContent = '';
    $('profileStatus').textContent = '';
    settings.snapshot = JSON.stringify(values('profileFields'));
    updateDirty();
    renderEnvGrid();
    $('envEditor').scrollIntoView({ behavior: 'smooth', block: 'start' });
  }
  async function closeEditor(force = false) {
    if (!force && profileDirty() && !(await confirmAction('Discard the unsaved environment changes?', 'Discard'))) return;
    settings.editing = null;
    $('envEditor').hidden = true;
    $('profileFields').replaceChildren();
    renderEnvGrid();
  }
  $('closeEditor').onclick = () => closeEditor().catch(fail);

  async function saveProfile() {
    if (!settings.editing) throw new Error('Choose an environment first.');
    const name = settings.editing;
    let cleared = [];
    try {
      const saved = await saveFields('profileFields', '/api/profiles/' + encodeURIComponent(name), settings.entries);
      if (settings.editing !== name) return;
      settings.entries = saved.entries;
      settings.snapshot = saved.snapshot;
      cleared = saved.cleared;
    } catch (e) {
      if (settings.editing === name) $('profileStatus').textContent = 'Not saved';
      throw e;
    }
    updateDirty();
    $('profileStatus').textContent = profileDirty() ? 'Unsaved changes' : 'Saved';
    await refreshState().catch(() => undefined);
    if (state.active === name) resetDevops();
    renderEnvGrid();
    if (cleared.length) toast(`Environment saved. The address changed, so set ${cleared.map((key) => spec(key).label).join(' and ')} again for the new one.`, true);
    else toast('Environment saved.');
  }
  const saveProfileIfDirty = async () => {
    if (profileDirty()) await saveProfile();
  };
  $('profileForm').onsubmit = (e) => {
    e.preventDefault();
    busy($('saveProfile'), saveProfile, updateDirty);
  };

  async function profileCommand(command) {
    const name = settings.editing;
    if (!name) throw new Error('Choose an environment first.');
    await saveProfileIfDirty();
    if (settings.editing !== name) return;
    $('setupOutput').textContent = command === 'check' ? 'Checking…' : 'Finish the Microsoft sign-in in your browser…';
    const r = await api('/api/profiles/' + encodeURIComponent(name) + '/' + command, 'POST');
    if (settings.editing === name) $('setupOutput').textContent = r.output || 'No output.';
    if (command === 'check') {
      await refreshState();
      renderEnvGrid();
    }
    if (r.exitCode !== 0) toast(command === 'check' ? 'The setup needs attention; see the details.' : 'Sign-in did not finish; see the details.', true);
    else toast(command === 'check' ? 'Setup is OK.' : 'Signed in.');
    return r;
  }
  $('checkSetup').onclick = () => busy($('checkSetup'), () => profileCommand('check'));

  async function browserSignIn(name) {
    await saveProfileIfDirty();
    if (settings.editing !== name) return;
    toast('A browser window opens. Sign in, wait for the F&O dashboard, then close the window.');
    const r = await api('/api/profiles/' + encodeURIComponent(name) + '/session-login', 'POST');
    if (!r.saved) {
      if (settings.editing === name) $('setupOutput').textContent = r.output || 'No output.';
      throw new Error('No session was saved. Sign in and wait for the dashboard before closing the browser.');
    }
    if (settings.editing === name) {
      const ss = $('f_D365_STORAGE_STATE');
      const snapshot = JSON.parse(settings.snapshot);
      const session = snapshot.find((e) => e.key === 'D365_STORAGE_STATE');
      // Only the session was saved. Preserve any edits made during the sign-in.
      if (ss.value === session.value && /** @type {HTMLInputElement} */ ($('profileFields').querySelector('[name=signInMethod]:checked')).value === 'session') ss.value = r.saved;
      session.value = r.saved;
      settings.snapshot = JSON.stringify(snapshot);
      settings.entries = settings.entries.filter((e) => e.key !== 'D365_STORAGE_STATE').concat({ key: 'D365_STORAGE_STATE', value: r.saved });
      updateDirty();
    }
    await refreshState();
    renderEnvGrid();
    toast('Signed in; the session is saved for runs.');
    return r;
  }

  /* ---------- Settings: new-environment wizard ---------- */

  const wizard = { step: 0, steps: [], data: {}, created: null, working: false };

  function openWizard() {
    if (wizard.working) return $('wizard').showModal();
    wizard.step = 0;
    wizard.steps = ['address', 'signin', 'company'];
    if (!state.aiConfigured && !aiDirty()) wizard.steps.push('ai');
    wizard.steps.push('check');
    wizard.data = { name: '', url: '', method: 'session', username: '', password: '', company: '', apiKey: '' };
    wizard.created = null;
    $('wizard').showModal();
    renderWizard();
  }
  function wizardInput(key, props = {}) {
    return el('input', {
      id: 'w_' + key,
      value: wizard.data[key] || '',
      oninput: (e) => (wizard.data[key] = e.target.value),
      autocomplete: props.type === 'password' ? 'new-password' : 'off',
      spellcheck: 'false',
      style: 'width:100%',
      ...props,
    });
  }
  function renderWizard() {
    const { steps } = wizard;
    const step = steps[wizard.step];
    $('wizardError').textContent = '';
    $('wizardProgress').textContent = `Step ${wizard.step + 1} of ${steps.length}`;
    $('wizardSteps').replaceChildren(...steps.map((_, i) => el('span', { class: i <= wizard.step ? 'done' : '' })));
    const page = $('wizardPage');
    const label = (forId, text) => el('label', { for: forId, style: 'display:block;font-weight:500;margin:12px 0 4px' }, text);
    if (step === 'address') {
      page.replaceChildren(
        el('p', { class: 'muted' }, 'Which F&O sandbox should the tests run against?'),
        label('w_url', 'F&O address'),
        wizardInput('url', { type: 'url', placeholder: 'https://contoso.sandbox.operations.dynamics.com' }),
        label('w_name', 'Name'),
        wizardInput('name', { placeholder: 'For example UAT or Test' }),
        el('p', { class: 'help' }, 'Use a sandbox. The runner blocks production environments.'),
      );
      $('w_url').addEventListener('change', () => {
        if (wizard.data.name) return;
        try {
          const host = new URL(wizard.data.url).host.split('.')[0];
          wizard.data.name = host;
          $('w_name').value = host;
        } catch {
          /* not a URL yet */
        }
      });
    } else if (step === 'signin') {
      const creds = el(
        'div',
        { hidden: wizard.data.method !== 'password' },
        label('w_username', 'Username'),
        wizardInput('username', { placeholder: 'test.user@contoso.com' }),
        label('w_password', 'Password'),
        wizardInput('password', { type: 'password' }),
      );
      page.replaceChildren(
        el('p', { class: 'muted' }, 'How should runs sign in to F&O?'),
        signInChoice('wizardMethod', wizard.data.method, (m) => {
          wizard.data.method = m;
          creds.hidden = m !== 'password';
        }),
        creds,
      );
    } else if (step === 'company') {
      page.replaceChildren(
        el('p', { class: 'muted' }, 'Which legal entity do the cases use? Cases can still name their own.'),
        label('w_company', 'Legal entity'),
        wizardInput('company', { placeholder: 'USMF' }),
        el('p', { class: 'help' }, 'Azure DevOps and other options can be added later with Edit.'),
      );
    } else if (step === 'ai') {
      page.replaceChildren(
        el('p', { class: 'muted' }, 'Chat and Tests share one AI connection.'),
        label('w_apiKey', 'Claude API key (optional now)'),
        wizardInput('apiKey', { type: 'password', placeholder: 'sk-ant-…' }),
        el('p', { class: 'help' }, 'Using a local model or company gateway? Leave this blank and connect in Settings after saving your environment.'),
      );
      $('w_apiKey').addEventListener('input', wizardButton);
    } else {
      page.replaceChildren(el('p', {}, el('span', { class: 'spinner' }), ' Setting up your environment…'), el('pre', { id: 'wizardOutput', role: 'status' }));
    }
    $('wizardBack').hidden = wizard.step === 0 || step === 'check';
    $('wizardNext').disabled = step === 'check';
    $('wizardCancel').textContent = step === 'check' ? 'Hide' : 'Cancel';
    wizardButton();
    page.querySelector('input')?.focus();
    if (step === 'check') {
      wizard.working = true;
      finishWizard().catch((e) => wizardDone(false, e.message));
    }
  }
  function wizardButton() {
    const next = wizard.steps[wizard.step + 1];
    const canCheck = state.aiConfigured || wizard.data.apiKey.trim();
    $('wizardNext').textContent = !next ? 'Working…' : next !== 'check' ? 'Next' : canCheck ? 'Save and check' : 'Save environment';
  }
  function wizardValidate(step) {
    const d = wizard.data;
    if (step === 'address') {
      try {
        const u = new URL(d.url.trim());
        if (u.protocol !== 'https:') return ['url', 'Use an F&O address starting with https://.'];
        if (u.username || u.password) return ['url', 'Remove sign-in details from the address. You can enter them on the next step.'];
      } catch {
        return ['url', 'Enter the full HTTPS address of your F&O sandbox.'];
      }
      if (!d.name.trim()) return ['name', 'Give the environment a name.'];
      if (state.profiles.some((p) => p.name.toLowerCase() === d.name.trim().toLowerCase())) return ['name', `An environment named ${d.name.trim()} already exists.`];
    }
    if (step === 'signin' && d.method === 'password') {
      if (!d.username.trim()) return ['username', 'Enter the username or choose browser sign-in.'];
      if (!d.password) return ['password', 'Enter the password or choose browser sign-in.'];
    }
  }
  async function finishWizard() {
    const d = wizard.data;
    const out = (text) => {
      const pre = $('wizardOutput');
      if (pre) pre.textContent = text;
    };
    if (!wizard.created) {
      const entries = [
        { key: 'D365_BASE_URL', value: d.url.trim() },
        ...(d.company.trim() ? [{ key: 'D365_COMPANY', value: d.company.trim() }] : []),
        ...(d.method === 'password'
          ? [
              { key: 'D365_USERNAME', value: d.username.trim() },
              { key: 'D365_PASSWORD', value: d.password },
            ]
          : []),
      ];
      await api('/api/profiles', 'POST', { name: d.name.trim(), entries });
      wizard.created = d.name.trim();
      d.password = '';
    }
    if (d.apiKey.trim()) {
      const ai = (await api('/api/ai')).entries.filter((e) => e.key !== 'ANTHROPIC_API_KEY');
      await api('/api/ai', 'PUT', { entries: [...ai, { key: 'ANTHROPIC_API_KEY', value: d.apiKey.trim() }] });
      d.apiKey = '';
      await loadAi();
    }
    if (run.current?.status !== 'running') await api('/api/active', 'POST', { name: wizard.created });
    await refreshState();
    renderAiBadge();
    renderEnvGrid();
    if (d.method === 'session') {
      out('A browser window opens. Sign in to F&O (MFA included), wait for the dashboard, then close the window.');
      const r = await api('/api/profiles/' + encodeURIComponent(wizard.created) + '/session-login', 'POST');
      if (!r.saved) return wizardDone(false, (r.output || '') + '\n\nNo session was saved. Use Edit → Sign in with browser to try again.');
    }
    if (!state.aiConfigured) return wizardDone(false, 'Connect your model in Settings, then choose Check on the environment card.', true);
    out('Checking the setup…');
    const r = await api('/api/profiles/' + encodeURIComponent(wizard.created) + '/check', 'POST');
    wizardDone(r.exitCode === 0, r.output || 'No output.');
  }
  function wizardDone(ok, output, needsAi = false) {
    wizard.working = false;
    wizard.result = { ok, needsAi };
    const saved = wizard.created;
    const message = ok ? `${saved} passed the setup check.` : needsAi ? `${saved} is saved. Set up AI to run tests.` :
      saved ? `${saved} was saved, but the setup needs attention.` : 'The environment could not be saved.';
    if (!$('wizard').open) {
      toast(message, !ok);
      wizard.data = {};
    }
    $('wizardPage').replaceChildren(
      el('div', { class: 'callout ' + (ok ? 'good' : needsAi ? 'info' : ''), role: 'status' }, message),
      el('details', { class: 'section', open: !ok }, el('summary', {}, 'Check details'), el('pre', {}, output)),
    );
    $('wizardNext').disabled = false;
    $('wizardNext').textContent = ok ? 'Go to Tests' : needsAi ? 'Set up AI' : saved ? 'Edit environment' : 'Review details';
    $('wizardCancel').textContent = 'Close';
    refreshState()
      .then(renderEnvGrid)
      .catch(() => undefined);
  }
  $('wizardNext').onclick = () => {
    const step = wizard.steps[wizard.step];
    if (step === 'check') {
      if (!wizard.created) {
        wizard.step = 0;
        return renderWizard();
      }
      $('wizard').close();
      if (wizard.result.needsAi) $('f_LLM_API_FORMAT').focus();
      else if (wizard.result.ok) showTab('cases');
      else openEditor(wizard.created).catch(fail);
      return;
    }
    const problem = wizardValidate(step);
    if (problem) {
      const [key, message] = problem;
      const field = $('w_' + key);
      $('wizardError').textContent = message;
      field.setAttribute('aria-invalid', 'true');
      field.setAttribute('aria-describedby', 'wizardError');
      field.focus();
      return;
    }
    wizard.step++;
    renderWizard();
  };
  $('wizardBack').onclick = () => {
    wizard.step = Math.max(0, wizard.step - 1);
    renderWizard();
  };
  $('wizardCancel').onclick = () => $('wizard').close();
  $('wizard').onclose = () => {
    if (wizard.working) return;
    wizard.data = {};
    $('wizardPage').replaceChildren();
  };
  $('wizardPage').oninput = () => {
    $('wizardError').textContent = '';
    const invalid = $('wizardPage').querySelector('[aria-invalid]');
    invalid?.removeAttribute('aria-invalid');
    invalid?.removeAttribute('aria-describedby');
  };
  $('wizardPage').addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && /** @type {HTMLElement} */ (e.target).tagName === 'INPUT') {
      e.preventDefault();
      $('wizardNext').click();
    }
  });

  async function refresh() {
    renderEnvGrid();
    if (!aiDirty()) await loadAi();
    if (settings.editing && !profileDirty()) await openEditor(settings.editing).catch(fail);
  }

  return { dirty, openWizard, refresh, show: renderEnvGrid };
}
