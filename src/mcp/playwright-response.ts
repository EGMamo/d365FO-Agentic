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

/** The JSON value a run-code call returned, or undefined. */
export function resultJson(text: string): unknown {
  const block = /###\s*Result\s*\n([\s\S]*?)(?=\n###|\s*$)/.exec(text)?.[1].trim();
  try {
    return block ? JSON.parse(block) : undefined;
  } catch {
    return undefined;
  }
}

export interface PageInfo {
  url?: string;
  title?: string;
  /** The document's HTTP status, reported only when it is not a success. */
  status?: number;
}

export function pageInfo(text: string): PageInfo | undefined {
  const url = /^- Page URL: (\S+)\s*$/m.exec(text)?.[1];
  const title = /^- Page Title: (.+?)\s*$/m.exec(text)?.[1];
  const status = /^- HTTP status: (\d{3})\b/m.exec(text)?.[1];
  return url || title ? { ...(url ? { url } : {}), ...(title ? { title } : {}), ...(url && status ? { status: Number(status) } : {}) } : undefined;
}

/**
 * Every address a result states for the current page. Page text can add a line of the same shape, but never remove the
 * browser's own, so a rule that all of them must meet also holds for the real one.
 */
export function pageUrls(text: string): string[] {
  return [...text.matchAll(/^- Page URL: (.+?)\s*$/gm)].map((m) => m[1]);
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

/** A caption that is only the product shell or the home page, not a form a step can act on. */
function shellCaption(caption: string): boolean {
  const folded = caption.toLowerCase().replace(/:\s*$/, '').trim();
  if (!folded || folded.startsWith('--') || /^-+$/.test(folded)) return true;
  return folded === 'finance and operations' || folded === 'dynamics 365' || folded === 'dashboard';
}

/**
 * The form caption in a tool result, when the result shows a form rather than the product shell.
 * Reads both the snapshot line and the short "Page title:" note.
 */
export function openFormCaption(text: string): string | undefined {
  const fromSnapshot = formCaption(pageInfo(text)?.title);
  const noted = /Page title:\s*([^.\n]+)/i.exec(text)?.[1]?.trim();
  const caption = fromSnapshot ?? (noted ? formCaption(noted) ?? noted : undefined);
  if (!caption || shellCaption(caption)) return undefined;
  return caption;
}

/** The product shell, with no form name in front of it. */
const SHELL_TITLE = /^(?:finance and operations|dynamics 365(?: finance(?: and operations)?)?)$/i;

/**
 * A reported page title with no form name: empty, only a separator, or only the product shell.
 * A result that does not report a title is left alone. A titled form is not blank.
 */
export function blankPageTitle(title: string | undefined): boolean {
  if (title === undefined) return false;
  if (!title.trim()) return true;
  const withoutLead = title.replace(/^\s*(?:--+|–+|—+|\|)\s*/, '').trim();
  const caption = formCaption(withoutLead || title)?.replace(SHELL_TITLE, '').trim();
  return !caption || !/[a-z0-9]/i.test(caption);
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
  /** What the dialog says: its headings and texts, once each. */
  message: string;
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
    const said = new Set<string>(title ? [title] : []);
    for (let j = i + 1; j < lines.length; j++) {
      const line = lines[j];
      if (line.trim() === '') continue;
      const pad = line.match(/^ */)?.[0].length ?? 0;
      if (pad <= indent) break;
      if (!title) {
        const heading = /^\s*- heading "([^"]+)"/i.exec(line);
        if (heading) title = heading[1].trim();
      }
      const words = /^\s*- (?:text|paragraph|generic|heading|alert|status|listitem|option)\b(?: "((?:[^"\\]|\\.)*)")?[^:]*(?::\s*(.+))?$/.exec(line);
      for (const part of [words?.[1], words?.[2]]) if (part?.trim()) said.add(part.trim().replace(/^"([\s\S]*)"$/, '$1'));
      const button = /^\s*- button "([^"]+)"[^\n]*\[ref=([^\]]+)\]/i.exec(line);
      if (button && /^close$/i.test(button[1].trim())) closeRef = button[2];
    }
    return { title, message: [...said].join(' '), ...(closeRef ? { closeRef } : {}) };
  }
  return undefined;
}

/** A snapshot ref such as `e12` or `f1e3` (as opposed to a selector or locator). */
export function isSnapshotRef(target: string): boolean {
  return /^(f\d+)?e\d+$/.test(target.trim());
}

const REF_LINE = /^\s*- ([a-z]+) "((?:[^"\\]|\\.)*)"[^\n]*?\[ref=([^\]]+)\]/gm;

/** `role "name"` for each named control of a snapshot, by ref. Unnamed controls are left out: they cannot be found again. */
export function refLabels(text: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const m of text.matchAll(REF_LINE)) if (m[2].trim()) out.set(m[3], `${m[1]} "${m[2]}"`);
  return out;
}

/** The ref of the one control in a snapshot with this `role "name"`, or undefined when there is none or several. */
export function refFor(text: string, label: string): string | undefined {
  const refs = [...refLabels(text)].filter(([, l]) => l === label).map(([ref]) => ref);
  return refs.length === 1 ? refs[0] : undefined;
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
/**
 * How much of one tool result is sent back to the model.
 * A page result at the previous 5,000 character cap cost about 2,100 new tokens.
 * Thirty calls stay under 200,000 new tokens when each snapshot, find, and query is at most this long
 * (about 400 tokens): even resent on every call, 400 * 30 * 31 / 2 is 186,000.
 * The kept page text is the open form's title, its grid, and its actions.
 */
/**
 * About 2,000 tokens. A full F&O form with an open dialog needs several thousand characters; at 1,000 the dialog at the
 * end of the page was cut off and the agent could not see the fields it had to fill.
 */
export const MODEL_TOOL_RESULT_LIMIT = 8000;

const EMPTY_WRAPPER = /^\s*- (?:generic|group|none|presentation)(?: \[ref=[\w]+\])?:\s*$/;
const CHROME_LINE = /^\s*- (?:banner|navigation)\b|^\s*- (?:button "Copilot"|link "Office 365"|img "Image )/;

const NAMED_HEADER = /^\s*- columnheader "/;

/**
 * Drops the navigation chrome and unnamed wrappers from a snapshot or a find result, keeping the form. The texts under a
 * named column header go too: they repeat its caption and spell out the column's help.
 */
export function slimTree(text: string): string {
  const out: string[] = [];
  let skipAt = -1;
  let headerAt = -1;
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
    if (headerAt >= 0 && indent <= headerAt) headerAt = -1;
    if (headerAt >= 0 && /^\s*- (?:text|generic)\b/.test(line)) continue;
    if (NAMED_HEADER.test(line)) headerAt = indent;
    if (EMPTY_WRAPPER.test(line)) continue;
    out.push(line);
  }
  return out.join('\n');
}

/** Keeps the start of a tool result and says how much was cut, so a large snapshot is not resent in full on later turns. */
export function capToolContent(text: string, limit = MODEL_TOOL_RESULT_LIMIT): string {
  if (text.length <= limit) return text;
  return `${text.slice(0, limit)}\n…[truncated ${text.length - limit} characters]`;
}

const KEPT_ROLES = new Set(['button', 'tab', 'menuitem', 'link', 'grid', 'row', 'gridcell', 'columnheader', 'cell', 'textbox', 'checkbox', 'heading', 'combobox', 'spinbutton', 'radio', 'switch', 'searchbox', 'listbox', 'option', 'dialog', 'alertdialog', 'alert']);

/** A line the model needs: prose and notes stay, and so do the form's title, grid, and actions. */
function isKeptLine(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed) return false;
  if (/^[-*]\s*Page (?:URL|Title)\b/i.test(trimmed)) return true;
  if (/^-\s*"/.test(trimmed)) return true;
  const role = /^-\s*([a-z][\w-]*)/i.exec(trimmed)?.[1]?.toLowerCase();
  if (!role) return true;
  return KEPT_ROLES.has(role);
}

const ACTION_ROLE = /^- (?:button|tab|menuitem|link)\b/;
const GRID_ROLE = /^- (?:grid|row|gridcell|columnheader|cell|textbox|checkbox|combobox|spinbutton|radio|switch)\b/;

/**
 * Notes and the page title stay. The grid is kept ahead of extra actions so the cap does not cut it off.
 * Only the first few rows and cells are kept.
 */
function keepFormSurface(text: string, limit: number): string {
  if (!/```yaml|###\s+(?:Page|Snapshot|Result)\b|^- /m.test(text)) return text;
  const prose: string[] = [];
  const grid: string[] = [];
  const actions: string[] = [];
  let rows = 0;
  let cells = 0;
  let rowIndent = Infinity;
  let skipRow = false;
  for (const line of text.split('\n')) {
    const indent = line.match(/^ */)?.[0].length ?? 0;
    const trimmed = line.trim();
    if (skipRow) {
      if (indent > rowIndent) continue;
      skipRow = false;
    }
    if (/^- row\b/.test(trimmed)) {
      rows += 1;
      cells = 0;
      rowIndent = indent;
      if (rows > 3) {
        skipRow = true;
        continue;
      }
    }
    // The lines are regrouped below, so a code fence would no longer enclose the tree: leave fences out.
    if (/^```/.test(trimmed)) continue;
    if (!isKeptLine(line)) continue;
    if (ACTION_ROLE.test(trimmed)) {
      if (actions.length < 8) actions.push(line);
      continue;
    }
    if (GRID_ROLE.test(trimmed)) {
      // Only the cells of a grid row are capped; the fields of the form itself all stay.
      if (rows > 0 && indent > rowIndent && /^- (?:gridcell|textbox|checkbox|cell|combobox)\b/.test(trimmed)) {
        cells += 1;
        if (cells > 6) continue;
      }
      grid.push(line);
      continue;
    }
    prose.push(line);
  }
  let formed = [...prose, ...grid].join('\n');
  for (const action of actions) {
    if (formed.length + action.length + 1 > limit) break;
    formed += `${formed ? '\n' : ''}${action}`;
  }
  return formed;
}

/** Room an open dialog leaves for the notes and the title of the page behind it. */
const DIALOG_LEAVES = 600;

/** The result with only its last page snapshot: after the app closed a dialog, the snapshot before that still shows it. */
function latestSnapshot(text: string): string {
  const last = text.lastIndexOf('```yaml\n');
  return last < 0 ? text : text.slice(0, last).replace(/```yaml\n[\s\S]*?```/g, '(older snapshot omitted)') + text.slice(last);
}

/** How much of a dialog that is too long is kept from its end, where its OK and Cancel are. */
const DIALOG_END = 300;

/** Shrinks a tool result to the open form, then caps it, so a later turn does not resend the whole page. */
export function slimToolResult(text: string, limit = MODEL_TOOL_RESULT_LIMIT): string {
  const tree = slimTree(latestSnapshot(text));
  // The app writes its notes and page hints after the snapshot, where a long dialog would push them past the cap.
  const fence = tree.lastIndexOf('\n```');
  const notes = fence < 0 ? '' : capToolContent(tree.slice(fence + 4).trim(), Math.floor(limit / 4));
  const dialog = openDialogLines(tree, Math.max(limit - DIALOG_LEAVES - notes.length, Math.floor(limit / 2)));
  if (!dialog) return capToolContent(keepFormSurface(tree, limit), limit);
  const page = keepFormSurface(fence < 0 ? tree : tree.slice(0, fence), limit);
  return capToolContent(`Open dialog (the form to work in now):\n${dialog}${notes ? `\n\n${notes}` : ''}\n\nRest of the page:\n${page}`, limit);
}

/** The last open dialog of a snapshot, without empty wrappers. F&O puts it at the end of the page, past any cap. */
function openDialogLines(text: string, limit: number): string | undefined {
  const lines = text.split('\n');
  let start = -1;
  for (let i = 0; i < lines.length; i++) if (/^\s*- (?:alert)?dialog\b/.test(lines[i])) start = i;
  if (start < 0) return undefined;
  const indent = lines[start].match(/^ */)?.[0].length ?? 0;
  const kept = [lines[start]];
  for (let j = start + 1; j < lines.length; j++) {
    const line = lines[j];
    if (line.trim() === '') continue;
    if ((line.match(/^ */)?.[0].length ?? 0) <= indent) break;
    if (EMPTY_WRAPPER.test(line)) continue;
    kept.push(line);
  }
  const shown = kept.join('\n');
  if (shown.length <= limit) return shown;
  const at = shown.indexOf('\n', shown.length - DIALOG_END);
  if (at < 0) return capToolContent(shown, limit);
  const end = shown.slice(at + 1);
  return `${capToolContent(shown.slice(0, -end.length), limit - end.length)}\n${end}`;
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
