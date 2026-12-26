/*
 * What the run itself saw on the page and in F&O's data, kept so that a step the AI reports as verified can be compared
 * with it. It proves that the quoted text was really read after the step's last action. Whether that text means the
 * expected result was met stays the AI's judgement, and reports say so.
 */

interface Piece {
  step: number;
  at: number;
  text: string;
}

/** Sections of a browser result that are not the page: the code that ran, console output, the tab list. */
const NOT_THE_PAGE = /^(?:ran playwright code|new console messages|console|events|open tabs|error)\b/i;

/**
 * The part of a browser result that shows the page. The code that ran and an echoed search repeat what the AI itself
 * sent, and an address or a ref is not something the page says, so none of them count. A check the browser confirmed
 * counts with the text it was asked to find.
 */
export function readable(tool: string, args: Record<string, unknown>, text: string): string {
  if (tool === 'browser_console_messages') return '';
  const page = text
    .split(/^(?=### )/m)
    .filter((section) => !NOT_THE_PAGE.test(section.replace(/^### /, '')))
    .join('')
    .split('\n')
    .filter((line) => !/^\s*(?:### |```|- Page URL:|- \/url:|- \[Snapshot\]\(|Waited for\b|Found \d+ match)|No match(?:es)?\b[^\n]* for\b|^\s*No matches found/i.test(line))
    .join('\n')
    .replace(/\[(?:ref|cursor|level)=[^\]]*\]|\[active\]/g, '');
  const confirmed = /^browser_verify_/.test(tool) ? ['text', 'accessibleName', 'value'] : tool === 'browser_wait_for' ? ['text'] : [];
  return [page, ...confirmed.map((key) => args[key]).filter((v): v is string => typeof v === 'string')].join('\n');
}

export class PageEvidence {
  private pieces: Piece[] = [];
  private changes = new Map<number, number>();
  private lastChange = 0;
  private clock = 0;

  /** Text the run read while step `step` was in progress. */
  read(step: number | undefined, text: string): void {
    if (text.trim()) this.pieces.push({ step: step ?? 0, at: ++this.clock, text: fold(text) });
  }

  /** Step `step` did something that can change the page: what it read before no longer shows its result. */
  changed(step: number | undefined): void {
    this.lastChange = ++this.clock;
    this.changes.set(step ?? 0, this.lastChange);
  }

  /** Why `observed` does not show that the result of step `step` was read, in it or in a later step, or undefined when it does. */
  check(step: number, observed: string): string | undefined {
    // What a later step read counts too: a condition often shows only once the document has moved on.
    const own = this.pieces.filter((p) => p.step >= step && p.at > (this.changes.get(step) ?? 0));
    // A step that read nothing itself can be checked on the page as it still is.
    const usable = own.length ? own : this.pieces.filter((p) => p.at > this.lastChange);
    if (!usable.length) return 'Nothing was read from the page or from F&O data since the last action, so there is nothing to verify it against. Take a browser_snapshot (or read the record)';
    if (quotes(observed).some((q) => usable.some((p) => appears(q, p.text)))) return undefined;
    return '`observed` does not quote anything that was read since the last action. Copy the text or value that shows the expected result exactly as the page or the data shows it, in double quotes';
  }
}

/** One spelling for case, spaces and thousands separators, so an honest quote is not refused over its formatting. */
function fold(text: string): string {
  return text
    .replace(/\\(["\\])/g, '$1')
    .replace(/(\d)[,'’\u00a0\u202f](?=\d{3}(?!\d))/g, '$1')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/\s+/g, ' ');
}

const QUOTED = [/"([^"\n]+)"/g, /[“„«]([^”“»\n]+)[”“»]/g, /`([^`\n]+)`/g, /(?<![\p{L}\p{N}])['‘]([^'’\n]+)['’](?![\p{L}\p{N}])/gu];

/** What an observation quotes: the text in quotation marks or, without any, values with a digit such as a document number. */
function quotes(observed: string): string[] {
  const quoted = QUOTED.flatMap((re) => [...observed.matchAll(re)].map((m) => fold(m[1]).trim())).filter((q) => /[\p{L}\p{N}]/u.test(q));
  if (quoted.length) return quoted;
  // A bare "1" or "12" is on almost every page, so a short number counts only in quotation marks.
  return [...fold(observed).matchAll(/[\p{L}\p{N}](?:[\p{L}\p{N}\-_/.:]*[\p{L}\p{N}])?/gu)].map((m) => m[0]).filter((v) => /\d/.test(v) && v.length >= 3);
}

/** The quote is there as whole words, and a number is not the start or the end of another one. */
function appears(quote: string, text: string): boolean {
  for (let at = text.indexOf(quote); at >= 0; at = text.indexOf(quote, at + 1)) {
    const before = text.slice(Math.max(0, at - 2), at);
    const after = text.slice(at + quote.length, at + quote.length + 20);
    if (/^[\p{L}\p{N}]/u.test(quote) && /[\p{L}\p{N}]$/u.test(before)) continue;
    if (/[\p{L}\p{N}]$/u.test(quote) && /^[\p{L}\p{N}]/u.test(after)) continue;
    if (/^\d/.test(quote) && /\d[.,]$/.test(before)) continue;
    if (/\d$/.test(quote) && /^[.,]\d*[1-9]/.test(after)) continue;
    return true;
  }
  return false;
}
