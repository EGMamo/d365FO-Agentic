import { normalizeCaption } from '../d365fo/navigation.js';
import { dataQuerySignature } from './run-guard.js';

/** Words that do not identify a record. */
const SKIP_WORDS = new Set([
  'that', 'this', 'with', 'from', 'have', 'been', 'will', 'into', 'only', 'than', 'then', 'them',
  'they', 'your', 'when', 'where', 'which', 'while', 'after', 'before', 'about', 'their', 'there',
  'these', 'those', 'under', 'also', 'does', 'each', 'same', 'such', 'must', 'need', 'step', 'case',
  'form', 'page', 'already', 'value',
]);

/** Suffixes that do not say what kind of record an entity is. */
const GENERIC_KIND = new Set(['table', 'tables', 'entity', 'entities', 'data', 'header', 'headers', 'line', 'lines', 'set', 'sets']);

const SECRET_FIELD = /password|secret|token|credential/i;

export interface RecordedRow {
  key: string;
  value: string;
  /** The lookup text the row's identifying field matched, as a whole. */
  phrase: string;
  /** The query this row answers. A different signature is a different lookup. */
  signature: string;
}

function sameWord(a: string, b: string): boolean {
  if (a === b) return true;
  const [shorter, longer] = a.length <= b.length ? [a, b] : [b, a];
  return shorter.length >= 4 && longer.startsWith(shorter);
}

function tokens(text: string): string[] {
  return normalizeCaption(text).split(' ').filter(Boolean);
}

/** Words that name a slot, not the record. */
const GENERIC_NAME = new Set(['name', 'number', 'account', 'date', 'comment', 'text', 'code']);

/**
 * `phrase` appears in full inside `text`, as consecutive words.
 * One word is not a phrase.
 */
function containsPhrase(text: string, phrase: string): boolean {
  const hay = tokens(text);
  const needle = tokens(phrase);
  if (needle.length < 2 || hay.length < needle.length) return false;
  for (let i = 0; i <= hay.length - needle.length; i++) {
    if (needle.every((word, offset) => sameWord(hay[i + offset], word))) return true;
  }
  return false;
}

/** The name appears in the text, or the text appears in the name. A shared word does not count. */
function phraseFits(phrase: string, value: string): boolean {
  return containsPhrase(value, phrase) || containsPhrase(phrase, value);
}

function queryRows(text: string): Record<string, unknown>[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return [];
  }
  const rows: Record<string, unknown>[] = [];
  const visit = (node: unknown): void => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) return;
    const record = node as Record<string, unknown>;
    for (const key of ['Value', 'value'] as const) {
      const list = record[key];
      if (!Array.isArray(list)) continue;
      for (const item of list) {
        if (item && typeof item === 'object' && !Array.isArray(item)) rows.push(item as Record<string, unknown>);
      }
    }
    for (const value of Object.values(record)) {
      if (value && typeof value === 'object') visit(value);
    }
  };
  visit(parsed);
  return rows;
}

function argText(args: Record<string, unknown>, keys: string[]): string {
  for (const key of keys) {
    const value = args[key];
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return '';
}

/** The entity or table the query reads. */
function lookupEntity(toolName: string, args: Record<string, unknown>): string {
  if (/_sql$/.test(toolName)) {
    const sql = argText(args, ['sqlExpression', 'sql', 'query']);
    return sql.match(/\bfrom\s+([A-Za-z_][\w]*)/i)?.[1] ?? '';
  }
  return argText(args, ['entity', 'entityName', 'entityType']);
}

function kindWords(entity: string): string[] {
  const split = entity.replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/[_\d]+/g, ' ');
  return tokens(split).filter((word) => word.length >= 4 && !GENERIC_KIND.has(word) && !SKIP_WORDS.has(word));
}

/** The step is looking up this kind when its words contain the entity name as a whole. */
function stepLooksUpKind(step: string, entity: string): boolean {
  const kind = kindWords(entity);
  if (!kind.length) return false;
  const words = tokens(step);
  for (let i = 0; i <= words.length - kind.length; i++) {
    if (kind.every((word, offset) => sameWord(words[i + offset], word))) return true;
  }
  return false;
}

/** A quoted comparison whose text is one whole phrase, not a fragment with an internal wildcard. */
function lookupPhrases(toolName: string, args: Record<string, unknown>): Array<{ field: string; phrase: string }> {
  const text = /_sql$/.test(toolName)
    ? argText(args, ['sqlExpression', 'sql', 'query'])
    : argText(args, ['filter', 'filterExpression', 'criteria']);
  const found: Array<{ field: string; phrase: string }> = [];
  const pattern = /(?:[\w]+\.)?([A-Za-z_][\w]*)\s*(?:=|like|eq)\s*'([^']*)'|contains\s*\(\s*(?:[\w]+\.)?([A-Za-z_][\w]*)\s*,\s*'([^']*)'\s*\)/gi;
  for (const match of text.matchAll(pattern)) {
    const field = match[1] || match[3] || '';
    const raw = (match[2] || match[4] || '').trim();
    if (!field || !raw) continue;
    if (raw.includes('%') && !/^%[^%]+%$/.test(raw)) continue;
    const phrase = raw.replace(/^%+|%+$/g, '').trim();
    if (!phrase) continue;
    found.push({ field, phrase });
  }
  return found;
}

function fieldValue(row: Record<string, unknown>, field: string): string | undefined {
  const found = Object.entries(row).find(([key]) => key.toLowerCase() === field.toLowerCase());
  if (!found || typeof found[1] !== 'string') return undefined;
  const value = found[1].trim();
  if (!value || SECRET_FIELD.test(field) || SECRET_FIELD.test(value) || /^\d+$/.test(value)) return undefined;
  return value;
}

function nameWords(text: string): string[] {
  return tokens(text).filter((word) => word.length >= 4 && !GENERIC_NAME.has(word) && !SKIP_WORDS.has(word));
}

/** The names this step asks to find: a parameter, and the words written beside it. Not every word in the step. */
function askedNames(step: string): string[] {
  const names: string[] = [];
  for (const match of step.matchAll(/@([A-Za-z][A-Za-z0-9]*)/g)) {
    const fromParameter = nameWords(match[1].replace(/([a-z0-9])([A-Z])/g, '$1 $2'));
    if (fromParameter.length >= 2) names.push(fromParameter.join(' '));
    const at = match.index ?? 0;
    const clause = step.slice(0, at).split(/[.;:\n]/).pop() ?? '';
    const beside = nameWords(clause);
    if (beside.length >= 2) names.push(beside.join(' '));
  }
  return names;
}

function parameterKey(step: string, value: string): string | undefined {
  for (const match of step.matchAll(/@([A-Za-z][A-Za-z0-9]*)/g)) {
    const split = match[1].replace(/([a-z0-9])([A-Z])/g, '$1 $2');
    if (phraseFits(split, value)) return match[1];
  }
  return undefined;
}

const NAME_FIELDS = new Set(['name', 'title', 'description', 'label']);

/**
 * A row the current step was looking up.
 * The name the step asks to find, or the lookup text, appears in full in the row's identifying text,
 * or that text appears in full in the lookup. One shared word is not a match.
 */
export function matchingRow(step: string, toolName: string, args: Record<string, unknown>, resultText: string): RecordedRow | undefined {
  const signature = dataQuerySignature(toolName, args);
  const entity = lookupEntity(toolName, args);
  if (!signature || !stepLooksUpKind(step, entity)) return undefined;
  const phrases = [
    ...askedNames(step),
    ...lookupPhrases(toolName, args).map((lookup) => lookup.phrase).filter((phrase) => tokens(phrase).length >= 2),
  ];
  if (!phrases.length) return undefined;
  let best: { field: string; phrase: string; value: string; extra: number } | undefined;
  for (const row of queryRows(resultText)) {
    const values: Array<{ field: string; value: string }> = [];
    for (const lookup of lookupPhrases(toolName, args)) {
      const value = fieldValue(row, lookup.field);
      if (value) values.push({ field: lookup.field, value });
    }
    for (const field of Object.keys(row)) {
      if (!NAME_FIELDS.has(field.toLowerCase()) || values.some((item) => item.field.toLowerCase() === field.toLowerCase())) continue;
      const value = fieldValue(row, field);
      if (value) values.push({ field, value });
    }
    for (const item of values) {
      for (const phrase of phrases) {
        if (!phraseFits(phrase, item.value)) continue;
        const extra = Math.abs(tokens(item.value).length - tokens(phrase).length);
        if (best && (extra > best.extra || (extra === best.extra && tokens(phrase).length <= tokens(best.phrase).length))) continue;
        best = { field: item.field, phrase, value: item.value, extra };
      }
    }
  }
  if (!best) return undefined;
  const key = parameterKey(step, best.value) ?? best.field.replace(/[^A-Za-z0-9]+/g, '');
  if (!key) return undefined;
  return { key, value: best.value, phrase: best.phrase, signature };
}

/** The same lookup that was already accepted. A different signature still runs, and so does any other tool. */
export function repeatsAcceptedLookup(toolName: string, args: Record<string, unknown>, signature: string): boolean {
  if (!signature) return false;
  return dataQuerySignature(toolName, args) === signature;
}

export function recordedRowNote(row: RecordedRow): string {
  return `Recorded ${row.value} as ${row.key}. It matches this lookup. Continue the step on the form already open. Do not search again for this lookup.`;
}
