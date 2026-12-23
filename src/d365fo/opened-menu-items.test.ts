import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { OpenedMenuItems } from './opened-menu-items.js';

const BASE = 'https://fo.sandbox.operations.dynamics.com';
const page = (mi: string, title: string | undefined = `${mi} caption -- Finance and Operations`) => ({ url: `${BASE}/?cmp=USMF&mi=${mi}`, ...(title ? { title } : {}) });
const untitled = (mi: string) => ({ url: `${BASE}/?cmp=USMF&mi=${mi}` });
const DASHBOARD = 'Dashboard -- Finance and Operations';

function tracker(): OpenedMenuItems {
  const t = new OpenedMenuItems(BASE);
  t.startCase();
  return t;
}

describe('OpenedMenuItems', () => {
  it('lists each menu item once, in the order first opened, whatever its case', () => {
    const t = tracker();
    for (const mi of ['VendTableListPage', 'PurchTableListPage', 'vendtablelistpage', 'PurchTable']) t.see(page(mi));
    assert.deepEqual(t.list(), ['VendTableListPage', 'PurchTableListPage', 'PurchTable']);
  });

  it('keeps the type prefix of an action or output menu item', () => {
    const t = tracker();
    t.see(page('action:PurchFormLetter_Confirm'));
    assert.deepEqual(t.list(), ['action:PurchFormLetter_Confirm']);
  });

  it('ignores pages outside the configured F&O address, URLs without a menu item and malformed names', () => {
    const t = tracker();
    t.see({ url: 'https://login.microsoftonline.com/?mi=VendTableListPage' });
    t.see({ url: `${BASE}/?cmp=USMF`, title: DASHBOARD });
    t.see({ url: `${BASE}/?mi=${encodeURIComponent('*/ evil')}`, title: 'x' });
    t.see({ url: 'about:blank' });
    t.see(undefined);
    assert.deepEqual(t.list(), []);
  });

  it('does not count a page the server answered with an error', () => {
    const t = tracker();
    t.see({ ...page('Nope'), status: 404 }, true);
    assert.deepEqual(t.list(), []);
  });

  it('drops a menu item F&O does not have: it shows the dashboard instead', () => {
    const t = tracker();
    t.see(untitled('NoSuchItem'), true);
    t.see(page('NoSuchItem', DASHBOARD));
    assert.deepEqual(t.list(), []);
    t.see(untitled('NoSuchItem2'), true);
    t.see(page('DefaultDashboard', DASHBOARD));
    assert.deepEqual(t.list(), ['DefaultDashboard']);
  });

  it('keeps a form that did load when the test goes back to the dashboard afterwards', () => {
    const t = tracker();
    t.see(untitled('VendTableListPage'), true);
    t.see(page('VendTableListPage'));
    t.see(page('DefaultDashboard', DASHBOARD));
    assert.deepEqual(t.list(), ['VendTableListPage', 'DefaultDashboard']);
  });

  it('does not credit a case with the form the previous case left open, unless the case opens it', () => {
    const t = tracker();
    t.see(page('CustTableListPage'));
    t.startCase();
    t.see(page('CustTableListPage'));
    assert.deepEqual(t.list(), [], 'still the page the last case left');
    t.see(page('VendTableListPage'));
    t.see(page('CustTableListPage'));
    assert.deepEqual(t.list(), ['VendTableListPage', 'CustTableListPage']);

    t.startCase();
    t.see(page('CustTableListPage'), true);
    assert.deepEqual(t.list(), ['CustTableListPage'], 'navigated to on purpose');
  });

  it('stops adding to the case once it is over, but still knows which form was left open', () => {
    const t = tracker();
    t.see(page('PurchTable'));
    t.stop();
    t.see(page('PurchTableListPage'));
    assert.deepEqual(t.list(), ['PurchTable']);
    t.startCase();
    t.see(page('PurchTableListPage'));
    assert.deepEqual(t.list(), []);
  });
});
