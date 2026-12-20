/**
 * Provider-agnostic LLM interface used by the agent orchestrator.
 *
 * A tool call is any structured action the model wants us to dispatch — most
 * often an MCP tool invocation. Providers translate between their native
 * tool-use formats and these shared shapes.
 */

export interface LlmToolParameter {
  name: string;
  description?: string;
  schema: Record<string, unknown>;
}

export interface LlmTool {
  name: string;
  description: string;
  /** JSON Schema for the tool's input. */
  inputSchema: Record<string, unknown>;
}

export interface LlmMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string;
  /** For assistant messages that requested tool calls. */
  toolCalls?: LlmToolCall[];
  /** For tool-result messages. */
  toolCallId?: string;
  toolName?: string;
  /**
   * For assistant messages: the provider's own content blocks for this turn, sent back unchanged so the model keeps
   * its reasoning between turns (Claude's signed `thinking` blocks). Opaque to everything but the provider that
   * returned it; other providers ignore it. Drop it from every message once earlier history is edited or trimmed
   * (see withoutProviderContent).
   */
  providerContent?: unknown[];
}

/** The same history with no provider content, so a provider rebuilds each turn from text and tool calls. */
export function withoutProviderContent<T extends LlmMessage>(messages: T[]): T[] {
  return messages.map((m) => {
    if (m.providerContent === undefined) return m;
    const { providerContent: _dropped, ...rest } = m;
    return rest as T;
  });
}

export interface LlmToolCall {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
  /** Provider data that must go back with this call as it came (Gemini's `thought_signature`). Never shown to the model. */
  providerData?: unknown;
}

export interface LlmCompleteRequest {
  /** Cancels an in-flight provider request when the run stops. */
  signal?: AbortSignal;
  system?: string;
  messages: LlmMessage[];
  tools?: LlmTool[];
  maxTokens?: number;
  temperature?: number;
  /** Thinking depth for this call, where the model supports it. Overrides the configured effort. */
  effort?: import('./models.js').Effort;
}

export interface LlmCompleteResponse {
  /** Assistant text content, may be empty when only tool calls are returned. */
  text: string;
  toolCalls: LlmToolCall[];
  /** `refusal`: the provider's safety check declined the request; the text explains, if it says anything. */
  stopReason: 'end_turn' | 'tool_use' | 'max_tokens' | 'refusal' | 'other';
  /** The provider content to keep on the assistant message for this turn; see LlmMessage.providerContent. */
  providerContent?: unknown[];
  /**
   * The provider refused the reasoning kept on earlier messages and answered without it. The caller drops
   * providerContent from every message before this turn, or each later turn is refused and retried again.
   */
  reasoningReset?: boolean;
  /**
   * Tokens this call used. `inputTokens` is input that was neither read from nor written to the prompt cache, as the
   * Claude API reports it; providers that count cached input inside the prompt total subtract it.
   */
  usage?: { inputTokens?: number; outputTokens?: number; cacheReadTokens?: number; cacheWriteTokens?: number };
}

export interface LlmProvider {
  readonly name: string;
  complete(req: LlmCompleteRequest): Promise<LlmCompleteResponse>;
}
