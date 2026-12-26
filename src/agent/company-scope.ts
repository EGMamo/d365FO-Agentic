/**
 * Keeps the data tools of the F&O MCP server inside the test's company, like page links and `d365_odata_query`. The
 * calls carry free text (an SQL query, OData options), so this reads that text for what it says about the company. A
 * comparison it cannot be sure about is refused; the model can write it the plain way (`dataAreaId eq 'USMF'`).
 */

type Token = { kind: 'literal' | 'name' | 'symbol'; text: string };

const COMPANY_ARGUMENT = /^(?:company|company_?id|dataareaid|legal_?entity|legal_?entity_?id|cmp)$/i;
const CROSS_COMPANY_ARGUMENT = /^cross[-_]?company$/i;
const CROSS_COMPANY = /cross-company\s*=\s*['"]?\s*true/i;
const COMPANY_FIELD = 'dataareaid';

const EQUALS = new Set(['=', 'eq', '==']);
const COMPARES = new Set(['<>', '!=', '<', '>', '<=', '>=', 'ne', 'gt', 'ge', 'lt', 'le', 'like', 'not', 'between', 'is', 'collate', 'when', '||', '+', 'has']);
/** Functions that change only the letter case or spaces of a company id, or count it. */
const HARMLESS = new Set(['lower', 'upper', 'tolower', 'toupper', 'trim', 'ltrim', 'rtrim', 'count', 'min', 'max']);
/** Names that can stand before a bracket without being a function. */
const KEYWORDS = new Set(['and', 'or', 'not', 'where', 'on', 'select', 'distinct', 'by', 'in', 'having', 'when', 'then', 'else', 'as', 'eq', 'filter', 'orderby', 'over', 'partition']);

/** Splits SQL or OData text into quoted values, names (without brackets, quotes and prefixes) and symbols. */
function tokenize(text: string): Token[] | undefined {
  const tokens: Token[] = [];
  const pattern = /\/\*[\s\S]*?\*\/|--[^\n]*|N?'((?:[^']|'')*)'|((?:\[[^\]]+\]|"[^"]+"|[A-Za-z_][\w-]*)(?:\s*\.\s*(?:\[[^\]]+\]|"[^"]+"|[A-Za-z_][\w-]*))*)|<>|!=|<=|>=|==|\|\||'|[^\s]/gy;
  while (pattern.lastIndex < text.length) {
    if (/\s/.test(text[pattern.lastIndex])) {
      pattern.lastIndex++;
      continue;
    }
    const m = pattern.exec(text);
    if (!m || m[0] === "'") return undefined;
    if (m[0].startsWith('/*') || m[0].startsWith('--')) continue;
    if (m[1] !== undefined) tokens.push({ kind: 'literal', text: m[1].replace(/''/g, "'") });
    else if (m[2] !== undefined) tokens.push({ kind: 'name', text: m[2].split('.').at(-1)!.trim().replace(/^[["]|[\]"]$/g, '').toLowerCase() });
    else tokens.push({ kind: 'symbol', text: m[0] });
  }
  return tokens;
}

/** The text as written, and as it reads once URL encoding is taken off. */
function readings(text: string): string[] {
  const all = new Set([text, text.replace(/\+/g, ' ')]);
  for (const start of [...all]) {
    let at = start;
    for (let i = 0; i < 2; i++) {
      try {
        at = decodeURIComponent(at);
      } catch {
        break;
      }
      all.add(at);
    }
  }
  return [...all];
}

/** Whether what `tokens` say about the company field keeps to `company`. */
function comparesOnlyWith(tokens: Token[], company: string): boolean {
  const same = (t: Token | undefined): boolean => t?.kind === 'literal' && t.text.trim().toLowerCase() === company;
  const is = (t: Token | undefined, text: string): boolean => t !== undefined && t.kind !== 'literal' && t.text === text;
  /** For each open bracket: the function it belongs to, and whether a `not` stands before it. */
  const open: Array<{ fn?: string; negated: boolean }> = [];
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (is(t, '(')) {
      const before = tokens[i - 1];
      open.push({ negated: is(before, 'not'), ...(before?.kind === 'name' && !KEYWORDS.has(before.text) ? { fn: before.text } : {}) });
      continue;
    }
    if (is(t, ')')) {
      open.pop();
      continue;
    }
    if (t.kind !== 'name' || t.text !== COMPANY_FIELD) continue;
    let after = i + 1;
    while (is(tokens[after], ')')) after++;
    let before = i - 1;
    while (is(tokens[before], '(') || (before >= 0 && is(tokens[before + 1], '(') && tokens[before].kind === 'name' && HARMLESS.has(tokens[before].text))) before--;
    const next = tokens[after]?.kind === 'literal' ? undefined : tokens[after]?.text;
    const previous = tokens[before]?.kind === 'literal' ? undefined : tokens[before]?.text;
    let compared = false;

    if (next !== undefined && EQUALS.has(next)) {
      let value = after + 1;
      while (is(tokens[value], '(')) value++;
      const v = tokens[value];
      if (v?.kind === 'literal') {
        if (!same(v) || is(tokens[value + 1], '+') || is(tokens[value + 1], '||')) return false;
        compared = true;
      } else if (v?.kind !== 'name' || is(tokens[value + 1], '(') || ['select', 'case'].includes(v.text)) return false;
    } else if (next === 'in') {
      if (!is(tokens[after + 1], '(')) return false;
      let value = after + 2;
      for (; tokens[value] && !is(tokens[value], ')'); value++) {
        if (!is(tokens[value], ',') && !same(tokens[value])) return false;
      }
      compared = true;
    } else if (next !== undefined && COMPARES.has(next)) {
      // `dataAreaId+eq+'x'` is an address with + for a space: its other reading is the one to check.
      if (!(next === '+' && ['eq', 'ne', 'desc', 'asc', 'in'].includes(tokens[after + 1]?.text ?? ''))) return false;
    }

    if (previous !== undefined && (EQUALS.has(previous) || COMPARES.has(previous) || previous === 'in')) {
      let value = before - 1;
      while (is(tokens[value], ')')) value--;
      if (tokens[value]?.kind === 'literal') {
        if (!EQUALS.has(previous) || !same(tokens[value])) return false;
        compared = true;
      } else if (previous === 'not') return false;
    }

    if (compared && open.some((o) => o.negated)) return false;
    // Inside a function the comparison is the function's own, such as startswith(dataAreaId,'gb'). A record's key,
    // VendorsV2(dataAreaId='usmf',…), was compared above.
    const inside = open.at(-1)?.fn;
    if (!compared && inside && !HARMLESS.has(inside)) return false;
  }
  return true;
}

/** Whether a filter holds only for `company`: one of the parts it joins with `and` says so. */
function limitedTo(tokens: Token[], company: string): boolean {
  const parts: Token[][] = [[]];
  let depth = 0;
  for (const t of tokens) {
    if (t.kind === 'symbol' && t.text === '(') depth++;
    else if (t.kind === 'symbol' && t.text === ')' && --depth < 0) return false;
    if (!depth && t.kind === 'name' && t.text === 'or') return false;
    if (!depth && t.kind === 'name' && t.text === 'and') parts.push([]);
    else parts.at(-1)!.push(t);
  }
  if (depth) return false;
  return parts.some((part) => {
    if (part[0]?.kind === 'symbol' && part[0].text === '(') {
      // `(a) = (b)` is not one group: its inside is then unbalanced, and refused above.
      return part.at(-1)?.text === ')' && limitedTo(part.slice(1, -1), company);
    }
    const [field, equals, value] = part;
    return part.length === 3 && field.kind === 'name' && field.text === COMPANY_FIELD && equals.kind === 'name' && equals.text === 'eq'
      && value.kind === 'literal' && value.text.trim().toLowerCase() === company;
  });
}

/** Every text in the arguments, with the name of the argument that holds it. */
function textsOf(value: unknown, name = '', out: Array<{ name: string; value: unknown }> = []): Array<{ name: string; value: unknown }> {
  if (Array.isArray(value)) for (const v of value) textsOf(v, name, out);
  else if (value && typeof value === 'object') for (const [k, v] of Object.entries(value)) textsOf(v, k, out);
  else out.push({ name, value });
  return out;
}

/** Why a data call would leave the test's company, or undefined when it stays there (or no company is set). */
export function outsideCompany(args: Record<string, unknown>, legalEntity: string | undefined): string | undefined {
  const company = legalEntity?.trim().toLowerCase();
  if (!company) return undefined;
  const other = `it reads outside this test's legal entity (${legalEntity}); compare dataAreaId only with '${legalEntity}'`;
  const across = `cross-company=true needs a $filter that starts with dataAreaId eq '${legalEntity}' and, this test's legal entity`;
  const all = textsOf(args);
  const texts: string[] = [];
  let crossCompany = false;
  for (const { name, value } of all) {
    if (CROSS_COMPANY_ARGUMENT.test(name) && /^(?:true|1)$/i.test(String(value))) crossCompany = true;
    if (typeof value !== 'string' || !value.trim()) continue;
    if (COMPANY_ARGUMENT.test(name) && value.trim().toLowerCase() !== company) return other;
    texts.push(value);
  }
  let limited = false;
  for (const text of texts) {
    for (const reading of readings(text)) {
      if (CROSS_COMPANY.test(reading)) crossCompany = true;
      if (!/dataareaid|cross-company/i.test(reading)) continue;
      const tokens = tokenize(reading);
      if (!tokens || !comparesOnlyWith(tokens, company)) return other;
    }
  }
  if (!crossCompany) return undefined;
  for (const { name, value } of all) {
    if (typeof value !== 'string') continue;
    // One record by its key, VendorsV2(dataAreaId='usmf',…): the value was checked above.
    if (/^[\w/]+\(\s*(?:[^']*'[^']*'\s*,\s*)*dataAreaId\s*=\s*'[^']*'/i.test(value.trim())) limited = true;
    const options = value.split('&').map((part) => readings(part).at(-1)!);
    const filters = options.flatMap((part) => /^\??\s*\$?filter\s*=([\s\S]*)$/i.exec(part)?.[1] ?? []);
    if (/^\$?filter$/i.test(name)) filters.push(readings(value).at(-1)!);
    if (filters.length > 1 || (filters.length === 1 && !limitedTo(tokenize(filters[0]) ?? [], company))) return across;
    if (filters.length) limited = true;
  }
  return limited ? undefined : across;
}
