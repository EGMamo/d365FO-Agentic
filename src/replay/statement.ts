import { statements } from './spec.js';

/**
 * The statements a recording may hold: what the recorded browser tools write, and what the app adds (its own wait,
 * data and captured values). A recording is run as code later, so anything outside this list is not saved or replayed.
 */

const LOCATORS = new Set([
  'getByTestId', 'getByRole', 'getByText', 'getByLabel', 'getByPlaceholder', 'getByAltText', 'getByTitle', 'locator', 'frameLocator', 'contentFrame',
  'first', 'last', 'nth', 'filter', 'and', 'or', 'describe',
]);
const ACTIONS = new Set([
  'click', 'dblclick', 'fill', 'clear', 'press', 'pressSequentially', 'selectOption', 'check', 'uncheck', 'setChecked', 'hover', 'focus', 'blur',
  'scrollIntoViewIfNeeded', 'dragTo', 'waitFor',
]);
const PAGE_ACTIONS = new Set(['goBack', 'goForward', 'reload', 'close', 'setViewportSize', 'waitForTimeout', 'waitForLoadState']);
const KEYBOARD = new Set(['press', 'type', 'down', 'up']);
const MATCHERS = new Set([
  'toBeVisible', 'toBeHidden', 'toBeChecked', 'toBeEnabled', 'toBeDisabled', 'toBeEditable', 'toBeEmpty', 'toBeFocused', 'toHaveValue', 'toHaveValues',
  'toHaveText', 'toContainText', 'toHaveCount', 'toHaveAttribute', 'toHaveTitle', 'toHaveURL', 'toMatchAriaSnapshot',
]);

const IDENT = /[A-Za-z_$][\w$]*/y;
const STRING = /'(?:[^'\\\r\n\u2028\u2029]|\\[^\r\n\u2028\u2029])*'|"(?:[^"\\\r\n\u2028\u2029]|\\[^\r\n\u2028\u2029])*"/y;
const NUMBER = /-?\d+(?:\.\d+)?(?![\w$.])/y;
const REGEX = /\/(?![/*])(?:[^\\/[\r\n\u2028\u2029]|\\[^\r\n\u2028\u2029]|\[(?:[^\]\\\r\n\u2028\u2029]|\\[^\r\n\u2028\u2029])*\])+\/[a-z]*/y;
const TEMPLATE_TEXT = /(?:[^`\\$]|\\[\s\S]|\$(?!\{))*/y;
/** A page address on the web, relative to the F&O address, or a blank page. */
const WEB_ADDRESS = /^['"`](?:https?:\/\/|\.?\/(?!\/)|about:blank['"`])/i;

class Refused extends Error {}

/** Reads one statement from left to right; anything unexpected throws `Refused`. */
class Reader {
  private at = 0;
  constructor(private readonly src: string) {}

  private space(): void {
    while (/\s/.test(this.src[this.at] ?? '')) this.at++;
  }

  private match(re: RegExp): string | undefined {
    this.space();
    re.lastIndex = this.at;
    const found = re.exec(this.src)?.[0];
    if (found !== undefined) this.at += found.length;
    return found;
  }

  private has(token: string): boolean {
    this.space();
    if (!this.src.startsWith(token, this.at)) return false;
    this.at += token.length;
    return true;
  }

  private expect(...tokens: string[]): void {
    for (const token of tokens) if (!this.has(token)) throw new Refused();
  }

  private word(): string {
    const word = this.match(IDENT);
    if (!word) throw new Refused();
    return word;
  }

  /** `data.name`, `vars.name` or the same with a quoted name. */
  private reference(object: string): void {
    if (object !== 'data' && object !== 'vars') throw new Refused();
    if (this.has('.')) this.word();
    else {
      this.expect('[');
      if (!this.match(STRING)) throw new Refused();
      this.expect(']');
    }
  }

  private template(): void {
    for (this.at++; ; ) {
      TEMPLATE_TEXT.lastIndex = this.at;
      this.at += TEMPLATE_TEXT.exec(this.src)![0].length;
      if (this.src[this.at] === '`') { this.at++; return; }
      if (!this.src.startsWith('${', this.at)) throw new Refused();
      this.at += 2;
      this.reference(this.word());
      this.expect('}');
    }
  }

  private value(): void {
    this.space();
    if (this.src[this.at] === '`') return this.template();
    if (this.match(STRING) || this.match(NUMBER) || this.match(REGEX)) return;
    if (this.has('[')) return this.list(']', () => this.value());
    if (this.has('{')) {
      return this.list('}', () => {
        if (!this.match(STRING)) this.word();
        this.expect(':');
        this.value();
      });
    }
    const word = this.word();
    if (word === 'page') this.locator();
    else if (!['true', 'false', 'null', 'undefined'].includes(word)) this.reference(word);
  }

  private list(end: string, item: () => void): void {
    if (this.has(end)) return;
    do item(); while (this.has(','));
    this.expect(end);
  }

  private args(): void {
    this.expect('(');
    this.list(')', () => this.value());
  }

  /** The `.getBy…()` calls after `page`. Returns the first name that is not one, with its dot already read. */
  private chain(): { steps: number; next?: string } {
    for (let steps = 0; ; steps++) {
      if (!this.has('.')) return { steps };
      const name = this.word();
      if (!LOCATORS.has(name)) return { steps, next: name };
      this.args();
    }
  }

  private locator(): void {
    const { steps, next } = this.chain();
    if (!steps || next) throw new Refused();
  }

  private onPage(): 'run' | 'drop' {
    const { steps, next } = this.chain();
    if (!next) throw new Refused();
    if (next === 'screenshot') { this.args(); return 'drop'; }
    if (steps) {
      if (!ACTIONS.has(next)) throw new Refused();
    } else if (next === 'goto') {
      const args = this.at;
      this.expect('(');
      this.space();
      if (!WEB_ADDRESS.test(this.src.slice(this.at))) throw new Refused();
      this.at = args;
    } else if (next === 'keyboard') {
      this.expect('.');
      if (!KEYBOARD.has(this.word())) throw new Refused();
    } else if (!PAGE_ACTIONS.has(next)) throw new Refused();
    this.args();
    return 'run';
  }

  private check(): void {
    this.expect('(', 'page');
    if (this.chain().next) throw new Refused();
    this.expect(')', '.');
    let name = this.word();
    if (name === 'not') { this.expect('.'); name = this.word(); }
    if (!MATCHERS.has(name)) throw new Refused();
    this.args();
  }

  private statement(): 'run' | 'drop' {
    const first = this.word();
    if (first === 'vars') {
      this.reference(first);
      this.expect('=', 'await ', 'page');
      const { steps, next } = this.chain();
      if (!steps || (next !== 'inputValue' && next !== 'textContent')) throw new Refused();
      this.expect('(', ')');
      return 'run';
    }
    if (first !== 'await') throw new Refused();
    const what = this.word();
    if (what === 'page') return this.onPage();
    if (what === 'expect') this.check();
    else if (what === 'waitForD365') this.expect('(', 'page', ')');
    else if (what === 'new') {
      this.expect('Promise', '(', 'f', '=>', 'setTimeout', '(', 'f', ',');
      if (!this.match(NUMBER)) throw new Refused();
      this.expect('*', '1000', ')', ')');
    } else throw new Refused();
    return 'run';
  }

  read(): 'run' | 'drop' {
    const kind = this.statement();
    this.has(';');
    this.space();
    if (this.at !== this.src.length) throw new Refused();
    return kind;
  }
}

/** Whether a statement may be run from a recording, is left out without loss (a comment, a screenshot), or is refused. */
export function recordedStatement(source: string): 'run' | 'drop' | 'refuse' {
  const code = source.trim();
  if (code.startsWith('//')) return /[\r\n\u2028\u2029]/.test(code) ? 'refuse' : 'drop';
  try {
    return new Reader(code).read();
  } catch (e) {
    if (e instanceof Refused) return 'refuse';
    throw e;
  }
}

/** The statements of recorded lines that may run, or the first one that may not. */
export function checkRecordedLines(lines: string[]): { ok: true; lines: string[] } | { ok: false; statement: string } {
  const kept: string[] = [];
  for (const statement of statements(lines.join('\n'))) {
    const kind = recordedStatement(statement);
    if (kind === 'refuse') return { ok: false, statement: statement.trim() };
    if (kind === 'run') kept.push(statement);
  }
  return { ok: true, lines: kept };
}
