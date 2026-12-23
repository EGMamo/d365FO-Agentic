import vm from 'node:vm';
import { readStepResult, type RunCode } from './replay-first.js';

// Test doubles for replay-first tests (a fake F&O page and Playwright MCP's run-code sandbox). Not used by the app.

/** A page that answers like an F&O form: control values by data-dyn-controlname, everything visible unless listed. Clicking a control in `links` changes the page URL. */
export function fakePage(values: Record<string, string> = {}, hidden: string[] = [], links: Record<string, string> = {}) {
  const calls: string[] = [];
  let current = 'about:blank';
  const locator = (desc: string, key: string): Record<string, unknown> => ({
    toString: () => desc,
    click: async () => { calls.push(`click ${desc}`); current = links[key] ?? current; },
    fill: async (v: string) => { calls.push(`fill ${desc} ${v}`); },
    press: async (k: string) => { calls.push(`press ${desc} ${k}`); },
    inputValue: async () => values[key] ?? '',
    innerText: async () => values[key] ?? '',
    textContent: async () => values[key] ?? '',
    isVisible: async () => !hidden.includes(key),
    isChecked: async () => true,
    isEnabled: async () => true,
    isDisabled: async () => false,
    count: async () => (hidden.includes(key) ? 0 : 1),
    first: () => locator(`${desc}.first()`, key),
    waitFor: async () => undefined,
  });
  const page = {
    calls,
    goto: async (url: string) => { calls.push(`goto ${url}`); current = url; },
    url: () => current,
    title: async () => 'Form -- Finance and Operations',
    /** Moves the page without a navigation of its own, as a redirect does. */
    moveTo: (url: string) => { current = url; },
    waitForLoadState: async () => undefined,
    waitForTimeout: async () => undefined,
    evaluate: async () => false,
    getByTestId: (id: string) => locator(`getByTestId('${id}')`, id),
    getByRole: (role: string, o?: { name?: string }) => locator(`getByRole('${role}', ${o?.name ?? ''})`, o?.name ?? role),
    getByText: (t: string) => locator(`getByText('${t}')`, t),
    getByLabel: (t: string) => locator(`getByLabel('${t}')`, t),
  };
  return page;
}

/** Runs code the way Playwright MCP's run-code tool does: a vm context holding only `page`, result JSON-encoded. */
export function vmRunner(page: ReturnType<typeof fakePage>): RunCode & { codes: string[] } {
  const codes: string[] = [];
  const run = (async (code: string) => {
    codes.push(code);
    const context = vm.createContext({ page });
    try {
      const fn = vm.runInContext(`(${code})`, context) as (p: unknown) => Promise<unknown>;
      const { vars, error } = readStepResult(JSON.parse(JSON.stringify(await fn(page) ?? null)));
      return error === undefined ? { ok: true, vars } : { ok: false, error };
    } catch (e) {
      return { ok: false, error: (e as Error).message };
    }
  }) as RunCode & { codes: string[] };
  run.codes = codes;
  return run;
}
