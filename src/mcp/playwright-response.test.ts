import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { blankPageTitle, capToolContent, formCaption, isFnoLoading, isMissingTarget, isSnapshotRef, menuItemOf, MODEL_TOOL_RESULT_LIMIT, navigationSearchRef, openDialog, openFormCaption, pageInfo, ranLocators, responseText, slimSnapshot, slimToolResult } from './playwright-response.js';

// Shapes copied from @playwright/mcp 0.0.83 responses (run against a page with data-dyn-controlname attributes).
const CLICK = [
  '### Ran Playwright code',
  '```js',
  "await page.getByTestId('SystemDefinedNewButton').click();",
  '```',
  '### Page',
  '- Page URL: https://fo.sandbox.operations.dynamics.com/?cmp=USMF&mi=VendTableListPage',
  '- Page Title: All vendors -- Finance and Operations',
  '### Snapshot',
  '- [Snapshot](.playwright-mcp/page-1.yml)',
].join('\n');

describe('Playwright MCP response parsing', () => {
  it('reads the page URL, title, menu item and form caption', () => {
    const info = pageInfo(CLICK);
    assert.deepEqual(info, { url: 'https://fo.sandbox.operations.dynamics.com/?cmp=USMF&mi=VendTableListPage', title: 'All vendors -- Finance and Operations' });
    assert.equal(menuItemOf(info?.url), 'VendTableListPage');
    assert.equal(formCaption(info?.title), 'All vendors');
    assert.equal(openFormCaption(CLICK), 'All vendors');
    assert.equal(openFormCaption('### Page\n- Page Title: Dashboard -- Finance and Operations'), undefined);
    assert.equal(openFormCaption('Page title: -- Finance and Operations.'), undefined);
    assert.equal(openFormCaption('Page title: Open records.'), 'Open records');
    assert.equal(blankPageTitle(undefined), false);
    assert.equal(blankPageTitle(''), true);
    assert.equal(blankPageTitle('-- Finance and Operations'), true);
    assert.equal(blankPageTitle(' -- Finance and Operations'), true);
    assert.equal(blankPageTitle('Finance and Operations'), true);
    assert.equal(blankPageTitle('All vendors -- Finance and Operations'), false);
    assert.equal(menuItemOf('https://x/?mi=bad%26cmp'), undefined);
    assert.equal(pageInfo('no page section'), undefined);
  });

  it('recognises the F&O loading screen: on the F&O host with no page title yet', () => {
    const base = 'https://fo.sandbox.operations.dynamics.com';
    const splash = '### Page\n- Page URL: https://fo.sandbox.operations.dynamics.com/?cmp=USMF&mi=VendTableListPage\n- Console: 2 errors';
    assert.equal(isFnoLoading(splash, base), true);
    assert.equal(isFnoLoading(splash, 'fo.sandbox.operations.dynamics.com'), true);
    assert.equal(isFnoLoading(CLICK, base), false);
    assert.equal(isFnoLoading('### Page\n- Page URL: https://login.microsoftonline.com/x/oauth2/authorize', base), false);
    assert.equal(isFnoLoading('{"ok":true}', base), false);
    assert.equal(isFnoLoading(splash, undefined), false);
  });

  it('extracts the locator each action resolved to, skipping refs and positional locators', () => {
    assert.deepEqual(ranLocators(CLICK), ["getByTestId('SystemDefinedNewButton')"]);
    const fill = "### Ran Playwright code\n```js\nawait page.getByRole('textbox', { name: 'Vendor account' }).fill('V1');\nawait page.getByRole('button').nth(2).click();\n```";
    assert.deepEqual(ranLocators(fill), ["getByRole('textbox', { name: 'Vendor account' })"]);
    assert.deepEqual(ranLocators("### Ran Playwright code\n```js\nawait page.goto('https://x');\n```"), []);
  });

  it('flattens text parts of an MCP result and recognises refs and missing targets', () => {
    assert.equal(responseText([{ type: 'text', text: 'a' }, { type: 'image', data: 'x' }, { type: 'text', text: 'b' }]), 'a\nb');
    assert.equal(responseText('plain'), 'plain');
    assert.ok(isSnapshotRef('e12') && isSnapshotRef('f1e3') && !isSnapshotRef("getByTestId('X')"));
    assert.ok(isMissingTarget('Error: "getByTestId(\'X\')" does not match any elements.'));
    assert.ok(!isMissingTarget('Error: timeout'));
  });

  it('drops anonymous wrapper nodes from inline snapshots only', () => {
    const snap = '### Snapshot\n```yaml\n- generic [ref=e1]:\n  - toolbar [ref=e2]:\n    - button "New" [ref=e3]\n  - generic [ref=e6]:\n    - generic [ref=e7]: Please wait\n    - textbox "Name" [ref=e10]\n```';
    const slim = slimSnapshot(snap);
    assert.doesNotMatch(slim, /generic \[ref=e1\]:\n|generic \[ref=e6\]:\n/);
    assert.match(slim, /button "New" \[ref=e3\]/);
    assert.match(slim, /generic \[ref=e7\]: Please wait/, 'a wrapper with text is kept');
    assert.equal(slimSnapshot('- generic [ref=e1]:'), '- generic [ref=e1]:', 'text outside a yaml block is untouched');
  });

  it('keeps a short tool result and cuts a long one', () => {
    assert.equal(capToolContent('short'), 'short');
    const cut = capToolContent('x'.repeat(20), 10);
    assert.equal(cut.startsWith('x'.repeat(10)), true);
    assert.match(cut, /truncated 10 characters/);
  });

  it('drops the navigation bar from a find result and keeps the form button', () => {
    const tree = [
      '- banner "Navigation bar" [ref=e1]:',
      '  - link "Office 365" [ref=e2]',
      '  - button "Copilot" [ref=e3]',
      '- generic [ref=e4]:',
      '- main [ref=e5]:',
      '  - button "New" [ref=e6]',
    ].join('\n');
    const slim = slimToolResult(tree);
    assert.doesNotMatch(slim, /Navigation bar|Office 365|Copilot|generic \[ref=e4\]/);
    assert.match(slim, /button "New" \[ref=e6\]/);
  });

  it('keeps the open form title, grid, and actions inside the model cap', () => {
    const cells = Array.from({ length: 30 }, (_, i) => `                      - gridcell "Value ${i}" [ref=c${i}]: ${i}`).join('\n');
    const tree = [
      'Opened the list. Page title: Open records.',
      '### Page',
      '- Page URL: https://x/?cmp=USMF&mi=Records',
      '- Page Title: Open records -- Finance and Operations',
      '### Snapshot',
      '```yaml',
      '- banner "Navigation bar" [ref=b1]:',
      '  - button "Copilot" [ref=b2]',
      '- navigation "Navigation menu" [ref=n1]:',
      '  - button "Home" [ref=n2]',
      '- main [ref=m1]:',
      '  - button "New" [ref=a1]',
      '  - button "Delete" [ref=a2]',
      '  - grid "Records" [ref=g1]:',
      '    - row "header" [ref=r0]:',
      '      - columnheader "Name" [ref=h1]',
      '    - row [ref=r1]:',
      '      - gridcell "Name" [ref=c0]: Open record',
      cells,
      '    - row [ref=r2]:',
      '      - gridcell "Name" [ref=c2]: Second',
      '    - row [ref=r3]:',
      '      - gridcell "Name" [ref=c3]: Third',
      '    - row [ref=r9]:',
      '      - gridcell "Name" [ref=c9]: Later row',
      '```',
    ].join('\n');
    const slim = slimToolResult(tree);
    assert.ok(slim.length <= MODEL_TOOL_RESULT_LIMIT + 40);
    assert.match(slim, /Page Title: Open records/);
    assert.match(slim, /grid "Records"/);
    assert.match(slim, /Open record/);
    assert.match(slim, /button "New"/);
    assert.match(slim, /Later row/);
    assert.match(slim, /Value 29/);
    assert.doesNotMatch(slim, /Navigation bar|Copilot|not shown/);
  });

  it('keeps every row and value that fits, and says how many rows it left out', () => {
    const list = (count: number, help = '') => ['### Snapshot', '```yaml', `- text: ${help || 'Active lists only'}`, '- grid "Lists" [ref=g1]:', '  - row "header" [ref=r]:', '    - columnheader "Name" [ref=h]',
      ...Array.from({ length: count }, (_, i) => [`  - row [ref=r${i}]:`, `    - gridcell [ref=c${i}]:`, `      - generic [ref=v${i}]: List ${i}`, `    - gridcell [ref=s${i}]:`, `      - text: Published ${i}`]).flat(),
      '- grid "Other" [ref=g2]:', '  - row [ref=o]:', '    - gridcell "Second table" [ref=oc]', '```'].join('\n');
    const short = slimToolResult(list(12));
    for (const kept of ['Active lists only', 'List 11', 'Published 11', 'Second table']) assert.ok(short.includes(kept), kept);
    assert.doesNotMatch(short, /not shown/);
    const long = slimToolResult(list(400));
    const shown = long.match(/- generic \[ref=v\d+\]/g)!.length;
    assert.ok(shown > 40, String(shown));
    assert.ok(long.includes(`[${400 - shown} more row(s) of this table are not shown`), long.slice(-900));
    assert.match(long, /Second table/);
    assert.ok(long.length <= MODEL_TOOL_RESULT_LIMIT && long.length > MODEL_TOOL_RESULT_LIMIT * 0.9);
    const noisy = slimToolResult(list(12, 'help '.repeat(2000)));
    assert.match(noisy, /List 11[\s\S]*Published 11/);
    assert.match(noisy, /other text on the page is not shown/);
  });

  it('truncates a query payload to the model cap', () => {
    const payload = JSON.stringify({ Value: [{ Name: 'Open record' }, { Name: 'x'.repeat(MODEL_TOOL_RESULT_LIMIT * 2) }] });
    const slim = slimToolResult(payload);
    assert.ok(slim.length < payload.length);
    assert.match(slim, /Open record/);
    assert.match(slim, /truncated/);
  });

  it('finds the navigation search textbox and skips a different search field', () => {
    const snap = [
      '- combobox "Search people" [ref=e9]',
      '- search [ref=e1]:',
      '  - textbox "Find" [ref=e2]',
      '- main [ref=e3]:',
      '  - textbox "Name" [ref=e4]',
    ].join('\n');
    assert.equal(navigationSearchRef(snap), 'e2');
    assert.equal(navigationSearchRef('- main:\n  - textbox "Name" [ref=e4]'), undefined);
  });

  it('reads the open dialog title and the Close button inside it', () => {
    const named = [
      '- main [ref=e1]:',
      '  - button "Close" [ref=e2]',
      '- dialog "Other title" [ref=e3]:',
      '  - button "Close" [ref=e4]',
    ].join('\n');
    assert.deepEqual(openDialog(named), { title: 'Other title', message: 'Other title', closeRef: 'e4' });
    const heading = [
      '```yaml',
      '- dialog [ref=e1]:',
      '  - heading "Words on the dialog" [level=1] [ref=e2]',
      '  - generic "Form: X" [ref=e3]: It does not exist.',
      '  - text: "Try: again"',
      '  - listbox [ref=e4]:',
      '    - option "No object." [ref=e5]',
      '```',
    ].join('\n');
    assert.deepEqual(openDialog(heading), { title: 'Words on the dialog', message: 'Words on the dialog Form: X It does not exist. Try: again No object.' });
    assert.equal(openDialog('- main [ref=e1]'), undefined);
  });
});

describe('open dialog in a tool result', () => {
  it('does not present a dialog that was closed since as the form to work in', () => {
    const slim = slimToolResult(['### Page', '- Page Title: Behind', '### Snapshot', '```yaml', '- dialog "Other title" [ref=e1]:', '  - button "Close" [ref=e2]', '```', '', 'Closed the open dialog.', '### Snapshot', '```yaml', '- textbox "Name" [ref=e3]', '```'].join('\n'));
    assert.doesNotMatch(slim, /Open dialog \(|Other title/);
    assert.match(slim, /Closed the open dialog\.[\s\S]*textbox "Name"/);
  });

  it('keeps the end of a dialog that is too long, and the notes after the page', () => {
    const slim = slimToolResult(['### Page', '- Page Title: Behind', '### Snapshot', '```yaml', '- dialog [ref=d1]:', ...Array.from({ length: 400 }, (_v, i) => `  - textbox "Field ${i}" [ref=t${i}]`), '  - button "OK" [ref=ok]', '```', '', 'A hint about this page.'].join('\n'));
    assert.match(slim, /button "OK"/);
    assert.match(slim, /truncated \d+ characters/);
    assert.match(slim, /A hint about this page\./);
    assert.match(slim, /Page Title: Behind/);
    assert.ok(slim.length < MODEL_TOOL_RESULT_LIMIT + 50);
  });

  it('shows a row far down a long dialog, without the help under its column headers', () => {
    const headers = Array.from({ length: 13 }, (_v, i) => [
      `    - columnheader "Column ${i}" [ref=h${i}]:`, '      - text: "::"', `      - generic "Column ${i} ${'help '.repeat(40)}" [ref=g${i}]: Column ${i}`,
    ]).flat();
    const slim = slimToolResult([
      '### Page', '- Page Title: Behind', '### Snapshot', '```yaml', '- main [ref=m]:', ...Array.from({ length: 300 }, (_v, i) => `  - button "Behind ${i}" [ref=b${i}]`),
      '- dialog [ref=d1]:', '  - heading "Lines" [ref=d2]', '  - grid [ref=d3]:', ...headers,
      '    - columnheader [ref=hx]:', '      - checkbox "Select all rows" [ref=hy]',
      ...Array.from({ length: 80 }, (_v, i) => `    - textbox "Field ${i}" [ref=t${i}]: "value ${i} of the first rows"`), '    - textbox "Voucher" [ref=last]: "WANTED"', '```',
    ].join('\n'));
    assert.match(slim, /WANTED/);
    assert.match(slim, /columnheader "Column 12"/);
    assert.match(slim, /Select all rows/);
    assert.match(slim, /Page Title: Behind/);
    assert.doesNotMatch(slim, /help help/);
    assert.ok(slim.length < MODEL_TOOL_RESULT_LIMIT + 50);
  });

  it('puts the dialog at the end of a long page first, with its input fields', () => {
    const filler = Array.from({ length: 400 }, (_, i) => `    - button "Action ${i}" [ref=a${i}]`).join('\n');
    const tree = [
      '- main [ref=m1]:',
      '  - grid "Purchase orders" [ref=g1]:',
      filler,
      '- dialog [ref=d1]:',
      '  - generic [ref=d2]:',
      '    - heading "Create purchase order" [level=1] [ref=d3]',
      '    - combobox "Supplier account" [active] [ref=d4]',
      '    - combobox "Currency" [ref=d5]',
      '    - button "OK" [ref=d6]',
    ].join('\n');
    const slim = slimToolResult(tree);
    assert.ok(slim.length <= MODEL_TOOL_RESULT_LIMIT + 40);
    assert.match(slim, /^Open dialog/);
    assert.match(slim, /combobox "Supplier account" \[active\] \[ref=d4\]/);
    assert.match(slim, /button "OK" \[ref=d6\]/);
  });

  it('keeps every field of a form, not only the first six', () => {
    const fields = Array.from({ length: 12 }, (_, i) => `  - textbox "Field ${i}" [ref=f${i}]`).join('\n');
    const slim = slimToolResult(`- main [ref=m1]:\n${fields}`);
    assert.match(slim, /Field 11/);
  });
});
