import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { checkRecordedLines, recordedStatement } from './statement.js';

describe('recordedStatement', () => {
  it('accepts what the browser tools write', () => {
    for (const code of [
      "await page.goto('https://x.sandbox.operations.dynamics.com/?cmp=USMF&mi=A');",
      "await page.goto('./?mi=A');",
      "await page.goto( './' );",
      "await page.goto('about:blank');",
      'await page.goBack();',
      "await page.getByTestId('NewBtn').click();",
      "await page.getByRole('button', { name: /new/i }).dblclick({\n  button: 'right',\n  modifiers: ['Shift']\n});",
      "await page.getByTestId('Nm').fill('a\\'b\\nc');",
      "await page.getByTestId('Nm').pressSequentially('ab');",
      "await page.getByLabel('S').selectOption(['a', 'b']);",
      "await page.locator('button').first().hover();",
      "await page.locator('iframe').contentFrame().getByText('a/b').nth(-1).check();",
      "await page.getByRole('row').filter({ has: page.getByText('x'), hasNotText: \"y\" }).click();",
      "await page.getByText('a').dragTo(page.getByText('b'));",
      "await page.keyboard.press('Alt+G');",
      'await page.setViewportSize({ width: 100, height: 200 });',
      'await new Promise(f => setTimeout(f, 1 * 1000));',
      "await page.getByText(\"Hello\").first().waitFor({ state: 'visible' });",
      "await expect(page.getByTestId('Nm')).toHaveValue('z');",
      "await expect(page.getByLabel('C')).not.toBeChecked();",
      "await expect(page.locator('body')).toMatchAriaSnapshot(`\n  - list:\n    - listitem: \"New ${data.Item}\"\n  `);",
    ]) assert.equal(recordedStatement(code), 'run', code);
  });

  it('accepts what the app adds: data and captured values, and its own wait', () => {
    for (const code of [
      'await waitForD365(page);',
      'await page.getByText(`Order ${vars.salesId} for ${data["Delivery Name"]}`).click();',
      'await page.getByTestId("A").fill(data.Vendor);',
      'vars.salesId = await page.getByTestId("SalesTable_SalesId").inputValue();',
      'vars["sales id"] = await page.getByTestId("A").textContent();',
    ]) assert.equal(recordedStatement(code), 'run', code);
  });

  it('drops comments and screenshots', () => {
    assert.equal(recordedStatement('// Press Alt+G'), 'drop');
    assert.equal(recordedStatement("await page.screenshot({\n  path: 'a.png'\n});"), 'drop');
  });

  it('refuses everything else', () => {
    for (const code of [
      'const a = 1;',
      'done();',
      'await page.evaluate(() => 1);',
      "await page.getByText('a').evaluate('1');",
      "await page.getByText('a').setInputFiles('a.txt');",
      "await page.context().cookies();",
      "await page.getByText('a').click(); done();",
      "await page.getByText('a').click(done());",
      "await page.getByText('a').click()\ndone();",
      "await page.getByText(`a ${done()}`).click();",
      "await page.getByText(`a ${data.x + 1}`).click();",
      "await page.getByText('a')['click']();",
      "await page.getByText('a').fill(other.value);",
      "await page.getByText('a').click({ [done()]: 1 });",
      "await page.goto(done());",
      "await page.goto('file:///a');",
      "await page.goto('javascript:done()');",
      "await expect(done()).toBeVisible();",
      "await expect(page.getByText('a')).toPass(() => 1);",
      'vars.a = done();',
      'other.a = await page.getByTestId("A").inputValue();',
      'await new Promise(f => setTimeout(done, 1 * 1000));',
      '// note\u2028done();',
      '// note\rdone();',
      "await page.getByText('a').click(); // note",
      "await page.getByText('a",
      '',
    ]) assert.equal(recordedStatement(code), 'refuse', code);
  });
});

describe('checkRecordedLines', () => {
  it('keeps multi-line statements whole and leaves out comments and screenshots', () => {
    const lines = ['// Press a', "await page.keyboard.press('a');", 'await page.screenshot({', "  path: 'a.png'", '});', "await page.getByText('b').click({", "  button: 'right'", '});'];
    assert.deepEqual(checkRecordedLines(lines), { ok: true, lines: ["await page.keyboard.press('a');", "await page.getByText('b').click({\n  button: 'right'\n});"] });
  });

  it('refuses the whole block when one statement is not known', () => {
    assert.deepEqual(checkRecordedLines(["await page.getByText('b').click();", 'done();']), { ok: false, statement: 'done();' });
  });
});
