import assert from 'node:assert/strict';
import { it } from 'node:test';
import { parseConfig, validateForRun } from '../config/index.js';
import { checkAnthropicEndpoint } from './endpoint.js';
import { createLlmProvider } from './index.js';

const cfg = (url: string, format = 'anthropic') => parseConfig({ ANTHROPIC_API_KEY: 'k', ANTHROPIC_BASE_URL: url, LLM_API_FORMAT: format, D365_BASE_URL: 'https://x.sandbox.operations.dynamics.com' });

it('sends the key only over HTTPS, or to a model server on this computer', async () => {
  let sent = 0;
  const fetchImpl = (async () => { sent++; return new Response('{}'); }) as typeof fetch;
  for (const url of ['http://gateway.example', 'http://localhost.example', 'ftp://gateway.example', 'gateway.example']) {
    assert.ok(validateForRun(cfg(url)).some((issue) => /ANTHROPIC_BASE_URL.*HTTPS/.test(issue)), url);
    for (const format of ['anthropic', 'openai'] as const) {
      assert.throws(() => createLlmProvider(cfg(url, format)), /HTTPS/, url);
      const check = await checkAnthropicEndpoint(url, { apiKey: 'k' }, 1000, fetchImpl, format);
      assert.equal(check.reachable, false);
      assert.match(check.detail, /HTTPS/);
    }
  }
  assert.equal(sent, 0);
  for (const url of ['https://gateway.example/v1', 'http://localhost:4000', 'http://127.0.0.1:1234/v1']) {
    assert.ok(!validateForRun(cfg(url)).some((issue) => /ANTHROPIC_BASE_URL/.test(issue)), url);
    assert.ok(createLlmProvider(cfg(url)));
  }
});
