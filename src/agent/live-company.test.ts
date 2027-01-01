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
  const blocked = await click();
  assert.equal(blocked.isError, true);
  assert.match(String(blocked.content), /before execution.*USMF/);
  assert.equal(dispatcher.metrics.actions, 0);
  assert.equal(actions, 0);
  company = 'USMF';
  const response = await click();
  assert.equal(actions, 1);
  assert.equal(dispatcher.metrics.actions, 1);
  assert.match(String(response.content), /withheld.*USMF/);
  assert.equal(response.isError, true);
  assert.doesNotMatch(JSON.stringify(response.content), /unreviewed page/);
});

test('a failed probe cannot release a screenshot or clear the block through a snapshot', async () => {
  const dispatcher = new ToolDispatcher({ D365_BASE_URL: 'https://demo.example', D365_COMPANY: 'USMF' } as AppConfig, {
    liveBrowser: true,
    async listTools() { return []; },
    async callTool(_server, tool) {
      return { isError: tool === 'browser_run_code', content: [{ type: 'text', text: '- Page URL: https://demo.example/?cmp=USMF' }] };
    },
  }, () => 'browser_run_code');
  dispatcher.startCase();
  dispatcher.needsSignIn = true;
  for (const tool of ['browser_take_screenshot', 'browser_snapshot']) {
    assert.equal((await dispatcher.call('playwright', tool, {})).isError, true);
    assert.equal(dispatcher.needsSignIn, false);
    assert.equal(dispatcher.offSite, 'unverified browser location');
  }
});

test('a blocked URL probe allows only the matching modal handler on a verified tab', async () => {
  const url = 'https://demo.example/?cmp=USMF';
  let modal = false;
  const dispatcher = new ToolDispatcher({ D365_BASE_URL: url, D365_COMPANY: 'USMF' } as AppConfig, {
    liveBrowser: true,
    async listTools() { return []; },
    async callTool(_server, tool) {
      if (tool === 'browser_click') modal = true;
      if (tool === 'browser_handle_dialog') modal = false;
      const text = tool === 'browser_tabs' ? '### Open tabs\n- 0: (current) [Demo](' + url + ')'
        : modal ? '### Modal state\nUse browser_handle_dialog' : '### Result\n' + JSON.stringify(url);
      return { isError: modal && tool === 'browser_run_code', content: [{ type: 'text', text }] };
    },
  }, () => 'browser_run_code');
  dispatcher.startCase();
  assert.equal((await dispatcher.call('playwright', 'browser_click', {})).isError, false);
  assert.equal((await dispatcher.call('playwright', 'browser_file_upload', {})).isError, true);
  assert.equal((await dispatcher.call('playwright', 'browser_handle_dialog', { accept: false })).isError, false);
  assert.equal(modal, false);
});
