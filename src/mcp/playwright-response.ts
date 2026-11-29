/**
 * Parsing helpers for Playwright MCP tool results. Every result is markdown with optional
 * sections such as:
 *
 *   ### Ran Playwright code
 *   ```js
 *   await page.getByTestId('SystemDefinedNewButton').click();
 *   ```
 *   ### Page
 *   - Page URL: https://…/?cmp=USMF&mi=VendTableListPage
 *   - Page Title: All vendors -- Finance and Operations
 *
 * The orchestrator reads them to know which F&O form the browser is on and which stable
 * locator an action resolved to, which is what the page map learns from.
 */

/** Joins the text parts of an MCP result; images are handled separately by the caller. */
export function responseText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    const parts = content.filter((p) => p && typeof p === 'object' && (p as { type?: unknown }).type === 'text');
    if (parts.length) return parts.map((p) => String((p as { text?: unknown }).text ?? '')).join('\n');
  }
  return JSON.stringify(content ?? null);
}

export interface PageInfo {
  url?: string;
  title?: string;
}

export function pageInfo(text: string): PageInfo | undefined {
  const url = /^- Page URL: (\S+)\s*$/m.exec(text)?.[1];
  const title = /^- Page Title: (.+?)\s*$/m.exec(text)?.[1];
  return url || title ? { ...(url ? { url } : {}), ...(title ? { title } : {}) } : undefined;
}

/**
 * True while the browser shows F&O's start-up splash ("Finance and Operations / Dynamics 365") after a page load:
 * the URL is already on the F&O host but the client has not set a page title yet. The "Please wait" overlay
 * does not cover this phase, so a wait for that text returns at once on a page that is not usable.
 */
export function isFnoLoading(text: string, baseUrl: string | undefined): boolean {
  const info = pageInfo(text);
  if (!info?.url || info.title || !baseUrl) return false;
  try {
    const base = new URL(/^[a-z][a-z0-9+.-]*:/i.test(baseUrl.trim()) ? baseUrl.trim() : `https://${baseUrl.trim()}`);
    return new URL(info.url).host === base.host;
  } catch {
    return false;
  }
}

/** The `mi=` menu item of an F&O URL, if any. */
export function menuItemOf(url: string | undefined): string | undefined {
  if (!url) return undefined;
  try {
    const mi = new URL(url).searchParams.get('mi') ?? undefined;
    return mi && /^[A-Za-z][A-Za-z0-9_]{1,80}$/.test(mi) ? mi : undefined;
  } catch {
    return undefined;
  }
}

/** "All vendors -- Finance and Operations" → "All vendors". */
export function formCaption(title: string | undefined): string | undefined {
  if (!title) return undefined;
  const caption = title.split(/\s+(?:--|\||–|—)\s+/)[0].trim();
  return caption && caption.length <= 120 ? caption : undefined;
}

const ACTIONS = 'click|dblclick|fill|selectOption|hover|check|uncheck|press|pressSequentially|setChecked';
const RAN_LINE = new RegExp(`^await page\\.(.+)\\.(?:${ACTIONS})\\(.*\\);?\\s*$`);

/**
 * The locators an action resolved to, in order, as Playwright locator code (e.g. `getByTestId('SystemDefinedNewButton')`),
 * which Playwright MCP accepts back as a `target`. Snapshot refs and position-based locators are not
 * stable across page loads and are skipped.
 */
export function ranLocators(text: string): string[] {
  const block = /### Ran Playwright code\s*```[a-z]*\n([\s\S]*?)```/.exec(text)?.[1];
  if (!block) return [];
  const found: string[] = [];
  for (const line of block.split('\n')) {
    const m = RAN_LINE.exec(line.trim());
    if (!m) continue;
    const locator = m[1];
    if (/aria-ref|\.nth\(|\.first\(\)|\.last\(\)/.test(locator) || locator.length > 300) continue;
    found.push(locator);
  }
  return found;
}

/**
 * The navigation-search textbox in a snapshot: the textbox nested under the search landmark.
 * A different search field on the page, such as a people search, is not that landmark.
 */
export function navigationSearchRef(snapshot: string): string | undefined {
  const lines = snapshot.split('\n');
  let searchIndent = -1;
  for (const line of lines) {
    if (line.trim() === '') continue;
    const indent = line.match(/^ */)?.[0].length ?? 0;
    if (searchIndent >= 0 && indent <= searchIndent) searchIndent = -1;
    if (searchIndent < 0 && /^\s*- search(?:\s|\[)/i.test(line) && !/textbox|searchbox|combobox/i.test(line)) {
      searchIndent = indent;
      continue;
    }
    if (searchIndent >= 0) {
      const ref = /(?:textbox|searchbox)\b[^\n]*\[ref=([^\]]+)\]/i.exec(line);
      if (ref) return ref[1];
    }
  }
  return undefined;
}

export interface OpenDialog {
  /** The dialog's accessible name, or the heading inside it when the dialog itself is unnamed. */
  title: string;
  /** The Close button inside the dialog, when the snapshot shows one. */
  closeRef?: string;
}

/**
 * The first open dialog in a snapshot. A dialog with no name takes its heading.
 * The Close button is the one nested in that dialog, not a Close button on the page behind it.
 */
export function openDialog(snapshot: string): OpenDialog | undefined {
  const yaml = /```yaml\n([\s\S]*?)```/.exec(snapshot)?.[1] ?? snapshot;
  const lines = yaml.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const start = /^(\s*)- (?:alert)?dialog(?: "([^"]*)")?(?: \[ref=([^\]]+)\])?/i.exec(lines[i]);
    if (!start) continue;
    const indent = start[1].length;
    let title = start[2]?.trim() ?? '';
    let closeRef: string | undefined;
    for (let j = i + 1; j < lines.length; j++) {
      const line = lines[j];
      if (line.trim() === '') continue;
      const pad = line.match(/^ */)?.[0].length ?? 0;
      if (pad <= indent) break;
      if (!title) {
        const heading = /^\s*- heading "([^"]+)"/i.exec(line);
        if (heading) title = heading[1].trim();
      }
      const button = /^\s*- button "([^"]+)"[^\n]*\[ref=([^\]]+)\]/i.exec(line);
      if (button && /^close$/i.test(button[1].trim())) closeRef = button[2];
    }
    return { title, ...(closeRef ? { closeRef } : {}) };
  }
  return undefined;
}

/** A snapshot ref such as `e12` or `f1e3` (as opposed to a selector or locator). */
export function isSnapshotRef(target: string): boolean {
  return /^(f\d+)?e\d+$/.test(target.trim());
}

/** The action failed because its selector/ref matched nothing (often: the form had not finished loading). */
export function isMissingTarget(text: string): boolean {
  return /does not match any elements|not found in the current page snapshot/i.test(text);
}

/**
 * Drops anonymous wrapper nodes (`- generic [ref=e12]:` with no name) from an inline accessibility
 * snapshot. F&O nests every control in several of them, so this shrinks snapshots a lot without
 * losing anything a step can act on: named nodes, text and refs of interactive elements stay.
 */
/** How much of one tool result is sent back to the model. The rest of a snapshot is chrome the next action does not need. */
const TOOL_RESULT_LIMIT = 5000;

const EMPTY_WRAPPER = /^\s*- (?:generic|group|none|presentation)(?: \[ref=[\w]+\])?:\s*$/;
const CHROME_LINE = /^\s*- (?:banner|navigation)\b|^\s*- (?:button "Copilot"|link "Office 365"|img "Image )/;

/** Drops the navigation chrome and unnamed wrappers from a snapshot or a find result, keeping the form. */
export function slimTree(text: string): string {
  const out: string[] = [];
  let skipAt = -1;
  for (const line of text.split('\n')) {
    if (line.trim() === '') {
      if (skipAt < 0) out.push(line);
      continue;
    }
    const indent = line.match(/^ */)?.[0].length ?? 0;
    if (skipAt >= 0) {
      if (indent > skipAt) continue;
      skipAt = -1;
    }
    if (CHROME_LINE.test(line)) {
      skipAt = indent;
      continue;
    }
    if (EMPTY_WRAPPER.test(line)) continue;
    out.push(line);
  }
  return out.join('\n');
}

/** Keeps the start of a tool result and says how much was cut, so a large snapshot is not resent in full on later turns. */
export function capToolContent(text: string, limit = TOOL_RESULT_LIMIT): string {
  if (text.length <= limit) return text;
  return `${text.slice(0, limit)}\n…[truncated ${text.length - limit} characters]`;
}

/** Shrinks a tool result, then caps it, so a later turn does not resend the navigation bar. */
export function slimToolResult(text: string, limit = TOOL_RESULT_LIMIT): string {
  return capToolContent(slimTree(text), limit);
}

export function slimSnapshot(text: string): string {
  return text.replace(/```yaml\n([\s\S]*?)```/g, (_m, yaml: string) => {
    const kept = yaml.split('\n').filter((line) => !/^\s*- (?:generic|group|none|presentation)(?: \[ref=[\w]+\])?:\s*$/.test(line));
    return `\`\`\`yaml\n${kept.join('\n')}\`\`\``;
  });
}

/** The result without its page snapshot, for a snapshot that is outdated (the F&O loading screen) and replaced by a newer one. */
export function withoutSnapshot(text: string): string {
  return text.replace(/```yaml\n[\s\S]*?```/g, '(snapshot of the loading screen omitted)');
}
