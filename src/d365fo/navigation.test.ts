import assert from 'node:assert/strict';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { BUILTIN_MENU_ITEMS, captionsMatch, loadMenuItems, menuItemUrl, navigationOptions, navigationSearchPhrases, openMenuItemTool, pickNavigationOption, resolveMenuItem, ukWording, type MenuItem } from './navigation.js';

const fixture: MenuItem[] = [
  { mi: 'PageOne', label: 'Open orders', path: 'Module > Orders', aliases: ['orders'] },
  { mi: 'PageTwo', label: 'Closed orders', path: 'Module > Orders' },
  { mi: 'VendTableListPage', label: 'All vendors', path: 'Accounts payable > Vendors', aliases: ['vendors'] },
];

describe('menu item navigation', () => {
  it('opens the caption, path, alias or menu-item name the caller passed, exactly', () => {
    for (const [q, mi] of [
      ['Open orders', 'PageOne'],
      ['Module > Orders > Open orders', 'PageOne'],
      ['orders', 'PageOne'],
      ['pageone', 'PageOne'],
      ['All vendors', 'VendTableListPage'],
      ['Accounts payable > Vendors > All vendors', 'VendTableListPage'],
      ['vendors', 'VendTableListPage'],
    ] as const) {
      const m = resolveMenuItem(fixture, q);
      assert.ok('item' in m, q);
      assert.equal(m.item.mi, mi);
      assert.equal(m.item.label, q.toLowerCase().includes('vendor') ? 'All vendors' : 'Open orders');
    }
  });

  it('does not let a unique partial overlap choose a page', () => {
    const partial = resolveMenuItem(fixture, 'order');
    assert.deepEqual(partial, { candidates: [] });
    const prefix = resolveMenuItem(fixture, 'Modules > Accounts payable > Vendors > All vendors');
    assert.deepEqual(prefix, { candidates: [] });
    const unknown = resolveMenuItem(fixture, 'Warehouse wave templates');
    assert.deepEqual(unknown, { candidates: [] });
  });

  it('returns candidates when more than one caption matches exactly', () => {
    const shared: MenuItem[] = [
      { mi: 'Left', label: 'Shared caption' },
      { mi: 'Right', label: 'Shared caption' },
    ];
    const amb = resolveMenuItem(shared, 'Shared caption');
    assert.ok('candidates' in amb && amb.candidates.length === 2);
  });

  it('matches the UK English words of a caption before the exact comparison', () => {
    for (const q of ['All suppliers', 'Purchase ledger > Suppliers > All suppliers']) {
      const m = resolveMenuItem(fixture, q);
      assert.ok('item' in m, q);
      assert.equal(m.item.label, 'All vendors');
    }
    assert.equal(captionsMatch('All suppliers', 'All vendors -- Finance and Operations'), true);
    assert.equal(captionsMatch('Open orders', 'Closed orders -- Finance and Operations'), false);
    assert.equal(captionsMatch('Module > Orders > Open orders', 'Open orders -- Finance and Operations'), true);
  });

  it('resolves each built-in caption to that same caption', () => {
    for (const item of BUILTIN_MENU_ITEMS) {
      const m = resolveMenuItem(BUILTIN_MENU_ITEMS, item.label);
      assert.ok('item' in m, item.label);
      assert.equal(m.item.label, item.label);
      assert.equal(m.item.mi, item.mi);
    }
    const tool = openMenuItemTool();
    assert.match(tool.description, /caption or path the step wrote/);
    assert.doesNotMatch(tool.description, /Known pages/);
  });

  it('builds a deep link with the company and menu item, keeping the base path', () => {
    assert.equal(menuItemUrl('https://fo.sandbox.operations.dynamics.com/', 'USMF', 'CustTableListPage'), 'https://fo.sandbox.operations.dynamics.com/?cmp=USMF&mi=CustTableListPage');
    assert.equal(menuItemUrl('fo.cloudax.dynamics.com/namespaces/AXSF?cmp=DEMF', 'USMF', 'X1'), 'https://fo.cloudax.dynamics.com/namespaces/AXSF?cmp=USMF&mi=X1');
  });

  it('adds valid entries from menu-items.json and overrides built-ins', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'mi-'));
    await writeFile(join(dir, 'menu-items.json'), JSON.stringify([
      { mi: 'WHSWaveTemplateTable', label: 'Wave templates', path: 'Warehouse management > Setup > Waves' },
      { mi: 'VendTableListPage', label: 'Lieferanten' },
      { mi: 'bad name;', label: 'x' },
      { label: 'no mi' },
    ]));
    const items = await loadMenuItems(dir);
    assert.equal(items.length, BUILTIN_MENU_ITEMS.length + 1);
    assert.equal(items.find((m) => m.mi === 'VendTableListPage')?.label, 'Lieferanten');
    const m = resolveMenuItem(items, 'wave templates');
    assert.ok('item' in m && m.item.mi === 'WHSWaveTemplateTable');
    assert.deepEqual(resolveMenuItem(items, 'wave'), { candidates: [] });
  });
});

describe('navigation search results', () => {
  const snap = [
    '- banner "Navigation bar" [ref=e3]:',
    '  - textbox "Search for a page" [ref=e11]',
    '- listbox "Search for a page" [ref=e900]:',
    '  - option "Arrival overview Stock management > Inbound orders" [selected] [ref=e901]',
    '  - option "Arrival overview profiles Stock management > Setup > Distribution" [ref=e902]',
    '  - option "Item arrival Stock management > Journal entries > Item arrival" [ref=e903]',
    '- main [ref=e49]:',
    '  - option "Not a search result" [ref=e950]',
  ].join('\n');

  it('reads only the options of the navigation search list', () => {
    const options = navigationOptions(snap);
    assert.deepEqual(options.map((o) => o.ref), ['e901', 'e902', 'e903']);
    assert.equal(options[0].selected, true);
  });

  it('picks the page whose caption and UK module path are the ones the step wrote', () => {
    const options = navigationOptions(snap);
    assert.equal(pickNavigationOption(options, 'Arrival overview', ['Inventory management', 'Inbound orders'])?.ref, 'e901');
    assert.equal(pickNavigationOption(options, 'Item arrival', ['Inventory management', 'Journal entries', 'Item arrival'])?.ref, 'e903');
    assert.equal(pickNavigationOption(options, 'Arrival overview', ['Procurement and sourcing']), undefined);
    assert.equal(pickNavigationOption(options, 'Arrival', []), undefined);
    const deep = (...paths: string[]) => paths.map((p, i) => ({ text: `Release lines ${p}`, ref: `d${i}`, selected: false }));
    assert.equal(pickNavigationOption(deep('Sales > Orders > Processing'), 'Release lines', ['Sales', 'Orders'])?.ref, 'd0');
    assert.equal(pickNavigationOption(deep('Sales > Orders > Processing', 'Sales > Orders > Other'), 'Release lines', ['Sales', 'Orders']), undefined);
    assert.equal(pickNavigationOption(deep('Shared > Sales > Orders'), 'Release lines', ['Sales', 'Orders'])?.ref, 'd0');
    assert.equal(pickNavigationOption(deep('Shared > Sales > Orders', 'Sales > Orders > Other'), 'Release lines', ['Sales', 'Orders']), undefined);
    assert.equal(pickNavigationOption(deep('Purchase > Orders > Processing'), 'Release lines', ['Sales', 'Orders']), undefined);
  });

  it('takes the first pick of F&O when the step wrote no path', () => {
    assert.equal(pickNavigationOption(navigationOptions(snap), 'Arrival overview')?.ref, 'e901');
  });

  it('searches in UK English as well when the step uses US words', () => {
    assert.deepEqual(navigationSearchPhrases('Vendor payment journal'), ['Vendor payment journal', 'Supplier payment journal']);
    assert.equal(ukWording('Vendor account'), 'Supplier account');
    assert.equal(ukWording('the vendor account'), 'the supplier account');
    assert.deepEqual(navigationSearchPhrases('All purchase orders'), ['All purchase orders']);
  });
});
