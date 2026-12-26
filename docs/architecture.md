# Application architecture

## Runtime shape

D365FO Agent is a **modular monolith** with a small process boundary around test execution. It is intentionally not a collection of microservices, a Python application, or an Open WebUI plugin.

```mermaid
flowchart LR
    subgraph Desktop[Electron shell]
        Web[Chat / Tests / Results / Settings]
        Approval[Native run and upload approvals]
    end
    subgraph Application[Local Node application]
        HTTP[Local HTTP + cookie/origin checks]
        Chat[Chat service + conversation repository]
        Ops[Application operation catalog]
        Jobs[Run-job manager]
        API[Optional OpenAPI adapter]
    end
    subgraph Execution[Isolated child process]
        Runner[Runner + F&O orchestrator]
        MCP[Playwright MCP + browser]
    end
    Web --> HTTP
    HTTP --> Chat
    Chat --> Ops
    HTTP --> Ops
    Ops --> Approval
    Ops --> Jobs
    Jobs --> Runner
    Runner --> MCP
    Chat --> Provider[LLM provider]
    Runner --> Provider
    API --> Ops
```

The Electron shell owns packaging, the navigation rail and native confirmation dialogs. Chat, Tests, Results and Settings share one browser page and one local authenticated Node service. The page selects the initial tab and keeps the rail in sync. The runner uses a child process so cancellation can stop its browsers and MCP servers independently.

## Module ownership

- `src/ui/chat/service.ts`: model/tool loop, turn limits, cancellation, and events. It does not know about HTTP or Electron.
- `src/ui/chat/controller.ts`: authenticated conversation routes, SSE delivery, and per-chat cancellation.
- `src/ui/chat/types.ts`: transport-independent repository and tool contracts.
- `src/ui/chat/store.ts`: atomic JSON conversation persistence behind `ChatRepository`.
- `src/ui/chat/catalog.ts`: converts the application operation catalog into LLM tool definitions.
- `src/ui/tools.ts`: the operation schemas and run/result presentations shared by Chat and the optional OpenAPI adapter.
- `src/ui/server.ts`: composition root and application-operation executor. Live run/upload policy stays in the existing reserved-job path.
- `src/core/runner.ts` and `src/agent/`: test discovery, execution, verification, guardrails, and evidence; unchanged by the Chat architecture.
- `web/app.js` coordinates navigation, the desktop bridge and live run updates. The Chat, Tests, Results and Settings pages each own their controls and data loading in `chat.js`, `tests.js`, `results.js` and `settings.js`. Shared DOM, request, dialog and feedback helpers live in `ui.js`.
- `desktop/shell/main.mjs`: one web view plus the native rail and approval UI.

The design uses **dependency inversion**, **ports and adapters**, and **controller–service–repository** only where these reduce coupling. No abstract service hierarchy or generic framework is required.

## Security boundaries

The browser API remains loopback-only, token-cookie authenticated, Host-header checked, and protected against cross-origin writes. Its token is new at each start, and `ui` opens an app that is already running only after that app has proved it knows the token. A saved key or token is asked for again when the address it is sent to moves to another server. Provider secrets stay in the Node service and are redacted from Chat errors. The frontend renders model/user text through DOM text nodes rather than injected HTML; `web/markdown.js` parses assistant Markdown into a tree and builds elements from it, never HTML strings, and links only http(s) addresses.

Chat operations use the same executor as other application actions. A dry-run remains a diagnostic only. Live runs, reruns, uploads, switching the environment and stopping a run still require, when Chat asks for them, the native approval supplied by Electron; model text cannot approve them. The reservation and history-finalization behavior is shared with page-initiated operations.

The optional `/tools` endpoint is a thin OpenAPI adapter for integration clients holding the tool token, not another backend or another implementation of the operations. It refuses any request with an `Origin` header (that is, from a web page) and offers no CORS. The old `/model/v1` protocol bridge has been removed.

## Intentional extension points

- **Another provider/protocol:** implement `LlmProvider` and select it in `src/llm/index.ts`. Chat and the test runner use the same interface. Provider adaptation belongs in `src/llm/`, not `web/` or the Electron shell. Two exist: the Claude Messages API (`anthropic.ts`) and OpenAI-compatible chat completions for gateways (`openai.ts`), chosen by `LLM_API_FORMAT`.
- **Network:** `src/net/network.ts` adds the OS certificate store and the environment proxy to Node once per process (CLI and Electron main). Outbound calls use Node's `fetch`, so they inherit both.
- **Token streaming:** extend the provider through an optional streaming method, then map deltas to `ChatEvent`. The SSE controller and frontend event handling do not need to move into the provider. Preserve non-streaming providers as a supported case.
- **Run history index:** `src/ui/run-index.ts` caches what each run folder holds (its meta.json and the case outcomes from results.json), so Results opens without reading every run again and can show each case's recent live results. The folders stay the source of truth: the CLI and the workflow write them as before, every read re-checks each run's files by modified time and size, and deleting the cache loses nothing. On Node 24 and later (the desktop app) the cache is `history-index.sqlite` in the app's data folder, never the workspace, which may be synced by OneDrive (SQLite warns against synced and network folders). On Node 20 and 22, where `node:sqlite` is missing or experimental, it is kept in memory. A cache file that fails its check or has another schema version is replaced.
- **Stronger chat persistence/querying:** implement `ChatRepository` with SQLite or another transactional store. Keep `service.ts` and its tests unchanged. JSON is intentionally sufficient for one local user; do not add a database server just for conversations.
- **New Chat action:** add its schema to `src/ui/tools.ts`, then implement it in the shared executor in `server.ts`. Both the Chat tool schema and the optional OpenAPI document are generated from that catalog. Put native destructive-action approval in the operation, not the prompt or UI.
- **Replacement desktop/web transport:** retain `ChatService`, `ChatRepository`, and the operation executor; replace only the controller or shell.

## Limits and failure behavior

A chat message is capped at 32,000 characters, a conversation at 500 persisted messages, a serialized tool result at 30,000 characters, and a response at 16 consecutive model turns by default. Recent history is trimmed from the provider prompt at 240,000 characters, always starting at a user turn so tool calls stay paired with their results; the complete conversation remains persisted. The model's signed reasoning (Claude `thinking` blocks) is stored with its turn and sent back unchanged while the history before it is whole. It is left out once Chat trims the start of the history or the runner collapses older tool results, because it is bound to the exact history that produced it. The page never receives it. Chat can be cancelled without deleting history, and a stopped tool batch is closed with explicit cancellation results so the next turn stays valid. Provider failures retain the user message but do not fabricate an assistant answer. Tool failures are returned to the model with progress events rather than crashing the conversation.

Run progress is tracked incrementally from runner log markers, independently of the bounded 5,000-line UI log. This preserves totals and completed iterations during verbose runs without retaining or reparsing the entire output.

## Verification strategy

- Repository tests cover reload durability, concurrent appends, and damaged-file isolation.
- Service tests cover tool ordering, failures, turn limits, and provider outages.
- HTTP tests cover SSE persistence and native approval on the direct Chat path.
- Existing tool API tests continue to prove reservation, approval, progress, results, and comparison invariants.
- Packaged desktop smoke covers conversation CRUD/reload and all four pages, without a model key; `E2E_MODEL=true` adds a real model check when an E2E Anthropic key is supplied.

Run `npm run lint`, `npm test`, `npm run test:ui` and `npm --prefix desktop run stage`, then package and smoke-test on each native target before a release. The browser checks use the local UI server and a temporary workspace. See [development setup](../README.md#development) for Chromium options.
