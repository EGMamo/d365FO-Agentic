# AI connection

Chat and Tests share the connection under **Settings → AI connection**. You can skip the key in the first-run wizard and return here before starting a run.

1. Choose **Claude (Anthropic)** for the Messages API or **Local or OpenAI-compatible** for a chat completions endpoint that supports function calling.
2. Leave **API URL** empty for Anthropic. For a company gateway use HTTPS. A server running on your own computer can use HTTP on loopback, such as `http://127.0.0.1:11434/v1`.
3. Enter the **API key or token** accepted by that endpoint. The app requires a value even for a local server with authentication turned off. In that case, enter `local`. Under **Advanced connection settings**, use **Gateway bearer token** for gateways that expect `Authorization: Bearer`. This token takes precedence over the API key with the OpenAI-compatible format.
4. Choose **Discover models** or enter the exact **Model** name the endpoint provides. The default for Claude is `claude-opus-4-5-20251101`.
5. Choose **Save**, then **Test connection** to send a real model request. Save errors preserve your entries.

The Claude format sends requests to `POST <url>/v1/messages`. The OpenAI-compatible format uses `POST <url>/v1/chat/completions` with a bearer token. You can paste a base address or the full endpoint for the selected format.

The desktop stores the connection in `ai.env` in the agent's private settings folder. Secret values are masked when read by the settings page and redacted from Chat errors. Chat uses the same provider interface as the runner; it supports text and native function tools, not file/image/audio input. Responses are buffered until the model finishes, while status and tool progress stream to the page over SSE.

For the CLI, use `ANTHROPIC_API_KEY`, optional `ANTHROPIC_BASE_URL` / `ANTHROPIC_AUTH_TOKEN`, `LLM_API_FORMAT` (`anthropic` or `openai`) and `LLM_MODEL` in `.env`. Real process variables always take precedence.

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

- **Certificates:** the operating system's certificate store is trusted in addition to Node's bundled list, so a TLS-inspecting proxy's company root works without configuration. `NODE_EXTRA_CA_CERTS=<file.pem>` adds a root that is not in the OS store. `D365FO_SYSTEM_CA=false` turns the OS store off.
- **Proxy:** `HTTPS_PROXY` / `HTTP_PROXY` route model, Azure DevOps and Microsoft Learn calls; `NO_PROXY` is honoured and the app's own `localhost` services are always direct. The desktop app, which does not inherit a terminal's variables, adopts the operating system's proxy when it is one fixed proxy for both the model endpoint and Azure DevOps. A PAC file that routes hosts differently is not applied automatically: set `HTTPS_PROXY` explicitly if you need it. `D365FO_SYSTEM_PROXY=false` turns the adoption off.
- The F&O browser (Chromium via Playwright) uses the operating system's proxy and certificates on its own.

These need the Node 24 runtime that ships with the desktop app. On an older Node, `doctor` prints a note and requests go direct with Node's bundled certificates.

Existing selected chat connections are migrated when usable, otherwise the active environment's Claude connection is used. Previous provider settings remain in a private configuration backup. Existing reports and conversations are not deleted.
