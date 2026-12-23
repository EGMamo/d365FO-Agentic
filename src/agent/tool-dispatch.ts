import type { AppConfig } from '../config/index.js';
import { OpenedPages, readForms, readFormsCode } from '../d365fo/opened-pages.js';
import type { McpTools } from '../mcp/manager.js';
import { pageInfo, responseText, resultJson } from '../mcp/playwright-response.js';

/** Reading the form names is quick; a page that does not answer must not hold the case. */
const READ_FORMS_TIMEOUT_MS = 10_000;
const MAX_READ_FAILURES = 3;

export class ToolDispatcher {
  /** A browser call was made since the forms in the page were last read. */
  private formsUnread = false;
  private readFailures = 0;
  /** `opened` is told the page every browser call ends on, so no caller has to report it. */
  constructor(private cfg: AppConfig, private mcp: McpTools, readonly opened = new OpenedPages(cfg.D365_BASE_URL)) {}
  metrics = { browserMs: 0, lookupMs: 0, snapshots: 0, actions: 0, repeated: 0, held: 0 };
  call(server: string, tool: string, args: Record<string, unknown>, timeoutMs?: number, signal?: AbortSignal): Promise<{ content: unknown; isError: boolean }> {
    if (this.cfg.AGENT_DRY_RUN && server === 'playwright' && isMutatingBrowserTool(tool)) {
      return Promise.resolve({ isError: true, content: 'Action skipped during diagnostics.' });
    }
    const start = Date.now();
    const metrics = this.metrics;
    return withCancellation(signal, () => this.mcp.callTool(server, tool, args, timeoutMs, signal)).then((res) => {
      // A failed action may still have moved the page. App-made code reports the pages it went through itself.
      if (server === 'playwright') this.formsUnread = true;
      if (server === 'playwright' && !/run_code/.test(tool)) this.opened.see(pageInfo(responseText(res.content)), tool === 'browser_navigate' && !res.isError);
      return res;
    }).finally(() => {
      if (server === 'playwright') {
        metrics.browserMs += Date.now() - start;
        if (tool === 'browser_snapshot') metrics.snapshots++;
        if (isMutatingBrowserTool(tool)) metrics.actions++;
      } else if (server === 'd365') metrics.lookupMs += Date.now() - start;
    });
  }

  startCase(): void {
    this.metrics = { browserMs: 0, lookupMs: 0, snapshots: 0, actions: 0, repeated: 0, held: 0 };
    this.readFailures = 0;
    this.opened.startCase();
  }

  /**
   * Notes which F&O forms and dialogs the page shows, if a browser call was made since the last look. App-made and
   * read-only, so it also runs in diagnostics and is not counted as an action. A failure only leaves the forms unread.
   */
  async noteForms(runCode: string | undefined, signal?: AbortSignal): Promise<void> {
    if (!this.formsUnread || !runCode || !this.cfg.D365_BASE_URL || this.readFailures >= MAX_READ_FAILURES) return;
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
