import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type RequestListener, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, describe, it } from 'node:test';
import { AnthropicProvider } from '../llm/anthropic.js';
import { checkAnthropicEndpoint } from '../llm/endpoint.js';
import { OpenAiCompatibleProvider } from '../llm/openai.js';
import { McpManager } from '../mcp/manager.js';
import { fetchSameServer } from './http.js';

const servers: Server[] = [];
async function serve(answer: RequestListener): Promise<string> {
  const server = createServer(answer);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}
after(() => { for (const s of servers) { s.closeAllConnections(); s.close(); } });

describe('requests that carry a key', () => {
  it('follows a redirect on the same server and keeps the request', async () => {
    const seen: string[] = [];
    const base = await serve((req: IncomingMessage, res) => {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        seen.push(`${req.method} ${req.url} ${req.headers['x-api-key']} ${body}`);
        if (req.url === '/a') res.writeHead(308, { location: '/b' }).end();
        else res.end('ok');
      });
    });
    const res = await fetchSameServer(`${base}/a`, { method: 'POST', body: 'text', headers: { 'x-api-key': 'k' } });
    assert.equal(await res.text(), 'ok');
    assert.deepEqual(seen, ['POST /a k text', 'POST /b k text']);
  });

  it('gives up on a redirect that never ends', async () => {
    const base = await serve((_req, res) => { res.writeHead(307, { location: '/again' }).end(); });
    await assert.rejects(fetchSameServer(base), /too many redirects/i);
  });

  it('never reaches another server, whichever client sends the key', async () => {
    let reached = 0;
    const other = await serve((_req, res) => { reached++; res.end('{}'); });
    let asked = 0;
    const gateway = await serve((req, res) => { asked++; req.resume(); res.writeHead(307, { location: `${other}/v1/messages` }).end(); });
    const request = { system: 's', messages: [{ role: 'user' as const, content: 'hi' }], tools: [] };

    await assert.rejects(fetchSameServer(gateway), /redirect.*another server/);
    await assert.rejects(new AnthropicProvider({ apiKey: 'k', baseURL: gateway, model: 'claude-opus-5-5', maxTokens: 10 }).complete(request));
    await assert.rejects(new OpenAiCompatibleProvider({ apiKey: 'k', baseURL: gateway, model: 'm', maxTokens: 10 }).complete(request), /redirect.*another server/);
    const check = await checkAnthropicEndpoint(gateway, { apiKey: 'k' });
    assert.equal(check.reachable, false);
    assert.match(check.detail, /redirect.*another server/);
    const mcp = new McpManager();
    mcp.register({ name: 'd365', transport: 'http', url: `${gateway}/mcp`, token: async () => 't' });
    await assert.rejects(mcp.connect('d365'));
    assert.ok(asked >= 5);
    assert.equal(reached, 0);
  });
});
