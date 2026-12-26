import type { AppConfig } from '../config/index.js';
import { AnthropicProvider } from './anthropic.js';
import { API_URL_RULE, isAllowedApiUrl } from './endpoint.js';
import { OpenAiCompatibleProvider } from './openai.js';
import type { LlmProvider } from './types.js';

export function createLlmProvider(cfg: AppConfig): LlmProvider {
  if (!cfg.ANTHROPIC_API_KEY && !cfg.ANTHROPIC_AUTH_TOKEN) throw new Error('Enter an API key or token under Settings → AI connection.');
  if (cfg.ANTHROPIC_BASE_URL && !isAllowedApiUrl(cfg.ANTHROPIC_BASE_URL)) throw new Error(`The AI connection's API URL ${API_URL_RULE}.`);
  if (cfg.LLM_API_FORMAT === 'openai') {
    if (!cfg.ANTHROPIC_BASE_URL) throw new Error('The OpenAI-compatible format needs the gateway address in Settings (API URL).');
    return new OpenAiCompatibleProvider({
      apiKey: (cfg.ANTHROPIC_AUTH_TOKEN || cfg.ANTHROPIC_API_KEY)!,
      baseURL: cfg.ANTHROPIC_BASE_URL,
      model: cfg.LLM_MODEL,
      maxTokens: cfg.LLM_MAX_TOKENS,
      temperature: cfg.LLM_TEMPERATURE,
    });
  }
  return new AnthropicProvider({
    apiKey: cfg.ANTHROPIC_API_KEY, authToken: cfg.ANTHROPIC_AUTH_TOKEN,
    baseURL: cfg.ANTHROPIC_BASE_URL, model: cfg.LLM_MODEL,
    maxTokens: cfg.LLM_MAX_TOKENS, effort: cfg.LLM_EFFORT, promptCache: cfg.LLM_PROMPT_CACHE,
  });
}
export type { LlmProvider } from './types.js';
