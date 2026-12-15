import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { mkdtemp, chmod, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { AgentOrchestrator } from '../agent/orchestrator.js';
import { baseSystemPrompt } from '../agent/prompts.js';
import { parseConfig, validateForRun, type AppConfig } from '../config/index.js';
import { ProfileStore } from '../profiles/store.js';
import type { TestCase } from '../testing/types.js';
import { fnoConnectionIssues } from './fno.js';
import { buildDefaultManager } from './registry.js';

const SECRET = 'fno-live-secret-9f3c';
const TOKEN = 'fno-gateway-token-a17e';

function cfg(over: Record<string, string | undefined> = {}): AppConfig {
  return parseConfig({ PW_HEADLESS: 'true', PW_BROWSER: 'chromium', LEARN_MCP_URL: 'https://learn.example/mcp', REPORT_DIR: 'reports', ...over });
}

function specOf(config: AppConfig): { url?: string; headers?: Record<string, string>; token?: (signal?: AbortSignal) => Promise<string>; redactAuthErrors?: boolean } {
  return (buildDefaultManager(config) as unknown as { specs: Map<string, { url?: string; headers?: Record<string, string>; token?: () => Promise<string>; redactAuthErrors?: boolean }> }).specs.get('d365-fno')!;
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString('utf8');
}

function json(res: ServerResponse, status: number, body: unknown, session = true): void {
  res.writeHead(status, { 'content-type': 'application/json', ...(session ? { 'mcp-session-id': 's1' } : {}) });
  res.end(JSON.stringify(body));
}

/** A tiny Streamable HTTP MCP server. `reject` answers every POST with that status and a body that contains `leak`. */
async function mockMcp(opts: { reject?: 401 | 403; leak: string; token: () => string }): Promise<{ url: string; auths: string[]; requests: number; close: () => Promise<void> }> {
  const auths: string[] = [];
  let requests = 0;
  const server = createServer(async (req, res) => {
    requests += 1;
    auths.push(req.headers.authorization ?? '');
    if (req.method === 'GET') {
      res.writeHead(405);
      res.end();
      return;
    }
    if (req.method === 'DELETE') {
      res.writeHead(200);
      res.end();
      return;
    }
    const raw = await readBody(req);
    const message = raw ? JSON.parse(raw) as { id?: number | string; method?: string; params?: { protocolVersion?: string } } : {};
    if (opts.reject) {
      res.writeHead(opts.reject, { 'content-type': 'text/plain', 'x-echo': opts.leak });
      res.end(`denied ${opts.reject} for ${opts.leak}`);
      return;
    }
    if (req.headers.authorization !== `Bearer ${opts.token()}`) {
      res.writeHead(401, { 'content-type': 'text/plain' });
      res.end(`denied token ${req.headers.authorization ?? ''} leak ${opts.leak}`);
      return;
    }
    if (!message.method || message.id === undefined) {
      res.writeHead(202);
      res.end();
      return;
    }
    if (message.method === 'initialize') {
      json(res, 200, { jsonrpc: '2.0', id: message.id, result: { protocolVersion: message.params?.protocolVersion ?? '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'mock-fno', version: '0' } } });
      return;
    }
    if (message.method === 'tools/list') {
      json(res, 200, { jsonrpc: '2.0', id: message.id, result: { tools: [{ name: 'ping', description: 'pong', inputSchema: { type: 'object' } }] } });
      return;
    }
    if (message.method === 'tools/call') {
      json(res, 200, { jsonrpc: '2.0', id: message.id, result: { content: [{ type: 'text', text: 'pong' }], isError: false } });
      return;
    }
    json(res, 200, { jsonrpc: '2.0', id: message.id, result: {} });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  return {
    url: `http://127.0.0.1:${port}/mcp`,
    auths,
    get requests() { return requests; },
    close: () => new Promise((resolve, reject) => {
      server.closeAllConnections?.();
      server.close((err) => (err ? reject(err) : resolve()));
    }),
  };
}

async function withKey<T>(value: string | undefined, run: () => Promise<T>): Promise<T> {
  const previous = process.env.D365_FNO_MCP_API_KEY;
  if (value === undefined) delete process.env.D365_FNO_MCP_API_KEY;
  else process.env.D365_FNO_MCP_API_KEY = value;
  try {
    return await run();
  } finally {
    if (previous === undefined) delete process.env.D365_FNO_MCP_API_KEY;
    else process.env.D365_FNO_MCP_API_KEY = previous;
  }
}

describe('D365 F&O MCP server', () => {
  it('lists and calls tools with a gateway token file and with a hosted API key, with no F&O address', async () => {
    await withKey(undefined, async () => {
      const dir = await mkdtemp(join(tmpdir(), 'fno-gw-'));
      const file = join(dir, 'gateway-token');
      await writeFile(file, `${TOKEN}\n`);
      await chmod(file, 0o600);
      const gateway = await mockMcp({ leak: TOKEN, token: () => TOKEN });
      const hosted = await mockMcp({ leak: SECRET, token: () => SECRET });
      try {
        const gatewayCfg = cfg({ D365_FNO_MCP_MODE: 'gateway', D365_FNO_MCP_URL: gateway.url, D365_FNO_MCP_TOKEN_FILE: file });
        assert.equal(gatewayCfg.D365_BASE_URL, undefined);
        const gatewayManager = buildDefaultManager(gatewayCfg);
        assert.equal(gatewayManager.has('d365'), false);
        assert.equal(gatewayManager.has('d365-fno'), true);
        const gatewaySpec = specOf(gatewayCfg);
        assert.equal(gatewaySpec.headers, undefined);
        assert.equal(gatewaySpec.redactAuthErrors, true);
        assert.equal(JSON.stringify({ url: gatewaySpec.url, headers: gatewaySpec.headers ?? null }).includes(TOKEN), false);
        const listed = await gatewayManager.listTools('d365-fno');
        assert.deepEqual(listed.map((t) => t.name), ['ping']);
        const called = await gatewayManager.callTool('d365-fno', 'ping', {});
        assert.equal(called.isError, false);
        assert.equal(gateway.auths.some((h) => h === `Bearer ${TOKEN}`), true);
        await gatewayManager.closeAll();

        const hostedCfg = cfg({ D365_FNO_MCP_MODE: 'hosted', D365_FNO_MCP_URL: hosted.url, D365_FNO_MCP_API_KEY: SECRET });
        const hostedManager = buildDefaultManager(hostedCfg);
        assert.equal(hostedManager.has('d365'), false);
        const hostedSpec = specOf(hostedCfg);
        assert.equal(hostedSpec.headers, undefined);
        assert.equal(JSON.stringify({ url: hostedSpec.url, headers: hostedSpec.headers ?? null }).includes(SECRET), false);
        assert.deepEqual((await hostedManager.listTools('d365-fno')).map((t) => t.name), ['ping']);
        assert.equal((await hostedManager.callTool('d365-fno', 'ping', {})).isError, false);
        assert.equal(hosted.auths.some((h) => h === `Bearer ${SECRET}`), true);
        await hostedManager.closeAll();
      } finally {
        await gateway.close();
        await hosted.close();
      }
    });
  });

  it('sends a rotated gateway token and a rotated API key on the next call without a new manager', async () => {
    await withKey(SECRET, async () => {
      const dir = await mkdtemp(join(tmpdir(), 'fno-rot-'));
      const file = join(dir, 'gateway-token');
      let fileToken = TOKEN;
      await writeFile(file, fileToken);
      await chmod(file, 0o600);
      const gateway = await mockMcp({ leak: TOKEN, token: () => fileToken });
      let apiKey = SECRET;
      const hosted = await mockMcp({ leak: SECRET, token: () => apiKey });
      const hostedCfg = cfg({ D365_FNO_MCP_MODE: 'hosted', D365_FNO_MCP_URL: hosted.url, D365_FNO_MCP_API_KEY: SECRET });
      try {
        const gatewayManager = buildDefaultManager(cfg({ D365_FNO_MCP_TOKEN_FILE: file, D365_FNO_MCP_URL: gateway.url }));
        await gatewayManager.listTools('d365-fno');
        fileToken = 'fno-gateway-token-rotated';
        await writeFile(file, `${fileToken}\n`);
        await chmod(file, 0o600);
        await gatewayManager.callTool('d365-fno', 'ping', {});
        assert.equal(gateway.auths.at(-1), `Bearer ${fileToken}`);
        await gatewayManager.closeAll();

        const hostedManager = buildDefaultManager(hostedCfg);
        await hostedManager.listTools('d365-fno');
        apiKey = 'fno-live-secret-rotated';
        process.env.D365_FNO_MCP_API_KEY = apiKey;
        await hostedManager.callTool('d365-fno', 'ping', {});
        assert.equal(hosted.auths.at(-1), `Bearer ${apiKey}`);
        delete process.env.D365_FNO_MCP_API_KEY;
        hostedCfg.D365_FNO_MCP_API_KEY = 'fno-live-secret-from-config';
        apiKey = hostedCfg.D365_FNO_MCP_API_KEY;
        await hostedManager.callTool('d365-fno', 'ping', {});
        assert.equal(hosted.auths.at(-1), 'Bearer fno-live-secret-from-config');
        await hostedManager.closeAll();
      } finally {
        await gateway.close();
        await hosted.close();
      }
    });
  });

  it('keeps the token and the API key out of profile output, config errors, auth errors, and logs', async () => {
    await withKey(undefined, async () => {
      const home = await mkdtemp(join(tmpdir(), 'fno-profile-'));
      const store = new ProfileStore(home);
      await store.write('Lab', [
        { key: 'D365_FNO_MCP_API_KEY', value: SECRET },
        { key: 'D365_FNO_MCP_TOKEN_FILE', value: '/tmp/gateway-token' },
        { key: 'D365_FNO_MCP_MODE', value: 'hosted' },
      ], 'create');
      const masked = JSON.stringify(await store.read('Lab'));
      assert.equal(masked.includes(SECRET), false);
      assert.equal(masked.includes(TOKEN), false);

      assert.throws(() => parseConfig({ D365_FNO_MCP_MODE: SECRET }), (e: Error) => {
        assert.equal(e.message.includes(SECRET), false);
        return true;
      });
      const insecure = cfg({ D365_FNO_MCP_MODE: 'hosted', D365_FNO_MCP_URL: 'http://files.example/mcp', D365_FNO_MCP_API_KEY: SECRET });
      const issues = [...fnoConnectionIssues(insecure), ...validateForRun(insecure)].join('\n');
      assert.match(issues, /plain HTTP/);
      assert.equal(issues.includes(SECRET), false);
      const planted = cfg({ D365_FNO_MCP_MODE: 'hosted', D365_FNO_MCP_URL: `https://user:${SECRET}@fno.example/mcp`, D365_FNO_MCP_API_KEY: 'other-key' });
      const plantedIssues = fnoConnectionIssues(planted).join('\n');
      assert.match(plantedIssues, /cannot include a user/);
      assert.equal(plantedIssues.includes(SECRET), false);
      assert.throws(() => buildDefaultManager(insecure), (e: Error) => e.message === 'Refusing to send the D365 F&O MCP API key over plain HTTP. Use an https:// address, or a loopback address (127.0.0.1, localhost, or [::1]).');

      const dir = await mkdtemp(join(tmpdir(), 'fno-auth-'));
      const file = join(dir, 'gateway-token');
      await writeFile(file, TOKEN);
      await chmod(file, 0o644);
      const denied = await mockMcp({ reject: 401, leak: SECRET, token: () => SECRET });
      const forbidden = await mockMcp({ reject: 403, leak: TOKEN, token: () => TOKEN });
      const logs: string[] = [];
      const warn = console.warn;
      const error = console.error;
      const log = console.log;
      console.warn = (...args: unknown[]) => { logs.push(args.map(String).join(' ')); };
      console.error = (...args: unknown[]) => { logs.push(args.map(String).join(' ')); };
      console.log = (...args: unknown[]) => { logs.push(args.map(String).join(' ')); };
      try {
        if (process.platform !== 'win32') {
          const openManager = buildDefaultManager(cfg({ D365_FNO_MCP_TOKEN_FILE: file, D365_FNO_MCP_URL: denied.url }));
          await assert.rejects(openManager.listTools('d365-fno'), /mode 0600/);
          assert.equal(denied.requests, 0);
          await openManager.closeAll();
        }
        const hostedManager = buildDefaultManager(cfg({ D365_FNO_MCP_MODE: 'hosted', D365_FNO_MCP_URL: denied.url, D365_FNO_MCP_API_KEY: SECRET }));
        await assert.rejects(hostedManager.listTools('d365-fno'), (e: Error) => {
          assert.match(e.message, /refused the sign-in \(401\)/);
          assert.equal(e.message.includes(SECRET), false);
          return true;
        });
        await hostedManager.closeAll();
        const blocked = buildDefaultManager(cfg({ D365_FNO_MCP_API_KEY: TOKEN, D365_FNO_MCP_URL: forbidden.url }));
        await assert.rejects(blocked.listTools('d365-fno'), (e: Error) => {
          assert.match(e.message, /refused access \(403\)/);
          assert.equal(e.message.includes(TOKEN), false);
          return true;
        });
        await blocked.closeAll();
        assert.equal(logs.join('\n').includes(SECRET), false);
        assert.equal(logs.join('\n').includes(TOKEN), false);
      } finally {
        console.warn = warn;
        console.error = error;
        console.log = log;
        await denied.close();
        await forbidden.close();
      }
    });
  });

  it('does not mention the server in the prompt until it is configured, and a 401 is not dropped', async () => {
    assert.doesNotMatch(baseSystemPrompt(cfg()), /d365-fno/);
    assert.match(baseSystemPrompt(cfg({ D365_FNO_MCP_MODE: 'gateway', D365_FNO_MCP_TOKEN_FILE: '/tmp/gateway-token' })), /d365-fno__/);
    const dir = await mkdtemp(join(tmpdir(), 'fno-orch-'));
    const logs: string[] = [];
    const warn = console.warn;
    console.warn = (...args: unknown[]) => { logs.push(args.map(String).join(' ')); };
    try {
      const tc: TestCase = { id: 'T1', source: 'local', title: 'Ping', steps: [{ index: 1, action: 'Open' }] };
      const mcp = {
        async listTools() {
          const err = new Error(`unauthorized body ${SECRET}`) as Error & { code?: number };
          err.code = 401;
          throw err;
        },
        async callTool() { return { content: '', isError: false }; },
      };
      const config = cfg({ REPORT_DIR: dir, AGENT_PREFLIGHT: 'off', AGENT_DRY_RUN: 'true' });
      await assert.rejects(
        new AgentOrchestrator({ cfg: config, llm: { name: 'fake', async complete() { throw new Error('model'); } }, mcp, mcpServers: ['d365-fno'] } as never).runTestCase(tc),
        (e: Error) => {
          assert.match(e.message, /refused the sign-in \(401\)/);
          assert.equal(e.message.includes(SECRET), false);
          return true;
        },
      );
      assert.equal(logs.join('\n').includes(SECRET), false);
    } finally {
      console.warn = warn;
    }
  });

  it('stops a case when a tool call is refused, without handing the body to the model', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'fno-call-'));
    for (const status of [401, 403] as const) {
      let calls = 0;
      const logs: string[] = [];
      const warn = console.warn;
      console.warn = (...args: unknown[]) => { logs.push(args.map(String).join(' ')); };
      try {
        const tc: TestCase = { id: 'T1', source: 'local', title: 'Ping', steps: [{ index: 1, action: 'Open' }] };
        const mcp = {
          async listTools(server: string) {
            return [{ server, name: 'ping', description: 'ping', inputSchema: { type: 'object', properties: {} } }];
          },
          async callTool() {
            const err = new Error(`unauthorized body ${SECRET}`) as Error & { code?: number };
            err.code = status;
            throw err;
          },
        };
        const config = cfg({ REPORT_DIR: dir, AGENT_PREFLIGHT: 'off', AGENT_DRY_RUN: 'true', AGENT_VERBOSE: 'false' });
        await assert.rejects(
          new AgentOrchestrator({
            cfg: config,
            llm: {
              name: 'fake',
              async complete() {
                calls += 1;
                return { text: '', stopReason: 'tool_use', toolCalls: [{ id: '1', name: 'd365-fno__ping', arguments: {} }] };
              },
            },
            mcp,
            mcpServers: ['d365-fno'],
          } as never).runTestCase(tc),
          (e: Error) => {
            assert.match(e.message, status === 401 ? /refused the sign-in \(401\)/ : /refused access \(403\)/);
            assert.equal(e.message.includes(SECRET), false);
            return true;
          },
        );
        assert.equal(calls, 1);
        assert.equal(logs.join('\n').includes(SECRET), false);
      } finally {
        console.warn = warn;
      }
    }
  });
});
