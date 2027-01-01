// Exercise the desktop runtime's pinned MCP server against a disposable loopback page.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { McpManager } from '../dist/mcp/manager.js';
import { ToolDispatcher } from '../dist/agent/tool-dispatch.js';
import { trustedRunCodeTool } from '../dist/d365fo/login.js';
import { responseText } from '../dist/mcp/playwright-response.js';

const page = createServer((_request, response) => {
  response.writeHead(200, { 'Content-Type': 'text/html' });
  response.end('<title>Company check</title><button onclick="this.textContent=confirm(\'Delete this vendor?\')?\'Accepted\':\'Dismissed\'">Review</button>');
});
const mcp = new McpManager();
try {
  page.listen(0, '127.0.0.1');
  await once(page, 'listening');
  const base = 'http://127.0.0.1:' + page.address().port;
  const url = base + '/?cmp=USMF';
  mcp.register({
    name: 'playwright', transport: 'stdio', command: process.execPath,
    args: [fileURLToPath(new URL('../desktop/runtime/node_modules/@playwright/mcp/cli.js', import.meta.url)),
      '--headless', '--isolated', '--executable-path', process.env.CHROMIUM_EXECUTABLE_PATH, '--caps', 'testing'],
    env: { PLAYWRIGHT_MCP_WEBMCP: 'false' },
  });
  const tools = await mcp.listTools('playwright');
  const code = trustedRunCodeTool(tools);
  assert.ok(code, 'The pinned server must advertise its URL probe tool');
  const dispatcher = new ToolDispatcher({ D365_BASE_URL: base, D365_COMPANY: 'USMF', AGENT_TOOL_TIMEOUT_MS: 15000 }, mcp, () => code);
  dispatcher.startCase();
  const call = async (tool, args = {}) => {
    const result = await dispatcher.call('playwright', tool, args, 20000);
    const text = responseText(result.content);
    assert.equal(result.isError, false, tool + ' failed. ' + text);
    return text;
  };
  await call('browser_navigate', { url });
  const snapshot = await call('browser_snapshot');
  const ref = /button "Review".*?ref=([\w-]+)/.exec(snapshot)?.[1];
  assert.ok(ref, snapshot);
  const props = tools.find(tool => tool.name === 'browser_click').inputSchema.properties;
  const target = { ['target' in props ? 'target' : 'ref']: ref };
  if ('element' in props) target.element = 'Review';
  await call('browser_click', target);
  await call('browser_tabs', { action: 'list' });
  assert.match(await dispatcher.destructive.check('browser_handle_dialog', { accept: true }) ?? '', /destructive/);
  await call('browser_handle_dialog', { accept: false });
  assert.match(await call('browser_snapshot'), /Dismissed/);
  const moved = await dispatcher.call('playwright', 'browser_navigate', { url: base + '/?cmp=DEMF' });
  assert.equal(moved.isError, true);
  const before = dispatcher.metrics.actions;
  const refused = await dispatcher.call('playwright', 'browser_click', target);
  assert.equal(refused.isError, true);
  assert.match(responseText(refused.content), /before execution/);
  assert.equal(dispatcher.metrics.actions, before);
  await call('browser_navigate', { url });
  assert.match(await call('browser_snapshot'), /Review/);
  console.log('Verified live URL probes, dialog dismissal and company switching on loopback.');
} finally {
  await mcp.closeAll();
  page.close();
  page.closeAllConnections();
}
