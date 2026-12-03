# d365FO-Agentic — agent instructions

Desktop assistant for testing Microsoft Dynamics 365 Finance & Operations sandboxes. One Node service + Electron window (Chat / Tests / Results / Settings) and a CLI. Builds to `dist/`.

## Prerequisites
- Node.js >= 20 (CI tests 20, 22, 24).
- No Python, Docker, uv, or Open WebUI needed.

## Install
```bash
npm ci
```

## Commands (run at repo root unless noted)

| Command | What it does |
|---|---|
| `npm run build` | Clean + `tsc` compile `src/` → `dist/`. Required before `test`, `ui`, or `node dist/cli/index.js ...`. |
| `npm run dev` | Clean + `tsc --watch`. |
| `npm run lint` | `tsc --noEmit --noUnusedLocals --noUnusedParameters` (the only lint; there is no eslint/prettier). |
| `npm run typecheck` | `tsc --noEmit`. |
| `npm test` | `npm run build && node scripts/run-tests.mjs` — runs every `dist/**/*.test.js` with the built-in `node --test`. |
| `npm run ui` | Build + serve the Chat/Tests/Results/Settings pages locally (`node dist/cli/index.js ui`). |
| `npm run agent` / `npm start` | `node dist/cli/index.js` (CLI entrypoint). |

### Run a single test / focused package
Tests are colocated as `*.test.ts` under `src/` and compiled to `dist/**/*.test.js`. You must build first:
```bash
npm run build
node scripts/run-tests.mjs <substring>     # filter compiled test files by path substring
# or directly:
node --test dist/<path>/<name>.test.js
```
There is no vitest/jest; `scripts/run-tests.mjs` lists `dist/` itself so it works on every Node >= 20.

### CLI examples
```bash
node dist/cli/index.js doctor
node dist/cli/index.js discover --local examples/testcases
node dist/cli/index.js run --local examples/testcases --case TC-SMOKE-LOGIN --fail-on failed,blocked
node dist/cli/index.js run --plan 1234 --suite 5678 --all-iterations --fail-on failed,blocked
node dist/cli/index.js replay 'tests/TC-1234-*.spec.ts'
node dist/cli/index.js upload --input reports/results.json --plan 1234
node dist/cli/index.js session-login
node dist/cli/index.js d365-data-login
node dist/cli/index.js save-parameters --input reports/results.json
```

## Playwright pin (do not drift)
`@playwright/test`, `playwright`, and the bundled `@playwright/mcp` (desktop, version 0.0.82) are pinned to the exact `1.64.0-alpha-1789764292000` build in root, `desktop/app`, and `desktop/runtime/package.json`. Bump all of them together, or install/`npm audit` will resolve two conflicting Playwright copies.

## Desktop (separate package)
```bash
cd desktop
npm ci
npm start      # stage + electron (dev)
npm run dist   # stage + electron-builder installer
npm run smoke  # smoke-check the staged app
npm run dist:release   # release build (runs scripts/check-release.mjs first)
```
Staging checks the committed `desktop/runtime/package.json` against app dependencies. When application dependencies or the Playwright pin change, run `npm run lock:runtime` (in `desktop/`) and commit the regenerated runtime manifest + lockfile.

## Environment
- `.env` is **gitignored and local-only** — the local `.env` contains real credentials (AZDO PAT, D365 password). Never commit it, never paste its values.
- `.env.example` is the template; copy it to `.env` and fill in what you need.
- Desktop users configure connections in Settings; `.env` is only the CLI fallback (`dotenv`).
- `PW_HEADLESS=true`, `PW_TRACE=on-failure` by default; `AGENT_DRY_RUN=false`. See `.env.example` and `docs/providers.md` for company gateways/proxies/certs.

## CI
`.github/workflows/ci.yml`: `npm ci`, `npm run lint`, `npm test` on Node 20/22/24, plus a separate `audit` job (high level) for prod deps, `desktop/runtime`, and `desktop`. Other workflows: `desktop.yml`, `agent-run.yml`.

## Entry points & structure
- `src/index.ts` — library exports (`loadConfig`, `createLlmProvider`, `AgentOrchestrator`, `AzureDevOpsClient`, `writeReports`, `loadLocalTestCases`, `discoverTestCases`, `executeTestRun`).
- `src/cli/` — CLI commands.
- `src/{agent,config,core,d365fo,desktop,devops,knowledge,llm,mcp,net,profiles,replay,reporting,runtime,testing,ui,utils}/` — domain modules.
- `desktop/shell/main.mjs` — Electron main; `desktop/app/web/*` — frontend pages.
- `docs/` — e2e-loop-handoff.md (live Azure DevOps e2e loop), architecture.md, chat.md, providers.md, d365fo.md, replay.md, self-learning.md, sandbox-checklist.md, azure-devops.md.

## Gitignored outputs (do not commit)
`dist/`, `node_modules/`, `*.tsbuildinfo`, `.env*`, `*.log`, `reports/`, `artifacts/`, `traces/`, `screenshots/`, `videos/`, `.playwright-mcp/`, `.d365fo-session/`, `*storage-state*.json`, `knowledge/` (local), `.d365fo-agent/`, `.vscode/`, `.idea/`, and root-level `/*.png` and `/*snap*.md`.

## Browser screenshots and page snapshots
When driving a browser (Playwright MCP or otherwise) during a session, save screenshots and page snapshots under `screenshots/` or `.playwright-mcp/`, never the repo root. Delete them when the session no longer needs them; never commit them.
