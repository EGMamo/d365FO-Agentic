// @ts-check
import { $, api, el, promptText, toast } from './ui.js';

const replacedNote = (id) => 'This file was deleted and recreated outside the app, so it is no longer linked to Azure case #' + id + '.';

function compare(view, action) {
  const version = (label, data) => el('section', {}, el('h3', {}, label),
    data ? [el('strong', {}, data.title), el('ol', {}, data.steps.map(s =>
      el('li', {}, s.action, s.expected && el('div', { class: 'muted' }, 'Expected · ' + s.expected))))] : 'New case');
  return new Promise(resolve => {
    const dialog = el('dialog', { class: 'sync-preview', 'aria-label': 'Review case changes' },
      el('h2', {}, 'Review case changes'),
      el('p', {}, view.destination, ' · Plan ', view.plan, ' · Suite ', view.suite,
        view.id ? ' · #' + view.id + ' · Revision ' + view.rev : ''),
      el('p', { class: 'chip' }, view.status),
      view.replaced ? el('p', { class: 'help' }, replacedNote(view.replaced)) : null,
      el('p', {}, view.pull ? 'Save the Azure title and steps in ' + view.dir + (view.file ? '/' + view.file : '') :
        'Only the title and steps will be written to Azure DevOps.'),
      el('div', { class: 'versions' },
        version(view.pull ? 'Current local file' : 'Current Azure case', view.pull ? view.local : view.azure),
        version(view.pull ? 'From Azure' : 'Proposed changes', view.proposed)),
      el('form', { method: 'dialog', class: 'row' },
        el('button', { value: 'cancel', autofocus: true }, 'Cancel'),
        el('button', { value: 'apply', class: 'primary' }, action)));
    document.body.append(dialog);
    dialog.addEventListener('close', () => { dialog.remove(); resolve(dialog.returnValue === 'apply'); }, { once: true });
    dialog.showModal();
  });
}

export async function syncCase(edit, profileId, direction, draft) {
  if (!profileId || profileId !== edit.profileId) throw new Error('Choose an environment and reopen this case.');
  const pull = direction === 'pull';
  const body = { profileId, direction, file: edit.file, dir: edit.dir, draft };
  if (edit.remote) {
    Object.assign(body, edit.target, { id: edit.draft.id, rev: edit.draft.rev });
    if (pull) {
      body.dir = await promptText('Local folder for this linked case', $('caseDir').value, 'Review import');
      if (!body.dir) return;
    }
  }
  const send = () => api('/api/devops/sync', 'POST', body);
  let view = await send();
  if (view.needsTarget) {
    if (pull) throw new Error((view.replaced ? replacedNote(view.replaced) + ' ' : '') + 'This file has no Azure link. Publish it first or import a case from an Azure suite.');
    if (view.replaced) toast(replacedNote(view.replaced) + ' Publishing creates a new Azure case.');
    body.plan = await promptText('Destination test plan ID', $('plan').value);
    if (!body.plan) return;
    body.suite = await promptText('Static suite ID', $('suite').value);
    if (!body.suite) return;
    view = await send();
  }
  const action = pull ? edit.file ? 'Replace local steps and title' : 'Import linked copy'
    : view.id ? 'Update Azure case' : 'Create Azure case';
  if (!(await compare(view, action))) return;
  body.token = view.token;
  const saved = await send();
  toast(pull ? 'Saved ' + saved.file : 'Saved Azure case #' + saved.id);
  return saved;
}
