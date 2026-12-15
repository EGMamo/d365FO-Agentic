import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { fileURLToPath } from 'node:url';
import { fnoAuthFailure } from './fno.js';

/**
 * Declarative description of an MCP server. Servers are launched lazily by the
 * connection manager and reused across a run.
 */
export type McpServerSpec =
  | {
      name: string;
      transport: 'stdio';
      command: string;
      args?: string[];
      env?: Record<string, string>;
    }
  | {
      name: string;
      transport: 'http';
      url: string;
      headers?: Record<string, string>;
      /** A fresh bearer token for every request (they expire within the hour). */
      token?: (signal?: AbortSignal) => Promise<string>;
      /** A 401 or 403 is replaced with a fixed message so the response body cannot leak the bearer token. */
      redactAuthErrors?: boolean;
    };

export interface McpToolDescriptor {
  server: string;
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

/**
 * How a stdio server is started. Outside Windows it goes through `shield.js`, which keeps the terminal's Ctrl+C
 * away from the server (and its browser) so an interrupted run can still be wound down. `MCP_SHIELD=false`
 * starts servers directly.
 */
function authStatus(error: unknown): 401 | 403 | undefined {
  const code = typeof error === 'object' && error && 'code' in error && typeof (error as { code: unknown }).code === 'number' ? (error as { code: number }).code : undefined;
  const message = error instanceof Error ? error.message : String(error);
  if (code === 403 || (code !== 401 && /\b403\b/.test(message) && !/\b401\b/.test(message))) return 403;
  if (code === 401 || /\b401\b/.test(message)) return 401;
  return undefined;
}

/** Replaces an auth failure before it can be logged. Other errors are returned unchanged. */
function throwMcp(spec: McpServerSpec, error: unknown): never {
  if (spec.transport === 'http' && spec.redactAuthErrors) {
    const status = authStatus(error);
    if (status) throw new Error(fnoAuthFailure(status));
    const message = error instanceof Error ? error.message : String(error);
    if (/bearer\s+\S+/i.test(message)) throw new Error(message.replace(/bearer\s+\S+/gi, 'Bearer [hidden]'));
  }
  throw error;
}

export function stdioLaunch(command: string, args: string[], platform: NodeJS.Platform = process.platform, env: NodeJS.ProcessEnv = process.env): { command: string; args: string[] } {
  if (platform === 'win32' || env.MCP_SHIELD === 'false') return { command, args };
  return { command: process.execPath, args: [fileURLToPath(new URL('./shield.js', import.meta.url)), command, ...args] };
}

/**
 * Manages a pool of MCP clients. Handles lazy connection, tool discovery, and
 * shutdown of all servers at process exit.
 */
export class McpManager {
  private clients = new Map<string, Client>();
  private specs = new Map<string, McpServerSpec>();

  register(spec: McpServerSpec): void {
    this.specs.set(spec.name, spec);
  }

  has(name: string): boolean {
    return this.specs.has(name);
  }

  async connect(name: string, signal?: AbortSignal): Promise<Client> {
    signal?.throwIfAborted();
    const existing = this.clients.get(name);
    if (existing) return existing;
    const spec = this.specs.get(name);
    if (!spec) throw new Error(`Unknown MCP server: ${name}`);

    const client = new Client({ name: 'd365fo-agentic', version: '0.1.0' });
    if (spec.transport === 'stdio') {
      const transport = new StdioClientTransport({
        ...stdioLaunch(spec.command, spec.args ?? []),
        env: { ...process.env, ...(spec.env ?? {}) } as Record<string, string>,
      });
      try {
        await client.connect(transport, { signal });
        signal?.throwIfAborted();
      } catch (e) {
        await client.close().catch(() => undefined);
        throw e;
      }
    } else {
      const token = spec.token;
      const redact = spec.redactAuthErrors === true;
      const transport = new StreamableHTTPClientTransport(new URL(spec.url), {
        requestInit: { headers: spec.headers },
        ...(token || redact
          ? {
              fetch: async (input: string | URL, init?: RequestInit) => {
                const headers = new Headers(init?.headers);
                if (token) headers.set('authorization', `Bearer ${await token(init?.signal ?? undefined)}`);
                const response = await fetch(input, { ...init, headers });
                if (redact && (response.status === 401 || response.status === 403)) {
                  await response.body?.cancel().catch(() => undefined);
                  return new Response(fnoAuthFailure(response.status), {
                    status: response.status,
                    statusText: response.status === 401 ? 'Unauthorized' : 'Forbidden',
                    headers: { 'content-type': 'text/plain' },
                  });
                }
                return response;
              },
            }
          : {}),
      });
      try {
        await client.connect(transport, { signal });
        signal?.throwIfAborted();
      } catch (e) {
        await client.close().catch(() => undefined);
        throwMcp(spec, e);
      }
    }

    this.clients.set(name, client);
    return client;
  }

  async listTools(name: string, signal?: AbortSignal): Promise<McpToolDescriptor[]> {
    const spec = this.specs.get(name);
    const client = await this.connect(name, signal);
    signal?.throwIfAborted();
    try {
      const { tools } = await client.listTools(undefined, { signal });
      signal?.throwIfAborted();
      return tools.map((t) => ({
        server: name,
        name: t.name,
        description: t.description ?? '',
        inputSchema: (t.inputSchema as Record<string, unknown>) ?? { type: 'object' },
      }));
    } catch (e) {
      if (spec) throwMcp(spec, e);
      throw e;
    }
  }

  async callTool(
    server: string,
    tool: string,
    args: Record<string, unknown>,
    timeoutMs?: number,
    signal?: AbortSignal,
  ): Promise<{ content: unknown; isError: boolean }> {
    const spec = this.specs.get(server);
    const client = await this.connect(server, signal);
    signal?.throwIfAborted();
    try {
      const res = await client.callTool({ name: tool, arguments: args }, undefined, { ...(timeoutMs ? { timeout: timeoutMs } : {}), signal });
      signal?.throwIfAborted();
      return {
        content: res.content,
        isError: Boolean(res.isError),
      };
    } catch (e) {
      if (spec) throwMcp(spec, e);
      throw e;
    }
  }

  async closeAll(): Promise<void> {
    for (const [name, client] of this.clients) {
      try {
        await client.close();
      } catch {
        // best-effort cleanup
      }
      this.clients.delete(name);
    }
  }
}
