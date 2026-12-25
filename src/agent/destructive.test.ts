import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { DestructiveGuard, destructiveWord } from './destructive.js';

const result = (lines: string[], url = 'https://x/?mi=A') => `### Page\n- Page URL: ${url}\n### Snapshot\n\`\`\`yaml\n${lines.join('\n')}\n\`\`\``;

/** A page the guard can look at: `lines` is the whole page, and a target shows only the line it names. */
function page(lines: string[], targets: Record<string, string[]> = {}) {
  const guard = new DestructiveGuard();
  const looks: Array<string | undefined> = [];
  const look = async (target?: string) => {
    looks.push(target);
    const shown = target ? targets[target] : lines;
    const res = shown ? { text: result(shown), isError: false } : { text: `Error: "${target}" does not match any elements.`, isError: true };
    guard.note('browser_snapshot', target ? { target } : {}, res.text, res.isError);
    return res;
  };
  return { guard, looks, check: (tool: string, args: Record<string, unknown>) => guard.check(tool, args, look) };
}

describe('destructive words', () => {
  it('knows delete words in the languages F&O is used in, as whole words', () => {
    for (const label of ['Delete', 'Remove line', 'SystemDefinedDeleteButton', 'btn_Delete', 'Löschen', 'Supprimer', 'Eliminar línea', 'Verwijderen', 'Usuń', 'Удалить', 'حذف', 'حذف السجل', '删除', '削除', '삭제', 'Excluir'])
      assert.ok(destructiveWord(label), label);
    for (const label of ['New', 'Save', 'Undeleted', 'Removable parts', 'Avoid', 'Wissen', 'Edit', 'Ablöschend'])
      assert.equal(destructiveWord(label), undefined, label);
  });
});

describe('destructive clicks', () => {
  const lines = [
    '- button "New" [ref=e2]',
    '- button "Delete" [ref=e3]',
    '- generic [ref=e4]:',
    '  - button [ref=e5]:',
    '    - img "Remove" [ref=e6]',
    '- button [ref=e7]',
    "- 'button \"Delete: all lines\" [ref=e8]'",
    '- generic [ref=e9] [cursor=pointer]: Delete',
    '- grid "Lines" [ref=e10]:',
    '  - row "Delete old stock 5" [ref=e11]:',
    '    - gridcell "Delete old stock" [ref=e12]',
    '    - gridcell [ref=e13]:',
    '      - button "Delete" [ref=e14]',
    '- textbox "Reason to delete" [ref=e15]',
    '- generic [ref=e16]: This page explains at length how an administrator can remove a posted record and what happens after that.',
  ];

  it('goes by what the page calls the control, whatever the AI calls it', async () => {
    const p = page(lines);
    for (const ref of ['e3', 'e5', 'e6', 'e4', 'e8', 'e9', 'e13', 'e14']) {
      assert.match((await p.check('browser_click', { target: ref, element: 'New' })) ?? '', /destructive/, ref);
      assert.match((await p.check('browser_click', { ref })) ?? '', /destructive/, ref);
    }
    for (const ref of ['e2', 'e11', 'e12', 'e15', 'e16']) assert.equal(await p.check('browser_click', { target: ref }), undefined, ref);
    assert.match((await p.check('browser_click', { target: 'e2', element: 'Delete' })) ?? '', /destructive/, 'its own words still count');
    assert.deepEqual(p.looks, [undefined], 'one look at the page is enough for refs it showed');
  });

  it('refuses a button the page gives no name, and leaves an unknown ref to the browser', async () => {
    const p = page(lines);
    assert.match((await p.check('browser_click', { target: 'e7', element: 'Save' })) ?? '', /no name/);
    assert.equal(await p.check('browser_click', { target: 'e99' }), undefined);
  });

  it('looks up what a locator points at', async () => {
    const p = page(lines, {
      '#a': ['- button "Delete" [ref=e3]'], 'getByRole("button").nth(2)': ['- button "Delete" [ref=e3]'], '#b': ['- button "New" [ref=e2]'],
      "getByTestId('IconButton')": ['- button [ref=e7]'], '#icon': ['- button [ref=e7]'], '#hidden': [],
    });
    assert.match((await p.check('browser_click', { target: '#a' })) ?? '', /destructive/);
    assert.deepEqual(p.looks.slice(-1), [undefined], 'the whole page is read last, so its refs work again');
    assert.match((await p.check('browser_click', { target: 'getByRole("button").nth(2)' })) ?? '', /destructive/);
    assert.equal(await p.check('browser_click', { target: '#b' }), undefined);
    assert.equal(await p.check('browser_click', { target: "getByTestId('IconButton')" }), undefined, 'a control name says what it is');
    assert.match((await p.check('browser_click', { target: '#icon' })) ?? '', /no name/);
    assert.match((await p.check('browser_click', { target: '#hidden' })) ?? '', /could not be checked/);
    assert.equal(await p.check('browser_click', { target: '#missing' }), undefined, 'the browser says that it is not there');
    assert.match((await p.check('browser_click', { target: "getByTestId('SystemDefinedDeleteButton')" })) ?? '', /destructive/);
  });

  it('does not trust refs of a page that was left', async () => {
    const guard = new DestructiveGuard();
    guard.note('browser_snapshot', {}, result(['- button "New" [ref=e2]']), false);
    guard.note('browser_click', {}, result(['- button "Post" [ref=e9]'], 'https://x/?mi=B'), false);
    let looked = 0;
    const look = async () => { looked++; const text = result(['- button "Delete" [ref=e2]'], 'https://x/?mi=B'); guard.note('browser_snapshot', {}, text, false); return { text, isError: false }; };
    assert.match((await guard.check('browser_click', { target: 'e2' }, look)) ?? '', /destructive/);
    assert.equal(looked, 1);
  });

  it('refuses when the page cannot be read', async () => {
    const guard = new DestructiveGuard();
    assert.match((await guard.check('browser_click', { target: 'e2' }, async () => ({ text: 'Error: timed out', isError: true }))) ?? '', /could not be checked/);
  });
});

describe('questions about deleting', () => {
  const box = ['- dialog "Delete record" [ref=e20]:', '  - text: This cannot be undone.', '  - button "Yes" [active] [ref=e21]', '  - button "No" [ref=e22]', '- button "Yes" [ref=e30]'];

  it('leaves only the way out of an open delete question', async () => {
    const p = page(box, { '#yes': ['- button "Yes" [ref=e21]'] });
    assert.match((await p.check('browser_click', { target: 'e21' })) ?? '', /Delete record/);
    assert.match((await p.check('browser_click', { target: '#yes' })) ?? '', /Delete record/);
    assert.equal(await p.check('browser_click', { target: 'e22' }), undefined);
    assert.equal(await p.check('browser_click', { target: 'e30' }), undefined, 'outside the dialog');
    for (const key of ['Enter', 'Space', ' ', 'Alt+Enter']) assert.ok(await p.check('browser_press_key', { key }), key);
    assert.equal(await p.check('browser_press_key', { key: 'Escape' }), undefined);
  });

  it('reads the question when the dialog has no name', async () => {
    const p = page(['- dialog [ref=e1]:', '  - generic [ref=e2]: Are you sure you want to delete 3 records?', '  - button "OK" [ref=e3]', '  - button "Cancel" [ref=e4]']);
    assert.ok(await p.check('browser_click', { target: 'e3' }));
    assert.equal(await p.check('browser_click', { target: 'e4' }), undefined);
  });

  it('leaves other dialogs alone, also one that asks to discard unsaved changes', async () => {
    const p = page(['- dialog "Create vendor" [ref=e1]:', '  - button "OK" [ref=e3]', '- dialog "Discard changes?" [ref=e5]:', '  - button "Yes" [ref=e6]']);
    assert.equal(await p.check('browser_click', { target: 'e3' }), undefined);
    assert.equal(await p.check('browser_click', { target: 'e6' }), undefined);
    assert.equal(await p.check('browser_press_key', { key: 'Enter' }), undefined);
  });

  it('does not accept a browser message about deleting', async () => {
    const p = page([]);
    p.guard.note('browser_click', {}, '### Modal state\n- ["confirm" dialog with message "Delete the record?"]: can be handled by browser_handle_dialog', false);
    assert.match((await p.check('browser_handle_dialog', { accept: true })) ?? '', /Delete the record/);
    assert.equal(await p.check('browser_handle_dialog', { accept: false }), undefined);
    p.guard.note('browser_click', {}, '### Modal state\n- ["confirm" dialog with message "Post the invoice?"]: can be handled by browser_handle_dialog', false);
    assert.equal(await p.check('browser_handle_dialog', { accept: true }), undefined);
  });
});

describe('destructive keys', () => {
  it('refuses the F&O shortcuts that delete a record, however they are written', async () => {
    const p = page([]);
    for (const key of ['Alt+F9', 'Alt+Delete', 'alt+del', 'AltLeft+Delete', 'Shift+Alt+F9']) assert.match((await p.check('browser_press_key', { key })) ?? '', /deletes/, key);
    for (const key of ['Delete', 'F9', 'Alt+S', 'Control+Shift+F5', 'Alt+Shift+Q', 'a']) assert.equal(await p.check('browser_press_key', { key }), undefined, key);
    assert.deepEqual(p.looks, []);
  });

  it('refuses to press the focused delete button, looking first when focus may have moved', async () => {
    const p = page(['- button "Delete" [active] [ref=e3]', '- textbox "Name" [ref=e4]'], { e4: ['- textbox "Name" [ref=e4]'] });
    assert.match((await p.check('browser_press_key', { key: 'Enter' })) ?? '', /destructive/);
    assert.equal(p.looks.length, 1);
    await p.check('browser_press_key', { key: 'Enter' });
    assert.equal(p.looks.length, 1, 'nothing happened since');
    p.guard.note('browser_press_key', { key: 'Tab' }, '### Ran Playwright code', false);
    await p.check('browser_press_key', { key: 'Space' });
    assert.equal(p.looks.length, 2);
    assert.ok(await p.check('browser_type', { target: 'e3', text: ' ', slowly: true }), 'typing a space on a button presses it');
    assert.equal(await p.check('browser_type', { target: 'e4', text: 'Delete', submit: true }), undefined);
  });

  it('does not submit a field while a delete question is open', async () => {
    const p = page(['- dialog "Delete record" [ref=e1]:', '  - textbox "Reason" [ref=e2]', '  - button "OK" [ref=e3]']);
    assert.equal(await p.check('browser_type', { target: 'e2', text: 'x' }), undefined);
    assert.ok(await p.check('browser_type', { target: 'e2', text: 'x', submit: true }));
    assert.ok(await p.check('browser_type', { target: 'e2', text: 'x\n', slowly: true }));
  });
});
