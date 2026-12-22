import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, it } from 'node:test';
import { AnthropicProvider, anthropicClientOptions, toAnthropicMessages } from './anthropic.js';
import { checkAnthropicEndpoint, normalizeAnthropicBaseUrl } from './endpoint.js';
import { createLlmProvider } from './index.js';
import { parseConfig, validateForRun } from '../config/index.js';
import type { LlmMessage } from './types.js';

type Captured = { system?: Array<Record<string, unknown>>; messages: Array<{ role: string; content: unknown }>; tools: unknown[] };

function provider(opts: { promptCache?: boolean; model?: string; effort?: 'low' | 'high' }, usage: Record<string, number> = { input_tokens: 10, output_tokens: 5 }) {
  const seen: Captured[] = [];
  const client = {
    messages: {
      async create(params: Captured) {
        seen.push(JSON.parse(JSON.stringify(params)) as Captured);
        return { content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn', usage };
      },
    },
  };
  return { seen, llm: new AnthropicProvider({ apiKey: 'k', model: 'm', maxTokens: 10, client: client as never, ...opts }) };
}

const convo: LlmMessage[] = [
  { role: 'user', content: 'Run it' },
  { role: 'assistant', content: '', toolCalls: [{ id: 'c1', name: 'playwright__browser_snapshot', arguments: {} }] },
  { role: 'tool', toolName: 'playwright__browser_snapshot', toolCallId: 'c1', content: 'page tree' },
];

describe('anthropic prompt caching', () => {
  it('marks the system prompt and the last message block as cache breakpoints', async () => {
    const { seen, llm } = provider({});
    await llm.complete({ system: 'You are QA', messages: convo, tools: [{ name: 't', description: 'd', inputSchema: { type: 'object' } }] });
    const req = seen[0];
    assert.deepEqual(req.system, [{ type: 'text', text: 'You are QA', cache_control: { type: 'ephemeral' } }]);
    const last = req.messages.at(-1)!.content as Array<Record<string, unknown>>;
    assert.equal(last.at(-1)?.type, 'tool_result');
    assert.deepEqual(last.at(-1)?.cache_control, { type: 'ephemeral' });
    const breakpoints = JSON.stringify(req).match(/cache_control/g)?.length;
    assert.equal(breakpoints, 2, 'stays well under the API limit of 4');
  });

  it('caches a plain-text last message too, and never an empty block', async () => {
    const { seen, llm } = provider({});
    await llm.complete({ system: 's', messages: [{ role: 'user', content: 'hello' }] });
    assert.deepEqual(seen[0].messages[0].content, [{ type: 'text', text: 'hello', cache_control: { type: 'ephemeral' } }]);
    await llm.complete({ system: 's', messages: [{ role: 'user', content: '' }] });
    assert.equal(seen[1].messages[0].content, '');
  });

  it('sends no cache_control when disabled', async () => {
    const { seen, llm } = provider({ promptCache: false });
    await llm.complete({ system: 'You are QA', messages: convo });
    assert.ok(!JSON.stringify(seen[0]).includes('cache_control'));
  });

  it('reports cache read/write token counts', async () => {
    const { llm } = provider({}, { input_tokens: 40, output_tokens: 7, cache_read_input_tokens: 900, cache_creation_input_tokens: 120 });
    const res = await llm.complete({ system: 's', messages: convo });
    assert.deepEqual(res.usage, { inputTokens: 40, outputTokens: 7, cacheReadTokens: 900, cacheWriteTokens: 120 });
  });

  it('leaves the caller-owned messages untouched', async () => {
    const { llm } = provider({});
    const before = JSON.stringify(convo);
    await llm.complete({ system: 's', messages: convo });
    assert.equal(JSON.stringify(convo), before);
  });
});

describe('anthropic request cancellation', () => {
  it('passes the run signal to the SDK request and rejects late responses after cancellation', async () => {
    const controller = new AbortController();
    const client = { messages: { async create(_params: never, options: { signal?: AbortSignal }) {
      assert.equal(options.signal, controller.signal);
      controller.abort();
      return { content: [], stop_reason: 'end_turn', usage: {} };
    } } };
    const llm = new AnthropicProvider({ model: 'test', maxTokens: 1, client: client as never });
    await assert.rejects(llm.complete({ messages: [], signal: controller.signal }), { name: 'AbortError' });
  });

  it('does not contact the SDK for an already cancelled run', async () => {
    const controller = new AbortController(); controller.abort();
    let reached = false;
    const client = { messages: { async create() { reached = true; return { content: [], stop_reason: 'end_turn', usage: {} }; } } };
    const llm = new AnthropicProvider({ model: 'test', maxTokens: 1, client: client as never });
    await assert.rejects(llm.complete({ messages: [], signal: controller.signal }), { name: 'AbortError' });
    assert.equal(reached, false);
  });
});

describe('custom Claude API URL', () => {
  it('accepts the address in the forms people paste it', () => {
    for (const url of ['https://gw.example/anthropic', 'https://gw.example/anthropic/', ' https://gw.example/anthropic/v1 ', 'https://gw.example/anthropic/v1/messages', 'https://gw.example/anthropic/V1/']) {
      assert.equal(normalizeAnthropicBaseUrl(url), 'https://gw.example/anthropic', url);
    }
    assert.equal(normalizeAnthropicBaseUrl('http://localhost:4000'), 'http://localhost:4000');
    assert.equal(normalizeAnthropicBaseUrl(''), undefined);
    assert.equal(normalizeAnthropicBaseUrl(undefined), undefined);
  });

  it('builds client options from exactly what is configured', () => {
    assert.deepEqual(anthropicClientOptions({ apiKey: 'k' }), { apiKey: null, authToken: null, baseURL: 'https://api.anthropic.com', defaultHeaders: { 'X-Api-Key': 'k', Authorization: null } });
    assert.deepEqual(anthropicClientOptions({ authToken: 't', baseURL: 'https://gw.example/v1' }), { apiKey: null, authToken: 't', baseURL: 'https://gw.example' });
  });

  it('sends requests to the configured address with the configured credentials', async () => {
    const seen: Array<{ url: string; headers: Record<string, string | string[] | undefined> }> = [];
    const server = createServer((req, res) => {
      seen.push({ url: req.url ?? '', headers: req.headers });
      req.resume();
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ id: 'm', type: 'message', role: 'assistant', model: 'x', content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 } }));
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/anthropic`;
    try {
      const withKey = new AnthropicProvider({ apiKey: 'sk-test', baseURL: `${base}/v1`, model: 'm', maxTokens: 10 });
      assert.equal((await withKey.complete({ messages: [{ role: 'user', content: 'hi' }], tools: [] })).text, 'ok');
      const withToken = new AnthropicProvider({ authToken: 'tok-test', baseURL: base, model: 'm', maxTokens: 10 });
      await withToken.complete({ messages: [{ role: 'user', content: 'hi' }], tools: [] });
      const withBoth = new AnthropicProvider({ apiKey: 'sk-test', authToken: 'tok-test', baseURL: base, model: 'm', maxTokens: 10 });
      await withBoth.complete({ messages: [{ role: 'user', content: 'hi' }], tools: [] });
    } finally {
      server.close();
    }
    assert.equal(seen[0]!.url, '/anthropic/v1/messages');
    assert.equal(seen[0]!.headers['anthropic-version'], '2026-10-21');
    assert.equal(seen[0]!.headers['x-api-key'], 'sk-test', 'a key goes out in X-Api-Key, which a gateway may read');
    assert.equal(seen[0]!.headers.authorization, undefined, 'and not also as a bearer token');
    assert.equal(seen[1]!.url, '/anthropic/v1/messages');
    assert.equal(seen[1]!.headers.authorization, 'Bearer tok-test');
    assert.equal(seen[1]!.headers['x-api-key'], undefined);
    assert.equal(seen[2]!.headers.authorization, 'Bearer tok-test', 'a key and a token both go out, as before SDK 1.x');
    assert.equal(seen[2]!.headers['x-api-key'], 'sk-test');
  });

  it('uses no sign-in found on this computer when the settings hold no key or token', async () => {
    const saved = { key: process.env.ANTHROPIC_API_KEY, token: process.env.ANTHROPIC_AUTH_TOKEN };
    process.env.ANTHROPIC_API_KEY = 'env-key';
    process.env.ANTHROPIC_AUTH_TOKEN = 'env-token';
    const seen: Array<Record<string, string | string[] | undefined>> = [];
    const server = createServer((req, res) => { seen.push(req.headers); req.resume(); res.statusCode = 401; res.end('{}'); });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    try {
      const none = new AnthropicProvider({ baseURL: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, model: 'm', maxTokens: 10 });
      await assert.rejects(none.complete({ messages: [{ role: 'user', content: 'hi' }] }), /authentication/i);
      assert.equal(seen.length, 0, 'nothing is sent without a configured credential');
    } finally {
      server.close();
      if (saved.key === undefined) delete process.env.ANTHROPIC_API_KEY; else process.env.ANTHROPIC_API_KEY = saved.key;
      if (saved.token === undefined) delete process.env.ANTHROPIC_AUTH_TOKEN; else process.env.ANTHROPIC_AUTH_TOKEN = saved.token;
    }
  });

  it('reads the settings from configuration and validates them', () => {
    const env = (over: Record<string, string>) => parseConfig({ D365_BASE_URL: 'https://x.sandbox.operations.dynamics.com', D365_USERNAME: 'u', D365_PASSWORD: 'p', ...over });
    const ok = env({ ANTHROPIC_BASE_URL: ' https://gw.example/anthropic ', ANTHROPIC_AUTH_TOKEN: 'tok' });
    assert.equal(ok.ANTHROPIC_BASE_URL, 'https://gw.example/anthropic');
    assert.deepEqual(validateForRun(ok).filter((i) => /ANTHROPIC/.test(i)), []);
    assert.equal(createLlmProvider(ok).name, 'anthropic');
    assert.match(validateForRun(env({ ANTHROPIC_BASE_URL: 'gw.example' })).join('\n'), /ANTHROPIC_API_KEY or ANTHROPIC_AUTH_TOKEN is required for the custom Claude API URL[\s\S]*not a valid http\(s\) URL/);
    assert.match(validateForRun(env({})).join('\n'), /ANTHROPIC_API_KEY is required for provider=anthropic/);
  });

  it('checks a custom endpoint: reachable, refused, no model list, unreachable', async () => {
    const reply = (status: number, body: unknown = {}) => (async (url: unknown, init?: { headers?: Record<string, string> }) => {
      assert.equal(String(url), 'https://gw.example/v1/models');
      assert.equal(init?.headers?.['x-api-key'], 'k');
      return new Response(JSON.stringify(body), { status });
    }) as never;
    const listed = await checkAnthropicEndpoint('https://gw.example/v1', { apiKey: 'k' }, 1000, reply(200, { data: [{ id: 'claude-a' }, { id: 'claude-b' }] }));
    assert.deepEqual([listed.reachable, listed.authorized, listed.models], [true, true, ['claude-a', 'claude-b']]);
    const refused = await checkAnthropicEndpoint('https://gw.example', { apiKey: 'k' }, 1000, reply(401));
    assert.deepEqual([refused.reachable, refused.authorized], [true, false]);
    const noList = await checkAnthropicEndpoint('https://gw.example', { apiKey: 'k' }, 1000, reply(404));
    assert.deepEqual([noList.reachable, noList.authorized, noList.models], [true, true, []]);
    const down = await checkAnthropicEndpoint('https://gw.example', { apiKey: 'k' }, 1000, (async () => { throw Object.assign(new Error('fetch failed'), { cause: { code: 'ECONNREFUSED' } }); }) as never);
    assert.deepEqual([down.reachable, down.detail], [false, 'ECONNREFUSED']);
  });
});

describe('anthropic request fields for current models', () => {
  it('never sends a temperature, which API version 2026-10-21 refuses on every model', async () => {
    for (const model of ['claude-opus-5-5', 'claude-opus-4-5-20251101', 'gateway-model']) {
      const p = provider({ model });
      await p.llm.complete({ messages: [{ role: 'user', content: 'hi' }], temperature: 0.1 });
      assert.ok(!('temperature' in p.seen[0]), model);
    }
  });

  it('sends effort only to models that support it, and a request effort wins over the configured one', async () => {
    const current = provider({ model: 'claude-opus-5-5', effort: 'high' });
    await current.llm.complete({ messages: [{ role: 'user', content: 'hi' }] });
    await current.llm.complete({ messages: [{ role: 'user', content: 'hi' }], effort: 'low' });
    assert.deepEqual((current.seen[0] as unknown as Record<string, unknown>).output_config, { effort: 'high' });
    assert.deepEqual((current.seen[1] as unknown as Record<string, unknown>).output_config, { effort: 'low' });
    const gateway = provider({ model: 'company-default', effort: 'high' });
    await gateway.llm.complete({ messages: [{ role: 'user', content: 'hi' }], effort: 'low' });
    assert.ok(!('output_config' in gateway.seen[0]));
  });

  it('reports a safety refusal as its own stop reason', async () => {
    const client = { messages: { async create() { return { content: [], stop_reason: 'refusal', usage: { input_tokens: 1, output_tokens: 0 } }; } } };
    const llm = new AnthropicProvider({ apiKey: 'k', model: 'claude-opus-5-5', maxTokens: 10, client: client as never });
    const answer = await llm.complete({ messages: [{ role: 'user', content: 'hi' }] });
    assert.equal(answer.stopReason, 'refusal');
    assert.equal(answer.text, '');
  });

  it('defaults to a current model and room for thinking', () => {
    const cfg = parseConfig({});
    assert.equal(cfg.LLM_MODEL, 'claude-opus-5-5');
    assert.equal(cfg.LLM_MAX_TOKENS, 16000);
    assert.equal(cfg.LLM_TEMPERATURE, undefined);
    assert.equal(parseConfig({ LLM_EFFORT: ' High ' }).LLM_EFFORT, 'high');
    assert.throws(() => parseConfig({ LLM_EFFORT: 'extreme' }));
  });
});

describe('anthropic: the model\'s reasoning between turns', () => {
  const thinkingReply = {
    content: [
      { type: 'thinking', thinking: '', signature: 'sig-1' },
      { type: 'text', text: 'Opening the form.' },
      { type: 'tool_use', id: 't1', name: 'open', input: { form: 'VendTable' } },
    ],
    stop_reason: 'tool_use',
    usage: { input_tokens: 5, output_tokens: 5 },
  };

  function scripted(replies: Array<unknown | Error>) {
    const seen: Array<{ messages: Array<{ role: string; content: unknown }> }> = [];
    const client = {
      messages: {
        async create(params: { messages: Array<{ role: string; content: unknown }> }) {
          seen.push(JSON.parse(JSON.stringify(params)));
          const next = replies.shift();
          if (next instanceof Error) throw next;
          return next;
        },
      },
    };
    return { seen, llm: new AnthropicProvider({ apiKey: 'k', model: 'claude-opus-5-5', maxTokens: 10, client: client as never }) };
  }

  it('returns the response blocks when they carry reasoning, and sends them back unchanged', async () => {
    const { seen, llm } = scripted([thinkingReply, { content: [{ type: 'text', text: 'done' }], stop_reason: 'end_turn', usage: {} }]);
    const first = await llm.complete({ messages: [{ role: 'user', content: 'Run it' }] });
    assert.deepEqual(first.providerContent, thinkingReply.content);
    const history: LlmMessage[] = [
      { role: 'user', content: 'Run it' },
      { role: 'assistant', content: first.text, toolCalls: first.toolCalls, providerContent: first.providerContent },
      { role: 'tool', toolCallId: 't1', toolName: 'open', content: 'form open' },
    ];
    await llm.complete({ messages: history });
    assert.deepEqual(seen[1].messages[1], { role: 'assistant', content: thinkingReply.content });
    assert.equal(JSON.stringify(history[1].providerContent).includes('cache_control'), false, 'cache markers never reach the stored turn');
  });

  it('keeps no provider content for a reply without reasoning', async () => {
    const { llm } = scripted([{ content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn', usage: {} }]);
    const answer = await llm.complete({ messages: [{ role: 'user', content: 'hi' }] });
    assert.equal(answer.providerContent, undefined);
    assert.equal(answer.reasoningReset, undefined);
  });

  it('retries once without any thinking block when the API refuses one', async () => {
    const refused = Object.assign(new Error('messages.1.content.0: Invalid `signature` in `thinking` block.'), { status: 400 });
    const { seen, llm } = scripted([refused, { content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn', usage: {} }]);
    const answer = await llm.complete({
      messages: [
        { role: 'user', content: 'Run it' },
        { role: 'assistant', content: 'Opening the form.', toolCalls: [{ id: 't1', name: 'open', arguments: { form: 'VendTable' } }], providerContent: thinkingReply.content },
        { role: 'tool', toolCallId: 't1', toolName: 'open', content: 'form open' },
      ],
    });
    assert.equal(answer.text, 'ok');
    assert.equal(answer.reasoningReset, true, 'the caller is told to drop the refused reasoning');
    assert.equal(seen.length, 2);
    const rebuilt = seen[1].messages[1].content as Array<{ type: string }>;
    assert.deepEqual(rebuilt.map((b) => b.type), ['text', 'tool_use']);
  });

  it('does not retry other 400s', async () => {
    const other = Object.assign(new Error('max_tokens: too large'), { status: 400 });
    const { seen, llm } = scripted([other]);
    await assert.rejects(() => llm.complete({ messages: [{ role: 'user', content: 'x' }, { role: 'assistant', content: 'y', providerContent: thinkingReply.content }, { role: 'user', content: 'z' }] }), /too large/);
    assert.equal(seen.length, 1);
  });
});

describe('toAnthropicMessages', () => {
  it('sends tool results and the run budget line after them as one user turn, so roles alternate', () => {
    const out = toAnthropicMessages([
      { role: 'user', content: 'Run the test' },
      { role: 'assistant', content: '', toolCalls: [{ id: 'a', name: 'x', arguments: {} }, { id: 'b', name: 'y', arguments: {} }] },
      { role: 'tool', toolCallId: 'a', content: 'one' },
      { role: 'tool', toolCallId: 'b', content: 'two' },
      { role: 'user', content: '[Run budget] Turn 1 of 20, 1K tokens, 3s.' },
    ], false);
    assert.deepEqual(out.map((m) => m.role), ['user', 'assistant', 'user']);
    assert.deepEqual(out[2].content, [
      { type: 'tool_result', tool_use_id: 'a', content: 'one' },
      { type: 'tool_result', tool_use_id: 'b', content: 'two' },
      { type: 'text', text: '[Run budget] Turn 1 of 20, 1K tokens, 3s.' },
    ]);
  });
});
