import { stat, readFile } from 'node:fs/promises';
import type { AppConfig } from '../config/index.js';

/**
 * Mahmoud's D365 F&O MCP server (Streamable HTTP). This is not the Dynamics 365 ERP MCP server:
 * that one stays on `<F&O address>/mcp` with an Entra token. This one is off until its own mode,
 * token file, or API key is set. The mode is never guessed from the URL.
 */
export const FNO_GATEWAY_PORT = 3101;

export const FNO_AUTH_FAILURE = {
  401: 'The D365 F&O MCP server refused the sign-in (401). Check the gateway token file or the hosted API key.',
  403: 'The D365 F&O MCP server refused access (403). Check that this key is allowed.',
} as const;

export function fnoAuthFailure(status: number): string {
  return status === 403 ? FNO_AUTH_FAILURE[403] : FNO_AUTH_FAILURE[401];
}

/** 401 or 403 from a thrown MCP error. The body is not returned. */
export function fnoAuthStatus(error: unknown): 401 | 403 | undefined {
  const code = typeof error === 'object' && error && 'code' in error && typeof (error as { code: unknown }).code === 'number' ? (error as { code: number }).code : undefined;
  const message = error instanceof Error ? error.message : String(error);
  if (code === 403 || (code !== 401 && /\b403\b/.test(message) && !/\b401\b/.test(message))) return 403;
  if (code === 401 || /\b401\b/.test(message)) return 401;
  return undefined;
}

export type FnoMode = 'gateway' | 'hosted';

type FnoCfg = Pick<AppConfig, 'D365_FNO_MCP_MODE' | 'D365_FNO_MCP_URL' | 'D365_FNO_MCP_PORT' | 'D365_FNO_MCP_TOKEN_FILE' | 'D365_FNO_MCP_API_KEY'>;

const LOOPBACK = new Set(['localhost', '127.0.0.1', '::1']);

export function isLoopbackHost(hostname: string): boolean {
  return LOOPBACK.has(hostname.toLowerCase().replace(/^\[|\]$/g, ''));
}

/** Explicit mode, or the one credential that was set. Both credentials and no mode is an error, not a guess. */
export function fnoMcpMode(cfg: Pick<AppConfig, 'D365_FNO_MCP_MODE' | 'D365_FNO_MCP_TOKEN_FILE' | 'D365_FNO_MCP_API_KEY'>): FnoMode | undefined {
  if (cfg.D365_FNO_MCP_MODE === 'gateway' || cfg.D365_FNO_MCP_MODE === 'hosted') return cfg.D365_FNO_MCP_MODE;
  const file = Boolean(cfg.D365_FNO_MCP_TOKEN_FILE);
  const key = Boolean(cfg.D365_FNO_MCP_API_KEY);
  if (file && key) {
    throw new Error('Set D365_FNO_MCP_MODE to gateway or hosted. A token file and an API key are both set, so the mode is not chosen for you.');
  }
  if (file) return 'gateway';
  if (key) return 'hosted';
  return undefined;
}

function parseMcpUrl(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error('D365_FNO_MCP_URL is not a valid URL.');
  }
  if (url.username || url.password || url.search || url.hash) {
    throw new Error('D365_FNO_MCP_URL must be only the server address. It cannot include a user, a password, a query, or a fragment.');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error('D365_FNO_MCP_URL must start with http:// or https://.');
  }
  const path = url.pathname.replace(/\/+$/, '');
  url.pathname = path === '' ? '/mcp' : path;
  return url;
}

function endpointProblem(cfg: FnoCfg, mode: FnoMode): string | undefined {
  if (mode === 'gateway') {
    if (!cfg.D365_FNO_MCP_TOKEN_FILE) return 'Gateway mode needs D365_FNO_MCP_TOKEN_FILE, the path of the gateway token file (mode 0600). The token itself is not stored in settings.';
    if (!cfg.D365_FNO_MCP_URL) return undefined;
    try {
      const url = parseMcpUrl(cfg.D365_FNO_MCP_URL);
      if (!isLoopbackHost(url.hostname)) return 'The local D365 F&O MCP gateway only accepts a loopback address (127.0.0.1, localhost, or [::1]).';
    } catch (e) {
      return (e as Error).message;
    }
    return undefined;
  }
  if (!cfg.D365_FNO_MCP_API_KEY?.trim()) return 'Hosted mode needs D365_FNO_MCP_API_KEY.';
  if (!cfg.D365_FNO_MCP_URL) return 'Hosted mode needs D365_FNO_MCP_URL, the https address of the D365 F&O MCP server.';
  try {
    const url = parseMcpUrl(cfg.D365_FNO_MCP_URL);
    if (url.protocol === 'http:' && !isLoopbackHost(url.hostname)) {
      return 'Refusing to send the D365 F&O MCP API key over plain HTTP. Use an https:// address, or a loopback address (127.0.0.1, localhost, or [::1]).';
    }
  } catch (e) {
    return (e as Error).message;
  }
  return undefined;
}

/** Secret-free reasons the connection must not be opened. Empty when it is off or ready. */
export function fnoConnectionIssues(cfg: FnoCfg): string[] {
  let mode: FnoMode | undefined;
  try {
    mode = fnoMcpMode(cfg);
  } catch (e) {
    return [(e as Error).message];
  }
  if (!mode) return [];
  const problem = endpointProblem(cfg, mode);
  return problem ? [problem] : [];
}

/** Address the bearer token is sent to. Caller has already rejected an unsafe URL. */
export function fnoEndpoint(cfg: FnoCfg, mode: FnoMode): string {
  if (cfg.D365_FNO_MCP_URL) return parseMcpUrl(cfg.D365_FNO_MCP_URL).toString();
  if (mode === 'gateway') return `http://127.0.0.1:${cfg.D365_FNO_MCP_PORT ?? FNO_GATEWAY_PORT}/mcp`;
  throw new Error('Hosted mode needs D365_FNO_MCP_URL, the https address of the D365 F&O MCP server.');
}

/** Reads the gateway token from disk on this call. The value is not cached and is not included in errors. */
export async function readGatewayToken(file: string, signal?: AbortSignal): Promise<string> {
  let info: Awaited<ReturnType<typeof stat>>;
  try {
    info = await stat(file);
  } catch {
    throw new Error('Could not read D365_FNO_MCP_TOKEN_FILE. The gateway token was not sent.');
  }
  if (!info.isFile()) throw new Error('D365_FNO_MCP_TOKEN_FILE is not a file. The gateway token was not sent.');
  if (process.platform !== 'win32' && (info.mode & 0o077) !== 0) {
    throw new Error('D365_FNO_MCP_TOKEN_FILE must be readable only by your user (mode 0600). The gateway token was not sent.');
  }
  let text: string;
  try {
    text = await readFile(file, { encoding: 'utf8', signal });
  } catch (e) {
    if ((e as { name?: string }).name === 'AbortError') throw e;
    throw new Error('Could not read D365_FNO_MCP_TOKEN_FILE. The gateway token was not sent.');
  }
  const token = text.trim();
  if (!token || /[\r\n]/.test(token)) throw new Error('D365_FNO_MCP_TOKEN_FILE must hold a single token line. The gateway token was not sent.');
  return token;
}

/**
 * The hosted API key for this request. A live process variable wins over the value loaded at startup,
 * so a rotation is picked up without building a new manager. The key is not included in errors.
 */
export function readHostedApiKey(cfg: Pick<AppConfig, 'D365_FNO_MCP_API_KEY'>): string {
  const fromEnv = process.env.D365_FNO_MCP_API_KEY;
  const raw = typeof fromEnv === 'string' && fromEnv.trim() ? fromEnv : cfg.D365_FNO_MCP_API_KEY;
  const key = typeof raw === 'string' ? raw.trim() : '';
  if (!key || /[\r\n]/.test(key)) throw new Error('Hosted mode needs D365_FNO_MCP_API_KEY.');
  return key;
}
