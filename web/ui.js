// @ts-check
// The fragment is never sent in HTTP requests. Storage is scoped to this tab and origin, including the port.
// Keep the current tab usable if private browsing blocks storage. A successful
// write permits reloads, while an in-memory sign-in lasts only for this document.
let memoryToken = null;
let memoryOnly = false;
export function uiToken() {
  if (!memoryOnly) {
    try { return sessionStorage.getItem('d365fo.ui'); }
    catch { memoryOnly = true; }
  }
  return memoryToken;
}
export function clearUiToken() {
  memoryToken = null;
  try { sessionStorage.removeItem('d365fo.ui'); }
  catch { memoryOnly = true; }
}
function consumeToken() {
  const token = new URLSearchParams(location.hash.slice(1)).get('token');
  if (!token) return false;
  memoryToken = token;
  try {
    sessionStorage.setItem('d365fo.ui', token);
    memoryOnly = sessionStorage.getItem('d365fo.ui') !== token;
  } catch { memoryOnly = true; }
  history.replaceState(null, '', location.pathname + location.search);
  return true;
}
consumeToken();
window.addEventListener('hashchange', () => {
  if (consumeToken()) window.dispatchEvent(new Event('ui-sign-in'));
});

export async function readLink(path) {
  const { ticket } = await api('/api/read-ticket', 'POST', { path });
  return path + (path.includes('?') ? '&' : '?') + 'ticket=' + ticket;
}

/** @param {string} id @returns {PageElement} */
export const $ = (id) => /** @type {PageElement} */ (document.getElementById(id));
export const el = (tag, props = {}, ...children) => {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (value === undefined || value === null || value === false) continue;
    if (key.startsWith('on')) node.addEventListener(key.slice(2), value);
    else if (key === 'class') node.className = value;
    else if (['value', 'checked', 'disabled', 'hidden', 'open'].includes(key)) node[key] = value;
    else node.setAttribute(key, value === true ? '' : value);
  }
  for (const child of children.flat())
    if (child !== undefined && child !== null && child !== false)
      node.append(child.nodeType ? child : document.createTextNode(String(child)));
  return node;
};
export const store = {
  get: (k, d = '') => {
    try {
      return localStorage.getItem('d365fo.' + k) ?? d;
    } catch {
      return d;
    }
  },
  set: (k, v) => {
    try {
      localStorage.setItem('d365fo.' + k, v);
    } catch {
      /* private mode */
    }
  },
};
export const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
export const duration = (ms) => {
  if (!ms && ms !== 0) return '';
  const s = Math.round(ms / 1000);
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, '0')}s`;
};
/* ---------- Feedback ---------- */

export function toast(message, bad = false) {
  const node = el(
    'div',
    { class: 'toast' + (bad ? ' bad' : ''), role: bad ? 'alert' : 'status' },
    el('p', {}, message),
    el('button', { class: 'ghost icon', 'aria-label': 'Dismiss', onclick: () => node.remove() }, '✕'),
  );
  $('toasts').append(node);
  // Errors stay until dismissed; confirmations go away by themselves.
  if (!bad) setTimeout(() => node.remove(), 4500);
  while ($('toasts').children.length > 4) $('toasts').firstChild.remove();
}
export const fail = (error) => toast(error?.message || String(error), true);

/** Runs `fn` with the button showing a spinner and disabled; errors become a toast. */
export async function busy(button, fn, update = () => {}) {
  if (button?.disabled) return;
  if (button) {
    button.disabled = true;
    button.classList.add('busy');
  }
  try {
    return await fn();
  } catch (e) {
    fail(e);
    return undefined;
  } finally {
    if (button) {
      button.disabled = false;
      button.classList.remove('busy');
      update();
    }
  }
}

function question(message, initial, action) {
  return new Promise((resolve) => {
    const dialog = $('question'),
      input = $('questionInput');
    $('questionText').textContent = message;
    $('questionOk').textContent = action;
    input.hidden = initial === undefined;
    input.value = initial || '';
    dialog.returnValue = 'cancel';
    dialog.addEventListener(
      'close',
      () => {
        const ok = dialog.returnValue === 'ok';
        resolve(initial === undefined ? ok : ok ? input.value.trim() : null);
      },
      { once: true },
    );
    dialog.showModal();
    (input.hidden ? $('questionCancel') : input).focus();
  });
}
$('questionCancel').onclick = () => $('question').close('cancel');
export const confirmAction = (message, action = 'Continue') => question(message, undefined, action);
export const promptText = (message, initial = '', action = 'Continue') => question(message, initial, action);

export async function api(path, method = 'GET', body) {
  let res;
  const token = uiToken();
  try {
    res = await fetch(path, {
      method,
      headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'd365fo-ui', Authorization: 'Bearer ' + token },
      mode: 'same-origin', redirect: 'error',
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch {
    throw new Error('The app could not be reached. Your entries are kept; check that the app is still running.');
  }
  const data = await res.json().catch(() => null);
  if (res.status === 403 && data?.code === 'UI_SIGN_IN_REQUIRED' && token === uiToken()) {
    window.dispatchEvent(new Event('ui-expired'));
  }
  if (!res.ok) throw new Error(data?.error?.message || data?.error || data?.detail || `Request failed (${res.status}).`);
  return data;
}

export function menuAction(e, fn) {
  e.currentTarget.closest('details').open = false;
  Promise.resolve(fn()).catch(fail);
}
document.addEventListener('click', (e) => {
  for (const m of /** @type {NodeListOf<HTMLDetailsElement>} */ (document.querySelectorAll('details.menu[open]'))) if (!m.contains(/** @type {Node} */ (e.target))) m.open = false;
});
