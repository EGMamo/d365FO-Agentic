import { formCaption, type PageInfo } from '../mcp/playwright-response.js';

/** A menu item name in a page URL, with the type prefix F&O accepts for action and output menu items. */
const MENU_ITEM = /^(?:(?:display|action|output):)?[A-Za-z][A-Za-z0-9_]{1,80}$/i;
const DASHBOARD = 'defaultdashboard';

/** What a case or a recording opened. `forms` is absent when the page itself could not be read. */
export interface Opened { menuItems: string[]; forms?: string[] }
/** A form in the page now; `shown: false` when it is there but hidden, such as the list behind an opened record. */
export interface PageForm { name: string; shown: boolean }

/**
 * Read-only browser function: the F&O forms and dialogs in the page, by form name. Every F&O form and dialog root has
 * `data-dyn-form-name`, also those that open without changing the URL. Lookups and column filters are popups, and a
 * form part belongs to the form around it, so neither is listed. Used by the agent, replay-first and the generated tests.
 */
export const FORMS_IN_PAGE = `() => {
  const found = new Map();
  for (const el of Array.from(document.querySelectorAll('[data-dyn-form-name]'))) {
    const name = el.getAttribute('data-dyn-form-name') || '';
    if (!/^[A-Za-z_][A-Za-z0-9_]{0,120}$/.test(name) || /Popup$/.test(el.getAttribute('data-dyn-role') || '')) continue;
    if (el.getAttribute('role') !== 'dialog' && el.parentElement && el.parentElement.closest('[data-dyn-form-name]')) continue;
    const shown = el.getClientRects().length > 0 && getComputedStyle(el).visibility !== 'hidden' && el.getAttribute('aria-hidden') !== 'true';
    found.set(name, found.get(name) || shown);
  }
  return Array.from(found).map(([name, shown]) => ({ name, shown }));
}`;

/** The run-code call that reads the forms, on the configured F&O address only. */
export function readFormsCode(baseUrl: string): string {
  const origin = new URL(withScheme(baseUrl)).origin;
  // Prefix check only: Playwright MCP runs this in a sandbox that may not have URL.
  return `async (page) => (page.url() + '/').startsWith(${JSON.stringify(origin + '/')}) ? page.evaluate(${FORMS_IN_PAGE}) : null`;
}

/** The forms a page returned, or undefined when it returned something else. */
export function readForms(value: unknown): PageForm[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value.filter((f) => typeof f?.name === 'string' && /^[A-Za-z_]\w{0,120}$/.test(f.name)).map((f) => ({ name: f.name, shown: f.shown === true }));
}

/**
 * Which F&O menu items a case opened, read from the page URL (`mi=`) after each browser action. F&O updates the URL
 * however a form was reached, so forms opened by clicking count as well as direct navigation. One tracker follows one
 * browser: a case starts on the page the previous case left, and that page is not credited to it. Forms and dialogs that open without changing the URL are noted by form name.
 */
export class OpenedPages {
  private host?: string;
  private opened: string[] = [];
  private active = false;
  /** The menu item the browser is on now. */
  private current?: string;
  /** The menu item the previous case left open, until this case leaves it. */
  private inherited?: string;
  /** Just added while its page had no title yet: F&O may still answer with the dashboard, if it has no such item. */
  private unconfirmed?: string;

  private forms?: string[];
  private currentForms = new Set<string>();
  private inheritedForms = new Set<string>();

  constructor(baseUrl?: string) {
    this.host = hostOf(baseUrl && withScheme(baseUrl));
  }

  startCase(): void {
    this.opened = [];
    this.inherited = this.current;
    this.unconfirmed = undefined;
    this.forms = undefined;
    this.inheritedForms = new Set(this.currentForms);
    this.active = true;
  }

  /** The case is over: what the clean-up opens or closes is not part of it. */
  stop(): void {
    this.active = false;
  }

  /** Notes the page after a browser action. `navigated`: the action asked for this page by URL. */
  see(page: PageInfo | undefined, navigated = false): void {
    if (!page?.url) return;
    const name = (page.status ?? 200) < 400 ? this.menuItem(page.url) : undefined;
    const key = name?.toLowerCase();
    const onDashboard = formCaption(page.title)?.toLowerCase() === 'dashboard';
    if (page.title) {
      if (onDashboard && this.unconfirmed) this.opened = this.opened.filter((m) => m.toLowerCase() !== this.unconfirmed);
      this.unconfirmed = undefined;
    }
    this.current = key;
    if (navigated) this.inheritedForms.clear();
    if (navigated || key !== this.inherited) this.inherited = undefined;
    if (!name || !key || !this.active || key === this.inherited) return;
    if (onDashboard && key !== DASHBOARD) return;
    if (this.opened.some((m) => m.toLowerCase() === key)) return;
    this.opened.push(name);
    if (!page.title) this.unconfirmed = key;
  }

  /** Notes the forms and dialogs in the page now. */
  seeForms(forms: PageForm[] | undefined): void {
    if (!forms) return;
    this.currentForms = new Set(forms.map((f) => f.name));
    // A form left open by the previous case stays its own until it is gone, also while a dialog hides it.
    for (const name of this.inheritedForms) if (!this.currentForms.has(name)) this.inheritedForms.delete(name);
    if (!this.active) return;
    this.forms ??= [];
    for (const { name, shown } of forms) if (shown && !this.inheritedForms.has(name) && !this.forms.includes(name)) this.forms.push(name);
  }

  /** Each menu item and form once, in the order first opened. */
  list(): Opened {
    return { menuItems: [...this.opened], ...(this.forms ? { forms: [...this.forms] } : {}) };
  }

  private menuItem(url: string): string | undefined {
    if (this.host && hostOf(url) !== this.host) return undefined;
    try {
      const mi = new URL(url).searchParams.get('mi');
      return mi && MENU_ITEM.test(mi) ? mi : undefined;
    } catch {
      return undefined;
    }
  }
}

const withScheme = (url: string): string => (/^[a-z][a-z0-9+.-]*:\/\//i.test(url.trim()) ? url.trim() : `https://${url.trim()}`);

function hostOf(url: string | undefined): string | undefined {
  try {
    return url ? new URL(url.trim()).host : undefined;
  } catch {
    return undefined;
  }
}
