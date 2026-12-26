import { placeholderFreeParts } from '../agent/preflight.js';
import { hostOf } from '../d365fo/environment.js';
import { TOKEN_PATTERNS } from '../d365fo/login.js';
import type { StepStatus } from '../testing/types.js';
import { recordingName } from './record.js';
import { secretForms } from '../d365fo/login.js';
import { SECRET_PLACEHOLDER, type Capture, type Fixture } from './fixture.js';

/**
 * Turns a raw capture into a fixture that can be shared: names of the environment, the account, the company,
 * test data values and anything else listed are replaced the same way everywhere (so the recorded model calls still
 * match the recorded page), images are dropped, and the result is checked for anything left over.
 */
export interface ScrubOptions {
  expect: StepStatus;
  note?: string;
  /** Fixture id; by default the scrubbed case id with its data row and capture time, so runs of one case stay apart. */
  id?: string;
  /** More words to replace: customer names, vendor names, item numbers. `replacement` is generated when absent. */
  terms?: Array<{ term: string; replacement?: string }>;
  /** Words that look like test data but must stay (an F&O label the case uses as a value, for example). */
  keep?: string[];
  /** Secret values from the current settings, replaced if they turn up anywhere. */
  secrets?: string[];
}

export interface ScrubReport {
  /** What was replaced and how often, without the original values. */
  replaced: Array<{ label: string; count: number }>;
  /** Labels of terms still found after scrubbing. A fixture with leaks must not be written. */
  leaks: string[];
  imagesRemoved: number;
}

interface Term { original: string; replacement: string; label: string; pattern: RegExp }

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/** The term as a whole word: not inside a longer word or number. A URL escape before it (`%2Fhost`) is no part of a word. */
const wordPattern = (s: string) => new RegExp(`(?:(?<![A-Za-z0-9])|(?<=%[0-9A-F]{2}))${escape(s)}(?![A-Za-z0-9])`, 'gi');

const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const GUID = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;
const BLOB = /^[A-Za-z0-9+/=\s]{2000,}$/;
const EXAMPLE_EMAIL = /@example\.(com|org)$/i;

/**
 * The names in an Azure DevOps URL, with or without https://: the organization (dev.azure.com/<org> or
 * <org>.visualstudio.com), or for an own server its collection and the server itself.
 */
function azdoNames(url: string | undefined): { org?: string; server?: string } {
  const s = url?.trim();
  if (!s) return {};
  try {
    const u = new URL(/^[a-z][a-z0-9+.-]*:/i.test(s) ? s : `https://${s}`);
    if (/\.visualstudio\.com$/i.test(u.hostname)) return { org: u.hostname.split('.')[0] };
    const path = u.pathname.split('/').filter(Boolean).map((part) => decodeURIComponent(part));
    return u.hostname.toLowerCase() === 'dev.azure.com' ? { org: path[0] } : { org: path.at(-1), server: u.hostname };
  } catch {
    return {};
  }
}
/** First parts of a server's address that say what it is, not whose it is. */
const GENERIC_SERVER = /^(?:www|tfs|ado|azdo|devops|azuredevops|azure-devops|\d+)$/i;

class Replacer {
  terms: Term[] = [];
  counts = new Map<string, number>();
  private emails = new Map<string, string>();
  private guids = new Map<string, string>();
  imagesRemoved = 0;

  /** Adds the term as written, as it reads inside a JSON or JavaScript string, and URL-encoded. */
  add(original: string | undefined, replacement: string, label: string, minLength = 3): void {
    const o = original?.trim();
    if (!o || o.length < minLength || o.toLowerCase() === replacement.toLowerCase()) return;
    // Also as it reads in a URL (an Azure DevOps project name in a work-item link), with the replacement encoded alike.
    const encoded = encodeURIComponent(o);
    const forms: Array<[string, string]> = secretForms(o).map((f) => [f, f === encoded && f !== o ? encodeURIComponent(replacement) : replacement]);
    for (const [form, value] of forms) {
      if (this.terms.some((t) => t.original.toLowerCase() === form.toLowerCase())) continue;
      this.terms.push({ original: form, replacement: value, label, pattern: wordPattern(form) });
    }
  }

  private count(label: string, n = 1): void {
    this.counts.set(label, (this.counts.get(label) ?? 0) + n);
  }

  text(s: string): string {
    if (BLOB.test(s)) {
      this.count('binary data');
      return '[binary data removed by eval-scrub]';
    }
    let out = s;
    // Longest first, so a host is replaced before the shorter environment name inside it.
    for (const t of this.terms) {
      out = out.replace(t.pattern, () => {
        this.count(t.label);
        return t.replacement;
      });
    }
    for (const p of TOKEN_PATTERNS) {
      out = out.replace(new RegExp(p.source, p.flags), () => {
        this.count('access token');
        return '[token]';
      });
    }
    out = out.replace(EMAIL, (m) => {
      if (EXAMPLE_EMAIL.test(m)) return m;
      const key = m.toLowerCase();
      if (!this.emails.has(key)) this.emails.set(key, `user${this.emails.size + 1}@example.com`);
      this.count('email address');
      return this.emails.get(key)!;
    });
    out = out.replace(GUID, (m) => {
      const key = m.toLowerCase();
      if (!this.guids.has(key)) this.guids.set(key, `00000000-0000-4000-8000-${String(this.guids.size + 1).padStart(12, '0')}`);
      this.count('GUID');
      return this.guids.get(key)!;
    });
    return out;
  }

  /** `key` is the property holding `v`: the objects in a `rows` list (parameter rows, OData results) are data, keys too. */
  value(v: unknown, key?: string): unknown {
    if (typeof v === 'string') return this.text(v);
    if (Array.isArray(v)) return v.map((x) => (key === 'rows' && isRecord(x) ? this.row(x) : this.value(x)));
    if (v && typeof v === 'object') {
      const o = v as Record<string, unknown>;
      // MCP image content (screenshots): the page as a picture, which cannot be scrubbed.
      if (o.type === 'image' && typeof o.data === 'string') {
        this.imagesRemoved++;
        return { type: 'text', text: '[image removed by eval-scrub]' };
      }
      return Object.fromEntries(Object.entries(o).map(([k, x]) => [k, this.value(x, k)]));
    }
    return v;
  }

  /** A data row: its keys are parameter names or OData field names, which can name a customer as well as a value can. */
  private row(o: Record<string, unknown>): Record<string, unknown> {
    return Object.fromEntries(Object.entries(o).map(([k, x]) => [this.text(k), this.value(x, k)]));
  }
}

const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

/** Every string in the fixture, and the keys of its data rows, as the leak check must see them. */
function textsIn(v: unknown, key?: string, out: string[] = []): string[] {
  if (typeof v === 'string') out.push(v);
  else if (Array.isArray(v)) for (const x of v) {
    if (key === 'rows' && isRecord(x)) out.push(...Object.keys(x));
    textsIn(x, undefined, out);
  }
  else if (isRecord(v)) for (const [k, x] of Object.entries(v)) textsIn(x, k, out);
  return out;
}

/** Test data values of the case: every parameter row, and values carried from earlier cases. */
function dataValues(c: Capture): string[] {
  const tc = c.testCase;
  const values = new Set<string>();
  for (const table of tc.parameterData ?? []) for (const row of table.rows) for (const v of Object.values(row)) values.add(v);
  for (const p of tc.priorValues ?? []) values.add(p.value);
  // An unfilled value (`TBC - confirm Fabrikam group`) must still read as one after scrubbing, or preflight treats the
  // case differently on replay: only the text around the marker is replaced.
  const parts = [...values].flatMap((v) => placeholderFreeParts(v));
  return [...new Set(parts)].filter((v) => v.length >= 4 || (v.length >= 3 && !/^\d+$/.test(v)));
}

export function scrubCapture(capture: Capture, opts: ScrubOptions): { fixture: Fixture; report: ScrubReport } {
  const r = new Replacer();
  const keep = new Set((opts.keep ?? []).map((k) => k.trim().toLowerCase()));
  const add = (original: string | undefined, replacement: string, label: string, minLength?: number) => {
    if (original && keep.has(original.trim().toLowerCase())) return;
    r.add(original, replacement, label, minLength);
  };
  const ctx = capture.context ?? {};

  for (const s of opts.secrets ?? []) add(s, SECRET_PLACEHOLDER, 'secret value', 4);
  const host = hostOf(ctx.d365BaseUrl);
  add(host, 'fno-env.sandbox.operations.dynamics.com', 'F&O host');
  add(host?.split('.')[0], 'fno-env', 'F&O environment name', 4);
  add(ctx.username, 'tester@example.com', 'user name');
  add(ctx.company, 'CO01', 'company code', 3);
  const azdo = azdoNames(ctx.azdoOrgUrl);
  add(azdo.server, 'devops.example.com', 'Azure DevOps server', 2);
  const machine = azdo.server?.split('.')[0];
  if (machine && !GENERIC_SERVER.test(machine)) add(machine, 'devops-server', 'Azure DevOps server', 3);
  add(azdo.org, 'example-org', 'Azure DevOps organization', 3);
  add(ctx.azdoProject, 'Example Project', 'Azure DevOps project', 3);
  // `*.contoso.com` allows every host under contoso.com: replace the domain, so `*.` and the hosts under it still match.
  (ctx.allowedHosts ?? []).forEach((h, i) => add(h.replace(/^\*\./, ''), `allowed-${i + 1}.example.com`, 'allowed host'));
  (opts.terms ?? []).forEach((t, i) => add(t.term, t.replacement?.trim() || `Term${i + 1}`, 'listed term', 2));
  dataValues(capture).forEach((v, i) => add(v, /^\d+$/.test(v) ? String(9 * 10 ** (v.length - 1) + i + 1).slice(0, v.length) : `Value${i + 1}`, 'test data value'));
  r.terms.sort((a, b) => b.original.length - a.original.length);

  const { context: _context, kind: _kind, ...recording } = capture;
  const scrubbed = r.value(recording) as Omit<Capture, 'kind' | 'context'>;
  const fixture: Fixture = {
    kind: 'fixture',
    ...scrubbed,
    id: opts.id?.trim() || recordingName(scrubbed.testCase.id, scrubbed.capturedAt, scrubbed.testCase.parameters?.row),
    title: scrubbed.testCase.title,
    expected: { outcome: opts.expect, ...(opts.note ? { note: r.text(opts.note) } : {}) },
  };

  // Each string as it is, not as JSON: a value with quotes or backslashes is escaped differently in the file.
  const texts = textsIn(fixture);
  const leaks = [...new Set(r.terms.filter((t) => {
    const p = new RegExp(t.pattern.source, 'i');
    return texts.some((x) => p.test(x));
  }).map((t) => t.label))];
  const replaced = [...r.counts].map(([label, count]) => ({ label, count })).sort((a, b) => b.count - a.count);
  return { fixture, report: { replaced, leaks, imagesRemoved: r.imagesRemoved } };
}

/** Reads a terms file: one term per line, optionally `term => replacement`; `#` starts a comment line. */
export function parseTerms(text: string): Array<{ term: string; replacement?: string }> {
  return text.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith('#')).map((l) => {
    const [term, replacement] = l.split('=>').map((x) => x.trim());
    return replacement ? { term, replacement } : { term };
  });
}
