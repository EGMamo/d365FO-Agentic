import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { AppConfig } from '../config/index.js';
import { buildDefaultManager, capsArgs } from './registry.js';
import { FNO_GATEWAY_PORT } from './fno.js';

const specs = (cfg: Partial<AppConfig>) =>
  (buildDefaultManager({ PW_HEADLESS: true, PW_BROWSER: 'chromium', LEARN_MCP_URL: 'https://learn', REPORT_DIR: 'r', ...cfg } as AppConfig) as unknown as {
    specs: Map<string, { transport: string; url?: string }>;
  }).specs;

describe('buildDefaultManager', () => {
  it('registers only the browser and Microsoft Learn', () => {
    assert.deepEqual([...specs({}).keys()], ['playwright', 'learn']);
  });

  it('registers the Dynamics 365 ERP MCP server at <F&O address>/mcp when there is an F&O address, unless it is off', () => {
    const fno = { D365_BASE_URL: 'https://x.sandbox.operations.dynamics.com/?cmp=USMF', D365_USERNAME: 'u', D365_PASSWORD: 'p' };
    const on = specs({ ...fno, AGENT_D365_MCP: true });
    assert.deepEqual([...on.keys()], ['playwright', 'learn', 'd365']);
    assert.equal(on.get('d365')?.url, 'https://x.sandbox.operations.dynamics.com/mcp');
    assert.equal(specs({ ...fno, AGENT_D365_MCP: true, D365_MCP_URL: 'https://mcp.example/mcp' }).get('d365')?.url, 'https://mcp.example/mcp');
    assert.deepEqual([...specs({ ...fno, AGENT_D365_MCP: false }).keys()], ['playwright', 'learn']);
  });

  it('registers the D365 F&O MCP server on its own, without an F&O address or the ERP server', () => {
    const gateway = specs({ D365_FNO_MCP_TOKEN_FILE: '/tmp/gateway-token' });
    assert.deepEqual([...gateway.keys()], ['playwright', 'learn', 'd365-fno']);
    assert.equal(gateway.get('d365-fno')?.url, `http://127.0.0.1:${FNO_GATEWAY_PORT}/mcp`);
    assert.equal(specs({ D365_FNO_MCP_MODE: 'hosted', D365_FNO_MCP_URL: 'https://fno.example', D365_FNO_MCP_API_KEY: 'k' }).get('d365-fno')?.url, 'https://fno.example/mcp');
    assert.equal(specs({ D365_FNO_MCP_MODE: 'gateway', D365_FNO_MCP_URL: 'http://[::1]:3101/mcp', D365_FNO_MCP_TOKEN_FILE: '/tmp/gateway-token' }).get('d365-fno')?.url, 'http://[::1]:3101/mcp');
    assert.deepEqual([...specs({ D365_FNO_MCP_URL: 'https://fno.example/mcp' }).keys()], ['playwright', 'learn']);
    const erp = { D365_BASE_URL: 'https://x.sandbox.operations.dynamics.com/?cmp=USMF', D365_USERNAME: 'u', D365_PASSWORD: 'p' };
    const both = specs({ ...erp, AGENT_D365_MCP: true, D365_FNO_MCP_MODE: 'hosted', D365_FNO_MCP_URL: 'https://fno.example/mcp', D365_FNO_MCP_API_KEY: 'k' });
    assert.deepEqual([...both.keys()], ['playwright', 'learn', 'd365', 'd365-fno']);
    assert.equal(both.get('d365')?.url, 'https://x.sandbox.operations.dynamics.com/mcp');
  });

  it('refuses a guessed mode, a non-loopback gateway, and an API key over plain HTTP', () => {
    assert.throws(() => specs({ D365_FNO_MCP_TOKEN_FILE: '/tmp/t', D365_FNO_MCP_API_KEY: 'k' }), /not chosen for you/);
    assert.throws(() => specs({ D365_FNO_MCP_MODE: 'gateway', D365_FNO_MCP_URL: 'https://files.example/mcp', D365_FNO_MCP_TOKEN_FILE: '/tmp/t' }), /loopback/);
    assert.throws(() => specs({ D365_FNO_MCP_MODE: 'hosted', D365_FNO_MCP_URL: 'http://files.example/mcp', D365_FNO_MCP_API_KEY: 'k' }), /plain HTTP/);
  });

  it('turns on the testing tools, merged with devtools when tracing', () => {
    assert.deepEqual(capsArgs([]), ['--caps', 'testing']);
    assert.deepEqual(capsArgs(['--caps', 'devtools', '--output-dir', 'x']), ['--caps', 'testing,devtools', '--output-dir', 'x']);
  });
});
