import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { PageEvidence, readable } from './evidence.js';

const seen = (...texts: string[]): PageEvidence => {
  const e = new PageEvidence();
  for (const t of texts) e.read(1, readable('browser_snapshot', {}, t));
  return e;
};

describe('page evidence', () => {
  it('accepts a quoted text or an exact value that was read', () => {
    const e = seen('- textbox "Total" [ref=e20]: 1,250.00\n- text: Order SO-55120 is Confirmed');
    for (const observed of ['Status shows "Confirmed"', 'The header says “Order SO-55120  is confirmed”', 'Total is 1250.00', 'SO-55120.', "it reads 'Confirmed' now"])
      assert.equal(e.check(1, observed), undefined, observed);
  });

  it('refuses an observation that quotes nothing that was read', () => {
    const e = seen('- textbox "Total" [ref=e20]: 1000.50\n- text: Order SO-55120 is Confirmed');
    for (const observed of ['', 'saved', 'Status shows "Posted"', 'Total is 100', 'Total is 1000', 'SO-551', 'see e20', '"Confirm"', '"-"'])
      assert.match(e.check(1, observed) ?? '', /quote/i, observed);
  });

  it('needs a read after the last action of the step', () => {
    const e = seen('- text: Draft 7781');
    e.changed(1);
    assert.match(e.check(1, '"Draft 7781"') ?? '', /since the last action/);
    e.read(1, '- text: Posted 7781');
    assert.match(e.check(1, '"Draft 7781"') ?? '', /quote/i);
    assert.equal(e.check(1, '"Posted 7781"'), undefined);
  });

  it('keeps what an earlier step read when a later step acts, and lends the page to a step that read nothing', () => {
    const e = seen('- text: Draft 7781');
    assert.equal(e.check(2, '"Draft 7781"'), undefined, 'the page has not changed since');
    e.changed(2);
    assert.equal(e.check(1, '"Draft 7781"'), undefined);
    assert.match(e.check(2, '"Draft 7781"') ?? '', /since the last action/);
    assert.match(e.check(3, '"Draft 7781"') ?? '', /since the last action/);
  });

  it('accepts what a later step read for an earlier one, but not the other way round', () => {
    const e = seen('- text: Draft 7781');
    e.changed(2);
    e.read(2, '- text: Approved by Kim');
    e.changed(3);
    assert.equal(e.check(1, '"Approved by Kim"'), undefined);
    assert.match(e.check(3, '"Approved by Kim"') ?? '', /since the last action/);
  });

  it('reads the page, not the code that ran, the address, the console or an echoed search', () => {
    const text = [
      '### Ran Playwright code', '```js', "await page.getByLabel('Name').fill('Contoso 41');", '```',
      '### New console messages', '- [ERROR] trace 9912', '### Page', '- Page URL: https://x/?mi=Form42', '- Page Title: Suppliers 77',
      '### Snapshot', '```yaml', '- textbox "Name" [active] [ref=e33]: Contoso 55', '  - /url: https://x/record/881', '```',
    ].join('\n');
    const out = readable('browser_type', {}, text);
    for (const gone of ['Contoso 41', '9912', 'Form42', 'e33', '881']) assert.ok(!out.includes(gone), gone);
    for (const kept of ['Contoso 55', 'Suppliers 77']) assert.ok(out.includes(kept), kept);
    assert.equal(readable('browser_find', { text: 'INV-9' }, 'No matches found for "INV-9"').trim(), '');
    assert.ok(!readable('browser_find', { regex: 'a|INV-9' }, 'Found 1 match for /a|INV-9/:\n- text: a').includes('INV-9'));
    assert.equal(readable('browser_click', {}, '### Snapshot\n- [Snapshot](out/page-2026-12-25.yml)'), '');
    assert.equal(readable('browser_console_messages', {}, 'INV-9'), '');
    assert.equal(readable('browser_wait_for', { textGone: 'INV-9' }, '### Result\nWaited for INV-9').trim(), '');
  });

  it('counts what a browser check confirmed', () => {
    assert.match(readable('browser_verify_text_visible', { text: 'INV-9 posted' }, '### Result\nDone'), /INV-9 posted/);
    assert.match(readable('browser_verify_value', { element: 'Total', value: '12.50' }, '### Result\nDone'), /12\.50/);
    assert.match(readable('browser_wait_for', { text: 'Posting done' }, '### Result\nWaited for Posting done'), /Posting done/);
  });
});
