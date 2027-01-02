# AI connection

Chat and Tests share the connection under **Settings → AI connection**. You can skip the key in the first-run wizard and return here before starting a run.

1. Choose **Claude (Anthropic)** for the Messages API or **Local or OpenAI-compatible** for a chat completions endpoint that supports function calling.
2. Leave **API URL** empty for Anthropic. For a company gateway use HTTPS. A server running on your own computer can use HTTP on loopback, such as `http://127.0.0.1:11434/v1`. The key is sent to that server only: an answer that redirects to another server is an error, so enter the final address.
3. Enter the **API key or token** accepted by that endpoint. The app requires a value even for a local server with authentication turned off. In that case, enter `local`. Under **Advanced connection settings**, use **Gateway bearer token** for gateways that expect `Authorization: Bearer`. This token takes precedence over the API key with the OpenAI-compatible format.
4. Choose **Discover models** or enter the exact **Model** name the endpoint provides. The default for Claude is `claude-opus-5-5`. Claude Opus 4.5 retires on 22 January 2027; **Test connection** and `doctor` warn while it is selected.
5. Choose **Save**, then **Test connection** to send a real model request. Save errors preserve your entries.

The Claude format sends requests to `POST <url>/v1/messages`. The OpenAI-compatible format uses `POST <url>/v1/chat/completions` with a bearer token. You can paste a base address or the full endpoint for the selected format.

The desktop stores the connection in `ai.env` in the agent's private settings folder. Secret values are masked when read by the settings page and redacted from Chat errors.

**Saved secrets are encrypted.** On Windows and macOS the desktop app encrypts every saved key, token and password (in `ai.env` and in each profile) with Electron `safeStorage`: DPAPI for the signed-in Windows user, or the macOS Keychain. A value on disk then reads `sealed:v1:…`; the other settings stay plain text. Secrets saved by an earlier version are encrypted the first time the app starts. The commands the app starts (checks, runs, uploads) are handed the secrets they need. Things to know:

- Only the same Windows user on the same computer can unlock them. After moving the settings folder to another computer or user, enter the secrets again in Settings; the app says which ones it could not unlock.
- The command line cannot read an encrypted value. To run the CLI against a profile the app saved, set the secret in the environment (for example `D365_PASSWORD`, `AZDO_PAT`, `ANTHROPIC_API_KEY`); `doctor` lists the ones it could not read. The CLI's `ui` command and `.env` keep plain text, as before.
- Linux keeps plain text, because without a secret store `safeStorage` uses a fixed key that protects nothing.
- The same protection covers the data-access sign-in the app keeps for OData checks (`odata/<profile>.json`), the settings backup an earlier upgrade made (`backups/before-simplification-v1/`) and the old per-model files in `models/`. A data-access sign-in saved from the command line is plain text until the app next starts or finishes a run; once encrypted, the CLI on its own asks you to run `d365fo-agent d365-data-login` again.
- The saved browser session (`sessions/<profile>.json`) is not encrypted: the browser tools read that file directly. It holds the F&O sign-in cookies, so treat the settings folder as private and sign out (Settings, or delete the file) on a shared computer.

Chat uses the same provider interface as the runner; it supports text and native function tools, not file/image/audio input. Responses are buffered until the model finishes, while status and tool progress stream to the page over SSE.

### Model settings that depend on the model

- **API version:** the Claude format uses `@anthropic-ai/sdk` 1.x, which sends `anthropic-version: 2026-10-21`. Behind Amazon Bedrock that version needs Claude 4.7 or later, so a gateway that routes to an older Bedrock model has to move to a newer one. The SDK is licensed under Apache 2.0 from 1.0.0 (MIT before).
- **Credentials** go out exactly as before: an API key in `X-Api-Key`, a token in `Authorization: Bearer`, and both when both are set. With neither, nothing is sent; the app never falls back to a sign-in profile or other credentials found on the computer.
- **Temperature** is never sent on the Claude format, because API version 2026-10-21 refuses it on every model. `LLM_TEMPERATURE` applies only to the OpenAI-compatible format, and there it is never sent to Claude 4.7 or later, nor to Fable or Mythos, which reject it; earlier Claude models get 0.1 unless it sets another value, and a gateway model name that names no Claude model gets one only when it is set.
- **Effort** (`LLM_EFFORT`: `low`, `medium`, `high`, `xhigh` or `max`) sets thinking depth for test runs and Chat on the Claude format, for models that support it. A level the model lacks (`xhigh` before Opus 4.7 and Sonnet 5, `max` on Opus 4.5) is sent as `high`. Unset, the model's own default applies (`medium` on Claude Opus 5.5). Placeholder checks, budget sizing and **Test connection** always ask for `low`. The OpenAI-compatible format sends no effort, because gateways translate it differently.
- **Tool choice:** through the OpenAI-compatible format, tools are normally required on each turn. For Claude Opus 5.5, Sonnet 5.5 and Fable 5.1 or later, which reject a forced tool choice, the app sends `auto` instead.
- **Max tokens** defaults to 16,000, which leaves room for the thinking current models always do.
- **Reasoning between turns:** on the Claude format, the model's thinking blocks go back with each later turn, so it keeps its earlier reasoning during a case or a chat. They are left out once older history is trimmed or collapsed. If the endpoint refuses one, the app retries once without any. The OpenAI-compatible format carries none.
- **Cost** is estimated from the tokens each call reports and shown per case and per run in Results and at the end of a CLI run. Claude models are priced at Anthropic's list prices (cache reads and 5-minute cache writes included; Claude Haiku 5.5's higher price for prompts over 100,000 tokens applied per call). A cloud platform, US-only inference, a company gateway or a negotiated rate can cost something else: set `LLM_PRICE` (Settings, **Advanced connection settings**, **Price per million tokens**) to `input,output[,cache read[,cache write]]` in US dollars per million tokens, for example `4,20,0.2,5`. Cache prices left out are charged at the input price. A model with no list price and no `LLM_PRICE` shows no cost; the run total then says how many cases it leaves out. There is no cost limit. `AGENT_MAX_TOKENS_PER_TEST` counts tokens as before: input not read from the cache, plus output. On the Claude format it subtracts cache reads from `input_tokens`, which already leaves them out, so with the prompt cache on it is mostly output. The budget-sizing call is in the cost, not in that count.
- **Usage meter.** After each turn the model gets one short message of its own after the tool results, which stay unchanged, for example `[Run budget] Turn 18 of 42, 61K of 120K tokens, about $0.84, 3m 10s of 9m.`, so it can pace itself instead of running into the limit. The system prompt says where the line comes from. Calls the run refused or held do not use a turn, so the turn count can stay the same for a few calls while the tokens go up. The tokens are the ones `AGENT_MAX_TOKENS_PER_TEST` counts, and the cost is left out when there is no price. Set `AGENT_USAGE_METER=false` to turn it off, for example if a small gateway model reacts badly to it. The idea comes from Microsoft Research's Freehand harness; its paper did not measure the meter on its own, so compare a few live cases with it on and off.
- A **safety refusal** from the model ends a test case as blocked, with the reason, and Chat says the model declined.

For the CLI, use `ANTHROPIC_API_KEY`, optional `ANTHROPIC_BASE_URL` / `ANTHROPIC_AUTH_TOKEN`, `LLM_API_FORMAT` (`anthropic` or `openai`) and `LLM_MODEL` in the process environment or configure the shared connection in Settings. A working-folder `.env` cannot select a gateway or model. Keep the credential with its endpoint. Real process variables always take precedence.

## When a company gateway does not connect

Run **Check setup** (or `node dist/cli/index.js doctor`). It prints the network setup, the API format, and whether `<url>/v1/models` answers:

| What you see | Likely cause | What to change |
|---|---|---|
| `NOT REACHABLE ... ENOTFOUND` / `ECONNREFUSED` / timeout | Not on the company network or VPN, or a proxy is required | Connect the VPN; set `HTTPS_PROXY` if your network needs one |
| `self-signed certificate in certificate chain` / `unable to get local issuer certificate` | TLS inspection with a company root certificate | Ensure the root is in the OS store (IT normally installs it), or set `NODE_EXTRA_CA_CERTS` to its PEM file |
| HTTP 404 on test, model list works | Wrong API format | Switch **API format** to OpenAI-compatible (or back) |
| HTTP 401/403 | Key refused, or wrong header | Check the key; for Claude format try the bearer token field instead |
| "did not accept the model name" | The gateway uses its own model names | Copy a name from the model list `doctor` prints |

## Corporate networks

Each process (the desktop app and every run it starts) prepares Node's networking once at start-up:

- **Certificates:** the operating system's certificate store is trusted in addition to Node's bundled list, so a TLS-inspecting proxy's company root works without configuration. `NODE_EXTRA_CA_CERTS=<file.pem>` adds a root that is not in the OS store; set it in the real environment, because it is not read from `.env`. `D365FO_SYSTEM_CA=false` turns the OS store off.
- **Proxy:** `HTTPS_PROXY` / `HTTP_PROXY` route model, Azure DevOps and Microsoft Learn calls; `NO_PROXY` is honoured and the app's own `localhost` services are always direct. The desktop app, which does not inherit a terminal's variables, adopts the operating system's proxy when it is one fixed proxy for both the model endpoint and Azure DevOps. A PAC file that routes hosts differently is not applied automatically: set `HTTPS_PROXY` explicitly if you need it. `D365FO_SYSTEM_PROXY=false` turns the adoption off.
- The F&O browser (Chromium via Playwright) uses the operating system's proxy and certificates on its own.

These need the Node 24 runtime that ships with the desktop app. On an older Node, `doctor` prints a note and requests go direct with Node's bundled certificates.

Existing selected chat connections are migrated when usable, otherwise the active environment's Claude connection is used. Previous provider settings remain in a private configuration backup. Existing reports and conversations are not deleted.
