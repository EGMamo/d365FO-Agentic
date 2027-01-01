import type { AppConfig } from '../config/index.js';
import { checkNavigation, hostOf, isSignInHost, offSiteHost } from '../d365fo/environment.js';
import { OpenedPages, readForms, readFormsCode } from '../d365fo/opened-pages.js';
import { foreignSignIn, sentToSignIn, type SignInState } from '../d365fo/sign-in.js';
import type { McpTools } from '../mcp/manager.js';
import { DestructiveGuard } from './destructive.js';
import { pageInfo, pageUrls, responseText, resultJson } from '../mcp/playwright-response.js';

/** Reading the form names is quick; a page that does not answer must not hold the case. */
const READ_FORMS_TIMEOUT_MS = 10_000;
const MAX_READ_FAILURES = 3;

type ToolResult = { content: unknown; isError: boolean };

/** Browser tools that still run while the browser is on another host: the ways back, and looking where it is. */
const OFF_SITE_TOOLS = new Set(['browser_navigate', 'browser_navigate_back', 'browser_tabs', 'browser_snapshot', 'browser_wait_for', 'browser_close', 'browser_start_tracing', 'browser_stop_tracing']);

/** Tools that can open another page than the one `browser_navigate` ended on. */
const MOVES_THE_PAGE = /click|type|fill|drag|drop|press|handle_dialog|select_option|evaluate|navigate_back|tabs/i;

export class ToolDispatcher {
  /** A browser call was made since the forms in the page were last read. */
  private company?: string;
  private pendingModal?: string;
  get refusalReason(): string {
    if (this.offSite === 'another legal entity') return 'the browser is outside the approved legal entity ' + this.company;
    if (this.offSite === 'unverified browser location') return 'the browser location could not be verified for ' + this.company;
    return "the browser is on '" + this.offSite + "', which this run may not use";
  }

  private formsUnread = false;
  private readFailures = 0;
  /**
   * `runCodeTool` names the browser's trusted run-code tool, used to ask the browser itself for its address. `opened`
   * is told the page every browser call ends on, so no caller has to report it.
   */
  constructor(private cfg: AppConfig, private mcp: McpTools, private runCodeTool: () => string | undefined = () => undefined, readonly opened = new OpenedPages(cfg.D365_BASE_URL)) {}
  /** The page the browser was last seen on, when this run may not work there: its host, and why for a sign-in page. */
  offSite?: string;
  /** The refused page is a sign-in F&O itself asked for, so the session is not accepted. Only says something while `offSite` is set. */
  needsSignIn = false;
  private signIn: SignInState = { approved: false, arrived: false };
  /** What the page's own words say about the controls the AI wants to use. It sees every browser result. */
  readonly destructive = new DestructiveGuard();
  metrics = { browserMs: 0, lookupMs: 0, snapshots: 0, actions: 0, repeated: 0, held: 0 };

  /**
   * Runs a tool call. For the browser it also checks where the page is: a click or a redirect can leave F&O without a
   * navigation the guardrails saw. A result from a host this run may not work on is withheld, and nothing more is done
   * there until the browser is back.
   */
  async call(server: string, tool: string, args: Record<string, unknown>, timeoutMs?: number, signal?: AbortSignal): Promise<ToolResult> {
    if (this.cfg.AGENT_DRY_RUN && server === 'playwright' && isMutatingBrowserTool(tool)) {
      return { isError: true, content: 'Action skipped during diagnostics.' };
    }
    if (server !== 'playwright' || tool === 'browser_start_tracing' || tool === 'browser_stop_tracing') return this.send(server, tool, args, timeoutMs, signal);
    const verify = Boolean(this.mcp.liveBrowser && this.cfg.D365_BASE_URL && this.company);
    const recovery = ['browser_navigate', 'browser_navigate_back', 'browser_tabs', 'browser_close'].includes(tool);
    if (verify && !recovery) {
      this.offSite = await this.verifyLocation(signal, tool === this.pendingModal ? tool : undefined);
      if (this.offSite) return offSiteResult(this.offSite, this.needsSignIn, this.company);
    } else if (!verify && this.offSite && !OFF_SITE_TOOLS.has(tool)) {
      this.offSite = await this.liveOffSiteHost(signal) ?? undefined;
      if (this.offSite) return offSiteResult(this.offSite, this.needsSignIn, this.company);
    }
    // Only dispatched calls can invalidate evidence from a pending dialog.
    const res = await this.dispatchBrowser(tool, args, verify, timeoutMs, signal);
    // Listing tabs does not act on the page. Its text cannot replace a pending confirmation.
    if (tool === 'browser_tabs' && args.action === 'list') return res;
    const text = responseText(res.content);
    this.destructive.note(tool, args, text, res.isError);
    if (!this.offSite && !/run_code/.test(tool)) this.opened.see(pageInfo(text), tool === 'browser_navigate' && !res.isError);
    return res;
  }

  private async dispatchBrowser(tool: string, args: Record<string, unknown>, verify: boolean, timeoutMs?: number, signal?: AbortSignal): Promise<ToolResult> {
    if (tool === 'browser_navigate') this.signIn.arrived = hostOf(String(args.url ?? '')) === hostOf(this.cfg.D365_BASE_URL);
    else if (MOVES_THE_PAGE.test(tool) && !(tool === 'browser_tabs' && args.action === 'list')) this.signIn.arrived = false;
    const res = await this.send('playwright', tool, args, timeoutMs, signal);
    const urls = pageUrls(responseText(res.content));
    if (verify && tool !== 'browser_close') {
      if (tool === 'browser_tabs' && args.action === 'list') {
        this.offSite = await this.verifyLocation(signal, this.pendingModal);
        return this.offSite ? offSiteResult(this.offSite, this.needsSignIn, this.company, true) : res;
      }
      const text = responseText(res.content);
      const modal = /### Modal state\b/i.test(text) ? /\bbrowser_(handle_dialog|file_upload)\b/.exec(text)?.[0] : undefined;
      this.offSite = await this.verifyLocation(signal, modal);
      this.pendingModal = this.offSite ? undefined : modal;
      if (this.offSite) return offSiteResult(this.offSite, this.needsSignIn, this.company, true);
      return res;
    }
    if (tool === 'browser_tabs' && !res.isError) {
      // The tab list does not state the current page's address, also when another tab was just selected.
      this.offSite = await this.liveOffSiteHost(signal) ?? undefined;
      return this.offSite ? offSiteResult(this.offSite, this.needsSignIn, this.company, true) : res;
    }
    if (!urls.length) return res;
    const claimed = urls.map((url) => this.refusedPage(url)).find(Boolean);
    this.offSite = claimed && (await this.liveOffSiteHost(signal, claimed) ?? undefined);
    if (this.offSite) return offSiteResult(this.offSite, this.needsSignIn, this.company, true);
    if (!claimed) this.followSignIn(urls);
    return res;
  }

  /** Why this run may not work on a page: its host, or a Microsoft sign-in F&O did not ask for. */
  private refusedPage(url: string): string | undefined {
    if (this.company && hostOf(url) === hostOf(this.cfg.D365_BASE_URL) && checkNavigation(this.cfg, url, this.company)) {
      this.needsSignIn = false;
      return 'another legal entity';
    }
    const refused = offSiteHost(this.cfg, url) ?? foreignSignIn(this.cfg, url, this.signIn);
    if (refused) this.needsSignIn = sentToSignIn(url, this.signIn);
    return refused;
  }

  /** Notes where a sign-in F&O asked for stands. It ends on F&O; a company sign-in page in between keeps it going. */
  private followSignIn(urls: string[]): void {
    const base = hostOf(this.cfg.D365_BASE_URL);
    if (urls.some((url) => hostOf(url) === base)) this.signIn.approved = false;
    // Accepted on its own merits or as part of the sign-in in progress: `refusedPage` said so.
    else if (urls.some(isSignInUrl)) this.signIn.approved = true;
  }

  private async probe(tool: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<ToolResult> {
    const started = Date.now();
    const metrics = this.metrics;
    try {
      return await withCancellation(signal, () => this.mcp.callTool('playwright', tool, args, this.cfg.AGENT_TOOL_TIMEOUT_MS, signal));
    } finally {
      metrics.browserMs += Date.now() - started;
    }
  }

  /** Preserve a form left open by the preceding case only when the live URL confirms the approved company. */
  async prepareReplay(home: string, signal?: AbortSignal): Promise<boolean> {
    try {
      if (await this.liveOffSiteHost(signal, 'unverified browser location', true) === null) {
        this.offSite = undefined;
        return true;
      }
      const navigation = await this.call('playwright', 'browser_navigate', { url: home }, this.cfg.AGENT_NAV_TIMEOUT_MS, signal);
      return !navigation.isError;
    } catch {
      signal?.throwIfAborted();
      return false;
    }
  }

  private async verifyLocation(signal?: AbortSignal, modal?: string): Promise<string | undefined> {
    this.needsSignIn = false;
    const unknown = 'unverified browser location';
    const refusal = await this.liveOffSiteHost(signal, unknown);
    if (refusal !== unknown || !modal) return refusal ?? undefined;
    // Playwright may refuse run-code until the matching dialog or chooser is handled.
    // Only accept a fresh browser tab listing with one unambiguous active tab.
    try {
      const tabs = await this.probe('browser_tabs', { action: 'list' }, signal);
      if (tabs.isError) return unknown;
      const active = responseText(tabs.content).split(/\r?\n/).filter(line => /^- \d+: \(current\) /.test(line));
      const url = active.length === 1 && /^- \d+: \(current\) \[.*\]\((https?:\/\/[^\s]+)\)$/.exec(active[0])?.[1];
      if (!url || hostOf(url) !== hostOf(this.cfg.D365_BASE_URL)) return unknown;
      return this.refusedPage(url);
    } catch {
      signal?.throwIfAborted();
      return unknown;
    }
  }

  /** The page the browser is on when this run may not work there, null when its page is fine. Without an answer it stays `otherwise`. */
  private async liveOffSiteHost(signal?: AbortSignal, otherwise = this.offSite, requireCompany = false): Promise<string | null | undefined> {
    const tool = this.runCodeTool();
    if (!tool || (this.cfg.AGENT_DRY_RUN && !this.mcp.liveBrowser)) return otherwise;
    try {
      const res = await this.probe(tool, { code: 'async (page) => page.url()' }, signal);
      // Only the first section: this call's own result, one line of JSON.
      const url = res.isError ? undefined : /^### Result\n(".*")\s*(?:\n|$)/.exec(responseText(res.content))?.[1];
      if (!url) return otherwise;
      const live = String(JSON.parse(url));
      if (!live.trim()) return otherwise;
      if (requireCompany && (hostOf(live) !== hostOf(this.cfg.D365_BASE_URL)
          || !Array.from(new URL(live).searchParams).some(([key, value]) =>
            key.toLowerCase() === 'cmp' && value.toLowerCase() === this.company?.toLowerCase()))) return otherwise;
      const refused = this.refusedPage(live);
      if (!refused) this.followSignIn([live]);
      return refused ?? null;
    } catch {
      signal?.throwIfAborted();
      return otherwise;
    }
  }

  private send(server: string, tool: string, args: Record<string, unknown>, timeoutMs?: number, signal?: AbortSignal): Promise<ToolResult> {
    const start = Date.now();
    const metrics = this.metrics;
    return withCancellation(signal, () => this.mcp.callTool(server, tool, args, timeoutMs, signal)).then((res) => {
      // A failed action may still have moved the page. App-made code reports the pages it went through itself.
      if (server === 'playwright') this.formsUnread = true;
      return res;
    }).finally(() => {
      if (server === 'playwright') {
        metrics.browserMs += Date.now() - start;
        if (tool === 'browser_snapshot') metrics.snapshots++;
        if (isMutatingBrowserTool(tool)) metrics.actions++;
      } else if (server === 'd365') metrics.lookupMs += Date.now() - start;
    });
  }

  startCase(company?: string): void {
    this.company = company?.trim() || this.cfg.D365_COMPANY;
    this.pendingModal = undefined;
    this.needsSignIn = false;
    this.metrics = { browserMs: 0, lookupMs: 0, snapshots: 0, actions: 0, repeated: 0, held: 0 };
    this.readFailures = 0;
    this.signIn = { approved: false, arrived: false };
    this.opened.startCase();
    this.destructive.reset();
  }

  /**
   * Notes which F&O forms and dialogs the page shows, if a browser call was made since the last look. App-made and
   * read-only, so it also runs in diagnostics and is not counted as an action. A failure only leaves the forms unread.
   */
  async noteForms(runCode: string | undefined, signal?: AbortSignal): Promise<void> {
    if (!this.formsUnread || this.offSite || !runCode || !this.cfg.D365_BASE_URL || this.readFailures >= MAX_READ_FAILURES) return;
    this.formsUnread = false;
    try {
      const code = readFormsCode(this.cfg.D365_BASE_URL);
      const res = await withCancellation(signal, () => this.mcp.callTool('playwright', runCode, { code }, READ_FORMS_TIMEOUT_MS, signal));
      if (res.isError) { this.readFailures++; return; }
      this.readFailures = 0;
      this.opened.seeForms(readForms(resultJson(responseText(res.content))));
    } catch {
      signal?.throwIfAborted();
      this.readFailures++;
    }
  }

  /** Time budget for one tool call: navigation gets the longer budget, and an explicit wait is never cut short. */
  timeoutMs(tool: string, args: Record<string, unknown>): number {
    const base = tool === 'browser_navigate' ? this.cfg.AGENT_NAV_TIMEOUT_MS : this.cfg.AGENT_TOOL_TIMEOUT_MS;
    const budget = base ?? 60000;
    return tool === 'browser_wait_for' && typeof args.time === 'number' ? Math.max(budget, args.time * 1000 + 5000) : budget;
  }

}

function isSignInUrl(url: string): boolean {
  const host = hostOf(url);
  return host !== undefined && isSignInHost(host);
}

function offSiteResult(host: string, needsSignIn: boolean, company?: string, dispatched = false): ToolResult {
  if (host === 'another legal entity' || host === 'unverified browser location') {
    const phase = dispatched ? 'The tool ran. Its result was withheld. Check for changes before retrying.' : 'The tool was blocked before execution.';
    const reason = host === 'another legal entity' ? 'The page selected another legal entity.' : 'The browser location could not be verified.';
    return { isError: true, content: phase + ' ' + reason + ' Navigate to the approved company ' + company + ' before continuing.' };
  }
  if (needsSignIn) {
    return {
      isError: true,
      content: `F&O sent the browser to '${host}', a sign-in this run may not use. Nothing is read or done there. If it is still redirecting, take a browser_snapshot in a moment. If the browser stays there, the session is not accepted: report the step as blocked with cause "sign_in" and say the saved session must be renewed with \`session-login\`.`,
    };
  }
  return {
    isError: true,
    content: `The browser is on '${host}', which is not the configured F&O host, its Microsoft sign-in or a host in AGENT_ALLOWED_HOSTS. Nothing is read or done there. Go back to F&O with browser_navigate, browser_navigate_back or browser_tabs. If a sign-in is still redirecting, take a browser_snapshot in a moment.`,
  };
}

export function withCancellation<T>(signal: AbortSignal | undefined, run: () => Promise<T>): Promise<T> {
  signal?.throwIfAborted();
  if (!signal) return run();
  return new Promise<T>((resolve, reject) => {
    const abort = (): void => { reject(signal.reason); };
    signal.addEventListener('abort', abort, { once: true });
    Promise.resolve().then(() => { signal.throwIfAborted(); return run(); }).then(
      (value) => { signal.removeEventListener('abort', abort); signal.aborted ? reject(signal.reason) : resolve(value); },
      (error: unknown) => { signal.removeEventListener('abort', abort); reject(error); },
    );
  });
}

export function isMutatingBrowserTool(name: string): boolean {
  return /(click|type|fill|drag|drop|press|upload|handle_dialog|select_option|evaluate|run_code|route|_set|_delete|_clear)/i.test(name);
}
