import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import vm from 'node:vm';
import { FORMS_IN_PAGE, OpenedPages, readForms } from './opened-pages.js';

const BASE = 'https://fo.sandbox.operations.dynamics.com';
const page = (mi: string, title: string | undefined = `${mi} caption -- Finance and Operations`) => ({ url: `${BASE}/?cmp=USMF&mi=${mi}`, ...(title ? { title } : {}) });
const untitled = (mi: string) => ({ url: `${BASE}/?cmp=USMF&mi=${mi}` });
const DASHBOARD = 'Dashboard -- Finance and Operations';

function tracker(): OpenedPages {
  const t = new OpenedPages(BASE);
  t.startCase();
  return t;
}

describe('OpenedPages', () => {
  it('lists each menu item once, in the order first opened, whatever its case', () => {
    const t = tracker();
    for (const mi of ['VendTableListPage', 'PurchTableListPage', 'vendtablelistpage', 'PurchTable']) t.see(page(mi));
    assert.deepEqual(t.list().menuItems, ['VendTableListPage', 'PurchTableListPage', 'PurchTable']);
  });

  it('keeps the type prefix of an action or output menu item', () => {
    const t = tracker();
    t.see(page('action:PurchFormLetter_Confirm'));
    assert.deepEqual(t.list().menuItems, ['action:PurchFormLetter_Confirm']);
  });

  it('ignores pages outside the configured F&O address, URLs without a menu item and malformed names', () => {
    const t = tracker();
    t.see({ url: 'https://login.microsoftonline.com/?mi=VendTableListPage' });
    t.see({ url: `${BASE}/?cmp=USMF`, title: DASHBOARD });
    t.see({ url: `${BASE}/?mi=${encodeURIComponent('*/ evil')}`, title: 'x' });
    t.see({ url: 'about:blank' });
    t.see(undefined);
    assert.deepEqual(t.list().menuItems, []);
  });

  it('does not count a page the server answered with an error', () => {
    const t = tracker();
    t.see({ ...page('Nope'), status: 404 }, true);
    assert.deepEqual(t.list().menuItems, []);
  });

  it('drops a menu item F&O does not have: it shows the dashboard instead', () => {
    const t = tracker();
    t.see(untitled('NoSuchItem'), true);
    t.see(page('NoSuchItem', DASHBOARD));
    assert.deepEqual(t.list().menuItems, []);
    t.see(untitled('NoSuchItem2'), true);
    t.see(page('DefaultDashboard', DASHBOARD));
    assert.deepEqual(t.list().menuItems, ['DefaultDashboard']);
  });

  it('keeps a form that did load when the test goes back to the dashboard afterwards', () => {
    const t = tracker();
    t.see(untitled('VendTableListPage'), true);
    t.see(page('VendTableListPage'));
    t.see(page('DefaultDashboard', DASHBOARD));
    assert.deepEqual(t.list().menuItems, ['VendTableListPage', 'DefaultDashboard']);
  });

  it('does not credit a case with the form the previous case left open, unless the case opens it', () => {
    const t = tracker();
    t.see(page('CustTableListPage'));
    t.startCase();
    t.see(page('CustTableListPage'));
    assert.deepEqual(t.list().menuItems, [], 'still the page the last case left');
    t.see(page('VendTableListPage'));
    t.see(page('CustTableListPage'));
    assert.deepEqual(t.list().menuItems, ['VendTableListPage', 'CustTableListPage']);

    t.startCase();
    t.see(page('CustTableListPage'), true);
    assert.deepEqual(t.list().menuItems, ['CustTableListPage'], 'navigated to on purpose');
  });

  it('stops adding to the case once it is over, but still knows which form was left open', () => {
    const t = tracker();
    t.see(page('PurchTable'));
    t.stop();
    t.see(page('PurchTableListPage'));
    assert.deepEqual(t.list().menuItems, ['PurchTable']);
    t.startCase();
    t.see(page('PurchTableListPage'));
    assert.deepEqual(t.list().menuItems, []);
  });
});

const shown = (...names: string[]) => names.map((name) => ({ name, shown: true }));

describe('forms and dialogs (data-dyn-form-name)', () => {
  it('lists forms and dialogs that share one page URL, each once', () => {
    const t = tracker();
    t.see(page('PurchTableListPage'));
    t.seeForms(shown('PurchTableListPage'));
    t.see(page('PurchTableListPage'));
    t.seeForms(shown('PurchTableListPage', 'PurchCreateOrder'));
    t.seeForms(shown('PurchTable'));
    assert.deepEqual(t.list(), { menuItems: ['PurchTableListPage'], forms: ['PurchTableListPage', 'PurchCreateOrder', 'PurchTable'] });
  });

  it('has no form list when the page was never read, and an empty one when it held no form', () => {
    const t = tracker();
    assert.equal(t.list().forms, undefined);
    t.seeForms([]);
    assert.deepEqual(t.list().forms, []);
  });

  it('leaves out forms that are in the page but hidden', () => {
    const t = tracker();
    t.seeForms([{ name: 'SalesTable', shown: true }, { name: 'SalesTableListPage', shown: false }]);
    assert.deepEqual(t.list().forms, ['SalesTable']);
  });

  it('does not credit a case with forms the previous case left open, also when they come back from behind a dialog', () => {
    const t = tracker();
    t.seeForms(shown('CustTable'));
    t.startCase();
    t.seeForms(shown('CustTable'));
    t.seeForms([{ name: 'CustTable', shown: false }, { name: 'CustAddress', shown: true }]);
    t.seeForms(shown('CustTable'));
    assert.deepEqual(t.list().forms, ['CustAddress']);
    t.see(page('CustTable'), true);
    t.seeForms(shown('CustTable'));
    assert.deepEqual(t.list().forms, ['CustAddress', 'CustTable'], 'opened again by navigation');
  });

  /** A minimal DOM: just what FORMS_IN_PAGE asks of an element. */
  function dom(els: Array<{ name: string; role?: string; dynRole?: string; hidden?: boolean; ariaHidden?: boolean; nested?: boolean }>) {
    const nodes = els.map((e) => ({
      getAttribute: (a: string) => ({ 'data-dyn-form-name': e.name, role: e.role, 'data-dyn-role': e.dynRole, 'aria-hidden': e.ariaHidden ? 'true' : undefined } as Record<string, string | undefined>)[a] ?? null,
      getClientRects: () => (e.hidden ? [] : [{}]),
      parentElement: { closest: () => (e.nested ? {} : null) },
    }));
    return JSON.parse(JSON.stringify(vm.runInNewContext(`(${FORMS_IN_PAGE})()`, { document: { querySelectorAll: () => nodes }, getComputedStyle: () => ({ visibility: 'visible' }) })));
  }

  it('reads forms and dialogs from the page, not lookups, filters or parts inside a form', () => {
    const found = readForms(dom([
      { name: 'SalesTableListPage', dynRole: 'Form', ariaHidden: true }, { name: 'SalesTable', dynRole: 'Form' }, { name: 'SalesCreateOrder', role: 'dialog', nested: true },
      { name: 'Lookup1', dynRole: 'Popup' }, { name: 'SalesTable_SalesId', dynRole: 'ColumnHeaderPopup' }, { name: 'CustStatPart', nested: true }, { name: 'Old', hidden: true }, { name: 'bad name */' },
    ]));
    assert.deepEqual(found, [{ name: 'SalesTableListPage', shown: false }, { name: 'SalesTable', shown: true }, { name: 'SalesCreateOrder', shown: true }, { name: 'Old', shown: false }]);
  });

  it('treats anything else the page returns as not read', () => {
    for (const bad of [undefined, null, false, {}, 'x']) assert.equal(readForms(bad), undefined);
    assert.deepEqual(readForms([{ name: 'A b', shown: true }, null, { name: 'SalesTable' }]), [{ name: 'SalesTable', shown: false }]);
  });
});
