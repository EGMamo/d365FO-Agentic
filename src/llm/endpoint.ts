import { fetchSameServer } from '../utils/http.js';
import { normalizeOpenAiBaseUrl } from './openai.js';

export const ANTHROPIC_DEFAULT_BASE_URL = 'https://api.anthropic.com';

/**
 * The base URL to hand to the Anthropic SDK, which appends `/v1/messages` itself. People paste the address in
 * several forms (`https://gw.example/anthropic/`, `.../v1`, `.../v1/messages`); all mean the same base.
 * Undefined when nothing is set, so the SDK default applies.
 */
export function normalizeAnthropicBaseUrl(url: string | undefined): string | undefined {
  const trimmed = url?.trim();
  if (!trimmed) return undefined;
  return trimmed.replace(/\/+$/, '').replace(/\/v1(\/messages)?$/i, '').replace(/\/+$/, '');
}

/** What the address of the AI connection may be, for messages: it follows the name of the setting. */
export const API_URL_RULE = 'must be an HTTPS address, or plain HTTP on this machine (localhost, 127.0.0.1 or [::1]) for a local model server';

/**
 * A gateway address is HTTPS, except a local model server (Ollama, LM Studio, a local LiteLLM), which
 * serves plain HTTP on the loopback interface. Anything else over HTTP would send the token in the clear.
 */
export function isAllowedApiUrl(value: string): boolean {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.protocol === 'https:') return true;
  if (url.protocol !== 'http:') return false;
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  return host === 'localhost' || host === '::1' || /^127(?:\.\d{1,3}){3}$/.test(host);
}

export interface AnthropicEndpointCheck {
  reachable: boolean;
  /** False when the server answered 401/403: the key or token was refused. */
  authorized: boolean;
  models: string[];
  detail: string;
}

/**
 * Asks a Claude-compatible endpoint for its model list (GET <base>/v1/models). Used by `doctor` for a custom
 * `ANTHROPIC_BASE_URL`. A gateway that does not implement the list still counts as reachable.
 */
export async function checkAnthropicEndpoint(
  baseUrl: string,
  auth: { apiKey?: string; authToken?: string },
  timeoutMs = 6000,
  fetchImpl: typeof fetch = fetchSameServer,
  format: 'anthropic' | 'openai' = 'anthropic',
): Promise<AnthropicEndpointCheck> {
  if (!isAllowedApiUrl(baseUrl)) return { reachable: false, authorized: false, models: [], detail: `the address ${API_URL_RULE}` };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const openai = format === 'openai';
  const url = openai ? `${normalizeOpenAiBaseUrl(baseUrl)}/models` : `${normalizeAnthropicBaseUrl(baseUrl)}/v1/models`;
  const bearer = openai ? auth.authToken || auth.apiKey : auth.authToken;
  try {
    const res = await fetchImpl(url, {
      headers: {
        ...(openai ? {} : { 'anthropic-version': '2026-10-21' }),
        ...(auth.apiKey && !openai ? { 'x-api-key': auth.apiKey } : {}),
        ...(bearer ? { authorization: `Bearer ${bearer}` } : {}),
      },
      signal: controller.signal,
    });
    if (res.status === 401 || res.status === 403) return { reachable: true, authorized: false, models: [], detail: `the server refused the key or token (HTTP ${res.status})` };
    if (!res.ok) return { reachable: true, authorized: true, models: [], detail: `no model list (HTTP ${res.status} from ${new URL(url).pathname})` };
    const body = (await res.json().catch(() => ({}))) as { data?: Array<{ id?: unknown }> };
    const models = (body.data ?? []).map((m) => m.id).filter((id): id is string => typeof id === 'string');
    return { reachable: true, authorized: true, models, detail: `${models.length} model(s) listed` };
  } catch (e) {
    const reason = (e as Error).name === 'AbortError' ? `no answer within ${timeoutMs / 1000}s` : ((e as { cause?: { code?: string } }).cause?.code ?? (e as Error).message);
    return { reachable: false, authorized: false, models: [], detail: reason };
  } finally {
    clearTimeout(timer);
  }
}
