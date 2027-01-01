import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { AppConfig } from '../config/index.js';
import { ToolDispatcher } from './tool-dispatch.js';

test('a live browser must be in the case company before and after an action', async () => {
  const base = 'https://demo.sandbox.operations.dynamics.com';
  let company = 'DEMF';
  let actions = 0;
  const dispatcher = new ToolDispatcher({ D365_BASE_URL: base, D365_COMPANY: 'DEMF' } as AppConfig, {
    liveBrowser: true,
    async listTools() { return []; },
    async callTool(_server, tool) {
      if (tool === 'browser_run_code') {
        return { content: [{ type: 'text', text: '### Result\n' + JSON.stringify(base + '/?cmp=' + company) + '\n' }], isError: false };
      }
      actions++;
      company = 'DEMF';
      return { content: [{ type: 'text', text: 'unreviewed page' }], isError: false };
    },
  }, () => 'browser_run_code');
  dispatcher.startCase('USMF');
  const click = () => dispatcher.call('playwright', 'browser_click', {});
  assert.equal((await click()).isError, true);
  assert.equal(actions, 0);
  company = 'USMF';
  const response = await click();
  assert.equal(actions, 1);
  assert.equal(response.isError, true);
  assert.doesNotMatch(JSON.stringify(response.content), /unreviewed page/);
});
