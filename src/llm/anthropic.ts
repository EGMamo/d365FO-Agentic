import Anthropic from '@anthropic-ai/sdk';
import type {
  LlmCompleteRequest,
  LlmCompleteResponse,
  LlmMessage,
  LlmProvider,
  LlmToolCall,
} from './types.js';
import { ANTHROPIC_DEFAULT_BASE_URL, normalizeAnthropicBaseUrl } from './endpoint.js';
import { fetchSameServer } from '../utils/http.js';
import { effortFor, type Effort } from './models.js';

const EPHEMERAL = { cache_control: { type: 'ephemeral' } } as const;

/** The slice of the SDK client this adapter uses; tests inject a fake. */
export interface AnthropicClientLike {
  messages: { create(params: Anthropic.MessageCreateParamsNonStreaming, options?: { signal?: AbortSignal }): Promise<Anthropic.Message> };
}

type ClientOptions = NonNullable<ConstructorParameters<typeof Anthropic>[0]>;

/**
 * Options for the SDK client. The client gets exactly the credentials the configuration holds, in the same headers
 * as before SDK 1.x: an API key in `X-Api-Key` (a gateway may read only that header) and a token in
 * `Authorization: Bearer`. SDK 1.x would send a key as a bearer token and refuses a key and a token together, so a
 * key goes out as a default header, and with a key alone the bearer header is left off.
 */
export function anthropicClientOptions(opts: { apiKey?: string; authToken?: string; baseURL?: string }): ClientOptions {
  const baseURL = normalizeAnthropicBaseUrl(opts.baseURL) ?? ANTHROPIC_DEFAULT_BASE_URL;
  const apiKey = opts.apiKey || null;
  const authToken = opts.authToken || null;
  if (!apiKey) return { apiKey: null, authToken, baseURL };
  return {
    apiKey: null,
    authToken,
    baseURL,
    defaultHeaders: { 'X-Api-Key': apiKey, ...(authToken ? {} : { Authorization: null }) },
  };
}

/**
 * The SDK client, kept to the credentials it is given. Without them SDK 1.x would look for a sign-in profile or
 * workload identity on this computer, and could send the conversation to an account the settings never named.
 */
class ConfiguredAnthropic extends Anthropic {
  protected override _shouldResolveDefaultCredentials(): boolean {
    return false;
  }
}

/**
 * Anthropic Claude adapter. Uses the official SDK's tool-use protocol and
 * projects it onto the shared `LlmProvider` shape.
 *
 * With `promptCache` on, two cache breakpoints are set: the system prompt (which
 * also covers the tool schemas that precede it) and the last message block, so
 * each turn re-reads the previous turn's prefix at the cached-token rate instead
 * of paying full price for the whole history. Prompts under the model's minimum
 * cacheable size are simply not cached.
 */
export class AnthropicProvider implements LlmProvider {
  readonly name = 'anthropic';
  private client: AnthropicClientLike;
  private model: string;
  private defaultMaxTokens: number;
  private defaultEffort: Effort | undefined;
  private promptCache: boolean;

  constructor(opts: {
    /** Anthropic API key (`x-api-key`). Optional when `authToken` is given. */
    apiKey?: string;
    /** Bearer token for a gateway that takes one in place of an API key. */
    authToken?: string;
    /** Claude-compatible endpoint to call instead of api.anthropic.com. */
    baseURL?: string;
    model: string;
    maxTokens: number;
    /** Sent only to models that support effort. */
    effort?: Effort;
    promptCache?: boolean;
    client?: AnthropicClientLike;
  }) {
    // Node's own fetch, not the SDK's bundled HTTP agent: it honours the proxy and system certificates set up by
    // configureNetwork (src/net/network.ts). It follows redirects on the same server only.
    this.client = opts.client ?? (new ConfiguredAnthropic({ ...anthropicClientOptions(opts), fetch: fetchSameServer }) as unknown as AnthropicClientLike);
    this.model = opts.model;
    this.defaultMaxTokens = opts.maxTokens;
    this.defaultEffort = opts.effort;
    this.promptCache = opts.promptCache ?? true;
  }

  async complete(req: LlmCompleteRequest): Promise<LlmCompleteResponse> {
    req.signal?.throwIfAborted();
    let response: Anthropic.Message;
    let reasoningReset = false;
    try {
      response = await this.send(req, true);
    } catch (e) {
      // A thinking block the API will not take back (the history changed under it, or it came from another account)
      // is refused with a 400. Every thinking block may be left out, so try once more without any.
      if (!isThinkingRejection(e) || !req.messages.some((m) => m.providerContent?.length)) throw e;
      req.signal?.throwIfAborted();
      response = await this.send(req, false);
      reasoningReset = true;
    }
    req.signal?.throwIfAborted();

    let text = '';
    const toolCalls: LlmToolCall[] = [];
    for (const block of response.content) {
      if (block.type === 'text') text += block.text;
      else if (block.type === 'tool_use') {
        toolCalls.push({
          id: block.id,
          name: block.name,
          arguments: (block.input as Record<string, unknown>) ?? {},
        });
      }
    }

    const stopReason: LlmCompleteResponse['stopReason'] =
      response.stop_reason === 'end_turn'
        ? 'end_turn'
        : response.stop_reason === 'tool_use'
          ? 'tool_use'
          : response.stop_reason === 'max_tokens'
            ? 'max_tokens'
            : (response.stop_reason as string) === 'refusal'
              ? 'refusal'
              : 'other';

    const reasoning = response.content.some((b) => REASONING_BLOCKS.has((b as { type: string }).type));
    return {
      text,
      toolCalls,
      stopReason,
      ...(reasoning ? { providerContent: JSON.parse(JSON.stringify(response.content)) as unknown[] } : {}),
      ...(reasoningReset ? { reasoningReset } : {}),
      usage: {
        inputTokens: response.usage?.input_tokens,
        outputTokens: response.usage?.output_tokens,
        cacheReadTokens: cacheTokens(response.usage, 'cache_read_input_tokens'),
        cacheWriteTokens: cacheTokens(response.usage, 'cache_creation_input_tokens'),
      },
    };
  }
  private async send(req: LlmCompleteRequest, keepReasoning: boolean): Promise<Anthropic.Message> {
    const anthropicMessages = toAnthropicMessages(req.messages, keepReasoning);
    if (this.promptCache) markLastBlock(anthropicMessages);

    const effort = effortFor(this.model, req.effort ?? this.defaultEffort);
    const params: Anthropic.MessageCreateParamsNonStreaming = {
      model: this.model,
      max_tokens: req.maxTokens ?? this.defaultMaxTokens,
      ...(effort ? { output_config: { effort } } : {}),
      ...(req.system ? { system: [{ type: 'text' as const, text: req.system, ...(this.promptCache ? EPHEMERAL : {}) }] } : {}),
      messages: anthropicMessages,
      tools: (req.tools ?? []).map((t) => ({
        name: t.name,
        description: t.description,
        input_schema: t.inputSchema as Anthropic.Tool.InputSchema,
      })),
    };
    return this.client.messages.create(params, { signal: req.signal });
  }
}

/** Content block types that carry the model's reasoning and must go back unchanged. */
const REASONING_BLOCKS = new Set(['thinking', 'redacted_thinking']);

/**
 * Builds the Messages API history. An assistant turn with provider content is sent back exactly as the API returned
 * it (a copy, so cache markers never reach the stored history); without it, or with keepReasoning off, the turn is
 * rebuilt from its text and tool calls, which leaves out every thinking block, as the API allows.
 */
export function toAnthropicMessages(messages: LlmMessage[], keepReasoning: boolean): Anthropic.MessageParam[] {
  const out: Anthropic.MessageParam[] = [];
  for (const m of messages) {
    if (m.role === 'system') continue; // handled via top-level `system`
    if (m.role === 'user') {
      pushUser(out, m.content);
    } else if (m.role === 'assistant') {
      if (keepReasoning && m.providerContent?.length) {
        out.push({ role: 'assistant', content: JSON.parse(JSON.stringify(m.providerContent)) });
        continue;
      }
      const blocks: Array<
        | { type: 'text'; text: string }
        | { type: 'tool_use'; id: string; name: string; input: unknown }
      > = [];
      if (m.content) blocks.push({ type: 'text', text: m.content });
      for (const tc of m.toolCalls ?? []) {
        blocks.push({ type: 'tool_use', id: tc.id, name: tc.name, input: tc.arguments });
      }
      out.push({ role: 'assistant', content: blocks });
    } else if (m.role === 'tool') {
      pushUser(out, [{ type: 'tool_result', tool_use_id: m.toolCallId ?? '', content: m.content }]);
    }
  }
  return out;
}

/**
 * Adds user content, joined to the previous message when that is a user turn too: several tool results, or tool results
 * and the run budget line that follows them, go out as one user turn. The Claude API joins consecutive user turns
 * itself, but some gateways and Bedrock routes insist that roles alternate.
 */
function pushUser(out: Anthropic.MessageParam[], content: string | Anthropic.ContentBlockParam[]): void {
  const prev = out.at(-1);
  if (prev?.role !== 'user') {
    out.push({ role: 'user', content });
    return;
  }
  const blocks = (c: string | Anthropic.ContentBlockParam[]): Anthropic.ContentBlockParam[] => (typeof c === 'string' ? (c ? [{ type: 'text', text: c }] : []) : c);
  prev.content = [...blocks(prev.content), ...blocks(content)];
}

/** A 400 that names a thinking block or its signature. */
function isThinkingRejection(e: unknown): boolean {
  const err = e as { status?: number; message?: string };
  return err?.status === 400 && /thinking|signature/i.test(err.message ?? '');
}

function cacheTokens(usage: unknown, key: 'cache_read_input_tokens' | 'cache_creation_input_tokens'): number | undefined {
  const v = (usage as Record<string, unknown> | undefined)?.[key];
  return typeof v === 'number' ? v : undefined;
}

/** Puts a cache breakpoint on the last non-empty block of the last message. */
function markLastBlock(messages: Anthropic.MessageParam[]): void {
  const last = messages.at(-1);
  if (!last) return;
  if (typeof last.content === 'string') {
    if (last.content) last.content = [{ type: 'text', text: last.content, ...EPHEMERAL }];
    return;
  }
  const block = [...last.content].reverse().find((b) => !(b.type === 'text' && !b.text));
  if (block) Object.assign(block, EPHEMERAL);
}
