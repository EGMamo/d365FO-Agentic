import { normalizeCaption } from '../d365fo/navigation.js';

/** Words that do not identify a prerequisite. */
const SKIP_WORDS = new Set([
  'that', 'this', 'with', 'from', 'have', 'been', 'will', 'into', 'only', 'than', 'then', 'them',
  'they', 'your', 'when', 'where', 'which', 'while', 'after', 'before', 'about', 'their', 'there',
  'these', 'those', 'under', 'also', 'does', 'each', 'same', 'such', 'must', 'need', 'step', 'case',
  'form', 'page', 'already', 'value',
]);

const SECRET_FIELD = /password|secret|token|credential/i;

export interface RecordedRow {
  key: string;
  value: string;
  /** The step words the row contained, in order. */
  phrase: string;
}

function sameWord(a: string, b: string): boolean {
  if (a === b) return true;
  const [shorter, longer] = a.length <= b.length ? [a, b] : [b, a];
  return shorter.length >= 4 && longer.startsWith(shorter);
}

function contentWords(text: string): string[] {
  return normalizeCaption(text).split(' ').filter((word) => word.length >= 4 && !SKIP_WORDS.has(word));
}

function containsInOrder(tokens: string[], words: string[]): boolean {
  let at = 0;
  for (const word of words) {
    let found = -1;
    for (let i = at; i < tokens.length; i++) {
      if (sameWord(tokens[i], word)) {
        found = i;
        break;
      }
    }
    if (found < 0) return false;
    at = found + 1;
  }
  return true;
}

/** The longest run of consecutive step words that a field value contains, in order. */
function matchingPhrase(value: string, words: string[]): string[] | undefined {
  const tokens = normalizeCaption(value).split(' ').filter(Boolean);
  const least = words.length === 1 ? 1 : 2;
  let best: string[] | undefined;
  for (let start = 0; start < words.length; start++) {
    for (let end = words.length; end > start; end--) {
      const phrase = words.slice(start, end);
      if (phrase.length < least) continue;
      if (best && phrase.length <= best.length) continue;
      if (containsInOrder(tokens, phrase)) best = phrase;
    }
  }
  return best;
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

function parameterKey(step: string, phrase: string[]): string | undefined {
  const phraseWords = phrase;
  let best: { name: string; score: number } | undefined;
  for (const match of step.matchAll(/@([A-Za-z][A-Za-z0-9]*)/g)) {
    const at = match.index ?? 0;
    const window = `${step.slice(Math.max(0, at - 80), at)} ${match[1].replace(/([a-z])([A-Z])/g, '$1 $2')}`;
    const near = contentWords(window);
    const score = phraseWords.filter((word) => near.some((token) => sameWord(word, token))).length;
    if (score > 0 && (!best || score > best.score)) best = { name: match[1], score };
  }
  return best?.name;
}

/**
 * A row whose fields contain the words of the current step.
 * The recorded value is that field. A parameter named beside those words is the key when the step has one.
 */
export function matchingRow(step: string, resultText: string): RecordedRow | undefined {
  const words = contentWords(step);
  if (!words.length) return undefined;
  let best: { phrase: string[]; field: string; value: string } | undefined;
  for (const row of queryRows(resultText)) {
    for (const [field, raw] of Object.entries(row)) {
      if (typeof raw !== 'string' || !raw.trim() || SECRET_FIELD.test(field) || SECRET_FIELD.test(raw)) continue;
      if (/^\d+$/.test(raw.trim())) continue;
      const phrase = matchingPhrase(raw, words);
      if (!phrase) continue;
      if (best && phrase.length <= best.phrase.length) continue;
      best = { phrase, field, value: raw.trim() };
    }
  }
  if (!best) return undefined;
  const key = parameterKey(step, best.phrase) ?? best.field.replace(/[^A-Za-z0-9]+/g, '');
  if (!key) return undefined;
  return { key, value: best.value, phrase: best.phrase.join(' ') };
}

/** A later lookup whose arguments still contain the words that were recorded. */
export function searchesRecordedPrerequisite(toolName: string, args: Record<string, unknown>, phrase: string): boolean {
  if (!/(?:^|__)(?:browser_find|d365_open_menu_item)$/.test(toolName) && !/^(?:d365_odata_query|d365__data_find_entities(?:_sql)?|d365_open_menu_item)$/.test(toolName)) return false;
  const words = phrase.split(' ').filter(Boolean);
  if (!words.length) return false;
  const blob = Object.values(args).filter((value): value is string => typeof value === 'string').join(' ');
  return containsInOrder(normalizeCaption(blob).split(' ').filter(Boolean), words);
}

export function recordedRowNote(row: RecordedRow): string {
  return `Recorded ${row.value} as ${row.key}. It contains the words of this step. Continue the step on the form already open. Do not search again for this prerequisite.`;
}
