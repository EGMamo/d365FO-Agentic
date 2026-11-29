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

/** The two texts are the same phrase. A shared word, or a phrase with extra words, is not. */
function samePhrase(a: string, b: string): boolean {
  const left = tokens(a);
  const right = tokens(b);
  if (!left.length || left.length !== right.length) return false;
  return left.every((word, i) => sameWord(word, right[i]));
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

function parameterKey(step: string, phrase: string): string | undefined {
  for (const match of step.matchAll(/@([A-Za-z][A-Za-z0-9]*)/g)) {
    const name = match[1];
    const split = name.replace(/([a-z0-9])([A-Z])/g, '$1 $2');
    if (samePhrase(split, phrase)) return name;
  }
  return undefined;
}

/**
 * A row the current step was looking up.
 * The query's entity is that kind of record, and the row's identifying field equals the lookup text.
 * A shared word is not a match, and neither is a longer name that only contains the lookup.
 */
export function matchingRow(step: string, toolName: string, args: Record<string, unknown>, resultText: string): RecordedRow | undefined {
  const signature = dataQuerySignature(toolName, args);
  const entity = lookupEntity(toolName, args);
  if (!signature || !stepLooksUpKind(step, entity)) return undefined;
  let best: { field: string; phrase: string; value: string } | undefined;
  for (const row of queryRows(resultText)) {
    for (const lookup of lookupPhrases(toolName, args)) {
      const value = fieldValue(row, lookup.field);
      if (!value || !samePhrase(value, lookup.phrase)) continue;
      if (best && tokens(lookup.phrase).length <= tokens(best.phrase).length) continue;
      best = { field: lookup.field, phrase: lookup.phrase, value };
    }
  }
  if (!best) return undefined;
  const key = parameterKey(step, best.phrase) ?? best.field.replace(/[^A-Za-z0-9]+/g, '');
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
