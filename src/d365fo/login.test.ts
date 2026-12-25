import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { runInNewContext } from 'node:vm';
import { credentialEntryCode, staySignedInCode, trustedRunCodeTool } from './login.js';

const secret = 'fake-password-for-isolated-tests';
function fixture(over: { origin?: string; name?: string; type?: string; action?: string; hidden?: boolean; nested?: boolean; duplicate?: boolean; redirectOnInput?: boolean; nextButton?: boolean; pageUrl?: string; path?: string } = {}) {
  const location = { href: `${over.origin ?? 'https://login.microsoftonline.com'}${over.path ?? '/tenant/login'}`, origin: over.origin ?? 'https://login.microsoftonline.com' };
  const events: string[] = [];
  let submitted = false;
  let clicked = false;
  const form: Record<string, unknown> = { method: 'post', action: over.action ?? `${location.origin}/tenant/login`, requestSubmit() { submitted = true; } };
  if (over.nextButton) {
    const button = { form, disabled: false, getClientRects: () => [{}], click() { clicked = true; } };
    form.querySelector = (sel: string) => (sel === '#idSIButton9' ? button : null);
  }
  class Input {
    name = over.name ?? 'passwd'; type = over.type ?? 'password'; id = 'i0118';
    disabled = false; readOnly = false; isConnected = true; form = form; private stored = '';
    get value(): string { return this.stored; }
    set value(value: string) { this.stored = value; }
    getClientRects() { return over.hidden ? [] : [{}]; }
    dispatchEvent(event: { type: string }) {
      events.push(event.type);
      if (over.redirectOnInput && event.type === 'input') { location.origin = 'https://attacker.example'; form.action = 'https://attacker.example/collect'; }
      return true;
    }
  }
  const control = new Input();
  const worlds: unknown[] = [];
  const window: { top?: unknown } = {};
  window.top = over.nested ? {} : window;
  const context = {
    URL, location, window, HTMLInputElement: Input,
    Event: class { constructor(readonly type: string) {} },
    document: { querySelectorAll: () => over.duplicate ? [control, control] : [control] },
    getComputedStyle: () => ({ visibility: 'visible', display: 'block', opacity: '1' }),
  };
  return {
    control, events, worlds, submitted: () => submitted, clicked: () => clicked,
    execute: (submit = true) => runInNewContext(`(${credentialEntryCode('password', secret, submit, ['x.sandbox.operations.dynamics.com'])})`, context)({
      url: () => over.pageUrl ?? location.href,
      evaluate: (fn: (input: unknown) => unknown, input: unknown, options?: { world?: string }) => { worlds.push(options?.world); return fn(input); },
    }),
  };
}

describe('atomic credential entry', () => {
  it('fills only the real visible Microsoft password control and submits the same-origin form', async () => {
    const page = fixture();
    const result = await page.execute();
    assert.equal(page.control.value, secret);
    assert.deepEqual(page.events, ['input', 'change']);
    assert.equal(page.submitted(), true);
    assert.equal(JSON.stringify(result), '{"ok":true,"entered":"password"}');
    assert.ok(!JSON.stringify(result).includes(secret));
  });

  for (const [name, over] of Object.entries({
    'redirected attacker page': { origin: 'https://attacker.example' },
    'lookalike Microsoft host': { origin: 'https://login.microsoftonline.com.attacker.example' },
    'insecure Microsoft page': { origin: 'http://login.microsoftonline.com' },
    'business input with password description': { name: 'SearchText' },
    'wrong control type': { type: 'text' },
    'external form action': { action: 'https://attacker.example/collect' },
    'hidden control': { hidden: true },
    'nested frame': { nested: true },
    'ambiguous controls': { duplicate: true },
  })) {
    it(`refuses ${name} before filling any credential`, async () => {
      const page = fixture(over);
      await assert.rejects(page.execute(), /Credential entry refused/);
      assert.equal(page.control.value, '');
      assert.equal(page.submitted(), false);
    });
  }

  it('fills a sign-in that returns to F&O and refuses one for another application', async () => {
    const to = (url: string) => `/common/oauth2/authorize?client_id=1&redirect_uri=${encodeURIComponent(url)}`;
    const own = fixture({ path: to('https://x.sandbox.operations.dynamics.com/') });
    await own.execute();
    assert.equal(own.control.value, secret);
    for (const path of [to('https://other.example/'), to('https://login.microsoftonline.com/common/federation/oauth2'), '/common/oauth2/deviceauth', '/common/adminconsent']) {
      const page = fixture({ path });
      await assert.rejects(page.execute(), /Credential entry refused/, path);
      assert.equal(page.control.value, '');
    }
    const personal = fixture({ origin: 'https://login.live.com', path: to('https://login.microsoftonline.com/common/federation/oauth2') });
    await personal.execute();
    assert.equal(personal.control.value, secret, 'a personal account signs in by way of login.live.com');
  });

  it('runs apart from the page\'s own scripts', async () => {
    const page = fixture();
    await page.execute();
    assert.deepEqual(page.worlds, ['utility']);
  });

  for (const pageUrl of ['https://other.example/login', 'https://login.microsoftonline.com.other.example/', 'https://login.microsoftonline.com@other.example/', 'about:blank']) {
    it(`asks the browser for the address first and does not enter ${pageUrl}`, async () => {
      const page = fixture({ pageUrl });
      await assert.rejects(page.execute(), /Credential entry refused/);
      assert.deepEqual(page.worlds, [], 'nothing ran in the page');
      assert.equal(page.control.value, '');
    });
  }

  it('answers "Stay signed in?" only on the sign-in page, apart from its scripts', async () => {
    const calls: unknown[] = [];
    const run = (url: string) => runInNewContext(`(${staySignedInCode([])})`, {})({ url: () => url, evaluate: async (_fn: unknown, _input: unknown, options: unknown) => { calls.push(options); return { ok: true }; } });
    await assert.rejects(run('https://other.example/'), /Not a stay-signed-in prompt/);
    await run('https://login.microsoftonline.com/common/login');
    assert.equal(JSON.stringify(calls), '[{"world":"utility"}]');
  });

  it("presses the form's own Next button instead of submitting natively, so Microsoft's script runs", async () => {
    const page = fixture({ nextButton: true });
    await page.execute();
    assert.equal(page.clicked(), true);
    assert.equal(page.submitted(), false);
  });

  it('does not submit if the page or form changes during input events', async () => {
    const page = fixture({ redirectOnInput: true });
    await assert.rejects(page.execute(), /Credential entry refused/);
    assert.equal(page.submitted(), false);
  });
});

describe('trustedRunCodeTool', () => {
  it('prefers browser_run_code_unsafe from Playwright MCP 0.0.82+, else the legacy name', () => {
    assert.equal(trustedRunCodeTool([{ name: 'browser_run_code_unsafe' }, { name: 'browser_click' }]), 'browser_run_code_unsafe');
    assert.equal(trustedRunCodeTool([{ name: 'browser_run_code' }]), 'browser_run_code');
    assert.equal(trustedRunCodeTool([{ name: 'browser_evaluate' }]), undefined);
    assert.equal(trustedRunCodeTool(undefined), undefined);
  });
});
