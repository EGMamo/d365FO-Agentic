import assert from 'node:assert/strict';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { BUILTIN_MENU_ITEMS, captionsMatch, loadMenuItems, menuItemUrl, openMenuItemTool, resolveMenuItem, type MenuItem } from './navigation.js';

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
