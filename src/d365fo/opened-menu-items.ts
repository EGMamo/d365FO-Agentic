import { formCaption, type PageInfo } from '../mcp/playwright-response.js';

/** A menu item name in a page URL, with the type prefix F&O accepts for action and output menu items. */
const MENU_ITEM = /^(?:(?:display|action|output):)?[A-Za-z][A-Za-z0-9_]{1,80}$/i;
const DASHBOARD = 'defaultdashboard';

/**
 * Which F&O menu items a case opened, read from the page URL (`mi=`) after each browser action. F&O updates the URL
 * however a form was reached, so forms opened by clicking count as well as direct navigation. One tracker follows one
 * browser: a case starts on the page the previous case left, and that page is not credited to it.
 */
export class OpenedMenuItems {
  private host?: string;
  private opened: string[] = [];
  private active = false;
  /** The menu item the browser is on now. */
  private current?: string;
  /** The menu item the previous case left open, until this case leaves it. */
  private inherited?: string;
  /** Just added while its page had no title yet: F&O may still answer with the dashboard, if it has no such item. */
  private unconfirmed?: string;

  constructor(baseUrl?: string) {
    this.host = hostOf(baseUrl && !/^[a-z][a-z0-9+.-]*:\/\//i.test(baseUrl.trim()) ? `https://${baseUrl.trim()}` : baseUrl);
  }

  startCase(): void {
    this.opened = [];
    this.inherited = this.current;
    this.unconfirmed = undefined;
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
    if (navigated || key !== this.inherited) this.inherited = undefined;
    if (!name || !key || !this.active || key === this.inherited) return;
    if (onDashboard && key !== DASHBOARD) return;
    if (this.opened.some((m) => m.toLowerCase() === key)) return;
    this.opened.push(name);
    if (!page.title) this.unconfirmed = key;
  }

  /** Each menu item once, in the order first opened. */
  list(): string[] {
    return [...this.opened];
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

function hostOf(url: string | undefined): string | undefined {
  try {
    return url ? new URL(url.trim()).host : undefined;
  } catch {
    return undefined;
  }
}
