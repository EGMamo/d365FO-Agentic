# d365FO-Agentic

A desktop assistant for testing Microsoft Dynamics 365 Finance & Operations sandboxes. The assistant runs test cases through Playwright and checks expected results against the F&O pages. Chat and Tests share a single AI connection.

## The workflow

The app has four pages.

- **Chat** can check setup, help choose cases, follow a run and explain its results. Conversations are saved locally.
- **Tests** lets you edit local cases or load an Azure DevOps plan and suite. You can follow progress and stop a run from any page.
- **Results** shows step observations, failures and evidence. You can download HTML, JSON and JUnit reports or upload a run to Azure DevOps.
- **Settings** manages environment profiles, the AI connection, and optional Azure DevOps sign-in.

Chat, Tests, Results, and Settings are pages of one local application rather than separate runtimes. Essential test and result actions can be driven directly from their pages without asking Chat.

## Setup

Use the desktop installer, or build it as described in [desktop/README.md](desktop/README.md).

1. Follow the first-run wizard or choose **Settings → Add environment**. Enter your F&O sandbox URL, sign-in and legal entity. Use a saved browser session for accounts requiring MFA.
2. For Claude, enter your API key and choose **Save and check**. For a local model or company gateway, leave the key blank, choose **Save environment → Set up AI**, then configure **AI connection**. Choose **Save** and **Test connection**. See [provider settings](docs/providers.md) for gateways, proxies and certificates.
3. Look for **In use** on the environment card. Choose **Use** to switch environments and **Check** to verify setup.
4. In **Tests**, load a local folder or an Azure DevOps plan and suite. Filtering keeps existing selections. Choose **Select only shown** to run just the filtered list. Review the count and confirm the run.
5. In **Results**, review the evidence and rerun failed or blocked cases if needed. A rerun targets the affected data rows. Upload a selected run explicitly when needed.

Azure DevOps supports Microsoft-account sign-in through the Azure CLI, or a PAT under Advanced. See [docs/azure-devops.md](docs/azure-devops.md).

## What the runner keeps

- Browser execution with Microsoft Learn grounding and structured step verdicts.
- Expected-result verification: an unchecked expected result cannot become a passing live test.
- F&O direct page links, stable control names, busy/loading waits, and smaller snapshots.
- A small local map of learned forms and controls, including UK vendor/supplier aliases.
- Values recorded within a case, bounded execution, cancellation, screenshots, and failure traces.
- Preflight placeholder classification with `block`, `partial`, and `off` modes; batch step verdicts and dependency-aware blocked-versus-failed results.
- Azure DevOps nested shared steps and local and shared parameter rows. Runs use the first row by default.
- Optional read-only F&O OData lookups, including browser/PKCE, password, and Azure CLI sign-in, to fill suitable unresolved existing-data parameters.
- Optional D365 F&O MCP server (`d365-fno`) over Streamable HTTP, separate from the Dynamics 365 ERP MCP server: a loopback gateway token file or a hosted API key, read on each request. See [docs/d365fo.md](docs/d365fo.md).
- Explicit, confirmed save-back of agent-chosen values to empty Azure DevOps parameters only, with readback verification and rollback; best-effort discard of unsaved F&O changes after unsuccessful cases.
- Optional standalone Playwright recording from successful allowlisted MCP calls, safe dynamic D365 value capture, and AI-free CLI replay with fresh-result upload protection.
- Production, host, tool, legal-entity, and destructive-action restrictions; secret masking.

Cases run in the selected order with separate browser state. If a case explicitly names a prerequisite such as `TC-123`, the agent can see values recorded by that earlier passing case in the same run and data row. The runner leaves the written steps and parameters intact. A rerun starts fresh, so include any prerequisites it needs. See [F&O test data](docs/d365fo.md) and [standalone replay](docs/replay.md).

Choose **Diagnostic only** in Tests to skip clicks and typing. A diagnostic run can check setup but cannot verify a business workflow.

## Development

Node.js 20 or later:

```bash
npm ci
npm run lint
npm test
npm run ui -- --no-open
```

To run the browser checks, use `npx playwright install chromium` once and then `npm run test:ui`. To use an installed browser, set `CHROMIUM_EXECUTABLE_PATH` to its executable. The checks use temporary local data and a simulated runner. They require no credentials.

Playwright is pinned to the exact `1.64.0-alpha` build that the bundled `@playwright/mcp` (see `desktop/package.json` → `bundle.playwrightMcp`) depends on, so the whole stack runs one Playwright. Bump both together, or `npm audit`/install will resolve two conflicting copies.

`ui` serves the same Chat/Tests/Results/Settings pages for development. Browser-only Chat refuses live model-initiated runs and uploads because there is no native desktop approver; use the page buttons for those operations. See [docs/architecture.md](docs/architecture.md) and [docs/chat.md](docs/chat.md).

Internal CLI examples:

```bash
node dist/cli/index.js doctor
node dist/cli/index.js discover --local examples/testcases
node dist/cli/index.js run --local examples/testcases --case TC-SMOKE-LOGIN --fail-on failed,blocked
node dist/cli/index.js run --plan 1234 --suite 5678 --all-iterations --fail-on failed,blocked
node dist/cli/index.js run --plan 1234 --suite 5678 --case 42 --case-row 42:2
node dist/cli/index.js replay 'tests/TC-1234-*.spec.ts'
node dist/cli/index.js upload --input reports/results.json --plan 1234
node dist/cli/index.js session-login
node dist/cli/index.js d365-data-login
node dist/cli/index.js save-parameters --input reports/results.json
```

With `--case`, repeat `--case-row ID:ROW` to select specific rows, numbered from 1. Selected cases without a row option use row 1. Use `--all-iterations` on its own to include every row of each selected case.

The Tests page and CLI both read visible `.json` files with names of 1–80 letters, digits, dots, dashes or underscores before the extension. Hidden files and other filenames are ignored. A folder run stops if a case file is invalid or two cases share an ID. You can still run specific valid cases with `--case A,B`. If either ID is missing or ambiguous, the run stops before executing any cases.

An explicit `--profile` selects an environment by name or permanent ID. The shared AI connection still applies. Process environment variables override saved settings. The setup check reports overrides. Without an active profile, the CLI can read `.env` (see [.env.example](.env.example)).

## Existing installations

Before the first simplified startup, configuration is copied to `backups/before-simplification-v1` in the agent's settings folder, with private file permissions. The shared connection is migrated from a usable selected chat connection, otherwise the active environment's Claude connection. Unsupported old providers need a new Claude connection in Settings; their original files remain in the backup.

Environment IDs, custom report paths, saved sessions, and previous reports remain in place. Conversations from the previous chat runtime are not imported: that runtime's files stay where they are, untouched, until the user removes them. Legacy model, knowledge-base, and replay files are left untouched and unused.

The application no longer exposes Docker studio, the Python/Open WebUI runtime, a second chat engine, model catalogs/overrides, general knowledge-base ranking/pruning, automatic case retries, OData app registrations, Release Planner, or Azure DevOps MCP. Azure DevOps uses its ordinary REST API. The new standalone recorder/replay is limited to the safe allowlisted workflow in [docs/replay.md](docs/replay.md); it is not a general arbitrary-code recorder or Chat-triggered replay/export API.

## Further documentation

- [Desktop builds and smoke tests](desktop/README.md)
- [Architecture and extension points](docs/architecture.md)
- [Chat behavior and storage](docs/chat.md)
- [AI connection and gateways](docs/providers.md)
- [F&O sign-in, evidence, and safety](docs/d365fo.md)
- [Standalone recording and replay](docs/replay.md)
- [Learned form map](docs/self-learning.md)
- [Sandbox validation checklist](docs/sandbox-checklist.md)
- [License](LICENSE)
