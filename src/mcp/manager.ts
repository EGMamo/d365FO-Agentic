import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { fileURLToPath } from 'node:url';
import { SECRET_NAME } from '../config/dotenv-check.js';
import { SECRET_KEYS } from '../d365fo/login.js';
import { UNLOCKED_ENV } from '../profiles/secrets.js';
import { findWindowsCommand, NO_WORKING_FOLDER } from '../runtime/find-command.js';
import { existsSync } from 'node:fs';
import { win32 } from 'node:path';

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
    };

export interface McpToolDescriptor {
  server: string;
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

/** The part of the manager a test run uses: what an eval recording wraps and a replay stands in for. */
export type McpTools = Pick<McpManager, 'listTools' | 'callTool'>;

/**
 * The environment a tool server (and the browser it starts) gets: this process's own, without the keys, tokens and
 * passwords it holds. By now those are in the environment (from the profile, `.env` or what the app unlocked), and a
 * browser tool needs none of them. Proxy and certificate settings stay.
 */
export function toolEnvironment(env: NodeJS.ProcessEnv = process.env, extra: Record<string, string> = {}): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined || key === UNLOCKED_ENV || SECRET_NAME.test(key) || (SECRET_KEYS as readonly string[]).includes(key)) continue;
    out[key] = value;
  }
  return { ...out, ...extra };
}

/**
 * How a stdio server is started. Outside Windows it goes through `shield.js`, which keeps the terminal's Ctrl+C
 * away from the server (and its browser) so an interrupted run can still be wound down. `MCP_SHIELD=false`
 * starts servers directly. On Windows the program is named by its full path, so the working folder is never searched for it.
 */
export function stdioLaunch(
  command: string,
  args: string[],
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  exists: (path: string) => boolean = existsSync,
): { command: string; args: string[] } {
  if (platform === 'win32') {
    const found = win32.isAbsolute(command) ? command : findWindowsCommand(command, env, process.cwd(), exists);
    if (!found) throw new Error(`${command} was not found on PATH. Install Node.js, or use the desktop app.`);
    return { command: found, args };
  }
  if (env.MCP_SHIELD === 'false') return { command, args };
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
        env: toolEnvironment(process.env, { ...spec.env, ...(process.platform === 'win32' ? NO_WORKING_FOLDER : {}) }),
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
      const transport = new StreamableHTTPClientTransport(new URL(spec.url), {
        requestInit: { headers: spec.headers },
        ...(token
          ? {
              fetch: async (input: string | URL, init?: RequestInit) => {
                const headers = new Headers(init?.headers);
                headers.set('authorization', `Bearer ${await token(init?.signal ?? undefined)}`);
                return fetch(input, { ...init, headers });
              },
            }
          : {}),
      });
      try {
        await client.connect(transport, { signal });
        signal?.throwIfAborted();
      } catch (e) {
        await client.close().catch(() => undefined);
        throw e;
      }
    }

    this.clients.set(name, client);
    return client;
  }

  async listTools(name: string, signal?: AbortSignal): Promise<McpToolDescriptor[]> {
    const client = await this.connect(name, signal);
    signal?.throwIfAborted();
    const { tools } = await client.listTools(undefined, { signal });
    signal?.throwIfAborted();
    return tools.map((t) => ({
      server: name,
      name: t.name,
      description: t.description ?? '',
      inputSchema: (t.inputSchema as Record<string, unknown>) ?? { type: 'object' },
    }));
  }

  async callTool(
    server: string,
    tool: string,
    args: Record<string, unknown>,
    timeoutMs?: number,
    signal?: AbortSignal,
  ): Promise<{ content: unknown; isError: boolean }> {
    const client = await this.connect(server, signal);
    signal?.throwIfAborted();
    const res = await client.callTool({ name: tool, arguments: args }, undefined, { ...(timeoutMs ? { timeout: timeoutMs } : {}), signal });
    signal?.throwIfAborted();
    return {
      content: res.content,
      isError: Boolean(res.isError),
    };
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
