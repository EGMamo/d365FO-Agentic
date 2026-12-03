# E2E loop handoff: running the Azure DevOps test cases live

State as of 2026-12-03. This is for whoever continues the loop: run the Azure DevOps test cases against the F&O sandbox, diagnose what fails, fix, rerun. The paste-ready prompt is at the end.

## Where the test cases are

- Azure DevOps organisation `ETIC-FnO-Tech`, project `D365-Agentic-ERP`, **test plan 23**.
- **Suite 24** (10 cases, TC-S2P-072 to -129) and **suite 35** "Source-to-Pay E2E v5" (35 cases, TC-S2P-E2E-001 to -047).
- `.env` still names plan 8 / suite 9, which no longer exist. Pass `--plan 23 --suite <id>` on every run and leave `.env` alone.
- Cases chain: a later case says "the purchase order number assigned in TC-S2P-083". Suite 24 dependency order (case ids in brackets): 072 [34], 073 [27], 083 [30] → 088 [29] → 093 [25] → 094 [26] / 095 [33] → 118 [28] → 119 [32], 129 [31]. Suite 35 chains: 001→006, 013→018, 036→041, 007→012, 031→035, 042→047. Run in that order and fix the head of a chain first; a downstream block is not a separate bug.

## How to run

```bash
npm ci && npm run build
node dist/cli/index.js doctor
node dist/cli/index.js discover --plan 23 --suite 24
# one run, in dependency order (case ids preserve the order given):
env -u ANTHROPIC_BASE_URL AGENT_VERBOSE=true node dist/cli/index.js run --plan 23 --suite 24 --case 34,27,30,29,25,26,33,28,32,31
```

- **`env -u ANTHROPIC_BASE_URL`**: some shells set it, and it overrides the gateway in the desktop app's saved settings (symptom: HTTP 401).
- Copy `dist/` first (`cp -R dist /tmp/run-dist`) if you will keep editing source while a run goes, because `npm run build` cleans `dist/`.
- A run needs network access to dev.azure.com, `nl-fo-uup.operations.eu.dynamics.com`, `login.microsoftonline.com`, the LLM gateway, and write access to `~/Library/Application Support/d365fo-agentic` (OData token cache). In a sandboxed shell, lift the sandbox for the run.
- Run results land in `reports/results.json`; copy them aside after each run. `AGENT_VERBOSE=true` logs every tool call. Never commit `reports/`.
- The saved D365 session is usually stale. The app now signs in itself with the configured test account (see below); you only need `session-login` if MFA is required.

## Model and credits

- The app's configured model (Kilo, `~anthropic/claude-haiku-latest`) is too weak: it stalls in F&O dialogs. **Sonnet** (`LLM_MODEL='~anthropic/claude-sonnet-latest'` on the Kilo gateway, or `claude-sonnet-5-5` on OpenCode) is the only model seen to pass a full case.
- Kilo free models (`kilo-auto/free`) hit a usage limit within five cases and failed on tool errors. Gemini free tier (`gemini-3.5-flash-lite`) works with the app but runs out of quota in minutes. ChatGPT and Antigravity subscriptions give no API access; do not extract tokens from them.
- Cost seen: roughly $1–2 per case on Sonnet; a 10-case suite 24 run is about $15–20. **Credits ran out on 2026-12-03**; the next run needs funded credits (Kilo at https://app.kilo.ai/profile).
- Keys live only in the desktop app's `ai.env` or a gitignored local file. Never paste or commit them.

## Where the tokens go (measured 2026-12-03)

From the `[agent] tokens:` lines of the three Sonnet suite 24 logs (`reports/loop/run-s24-sonnet{1,2,3}.log`), priced at Sonnet list rates (input $3, cache read $0.30, cache write $3.75, output $15 per million):

- About 30k input tokens per turn, 85–91% served from the prompt cache, about 60 turns per case (up to 127). A full 10-case run is about 600 turns and $12–15.
- **Every cache miss followed a context collapse** (135 of 135, 139 of 139, 89 of 89). Collapsing the previous snapshot each turn rewrote history, so the next call re-paid the whole history at the cache-write rate. That was $4.5–6.6 of each run and nearly all of the "new tokens" that tripped the per-case token budget (5 of 10 cases in sonnet1 stopped on it). `src/agent/context.ts` now collapses in batches, so the history stays append-only between batches.
- The fixed prefix (system prompt about 4k tokens, tool schemas about 13k) is cached but read on every turn: about $3 a run.
- Output is about $1.5 a run. The rest is turn count: cases that wander (guessing menu-item URLs, retrying the same search) cost the most.

## What was fixed (PR #56) and why

The first suite 24 baseline passed 0 of 10. Most blocks were the harness, not F&O:

| Problem | Fix |
|---|---|
| Expired session landed every case on the sign-in page; the model burned 10+ turns or used the wrong field | The app signs in itself (`signInIfAsked`), trusted and origin-checked; waits for a slow login page; presses the form's own Next button (AADSTS90100) |
| `--probe-session` called an expired session live (`login.windows.net`) | Sign-in host list |
| Steps use US captions; the sandbox shows UK ones (Supplier, Purchase ledger, Stock management) and a guessed menu item opens the dashboard | Page search fallback picks the result whose caption and module path match; `browser_find` retries with UK wording in the same call |
| Tool results to the model were cut at 1,000 chars, hiding dialogs | 8,000 chars, input roles kept, open dialog shown first |
| The app closed the dialog the step had just opened | A dialog the step names stays open |
| F&O re-renders refs between snapshot and action | Retry once on the same role+name with the fresh ref |
| Same snapshot/find refused for the rest of a step even after a click | Any page-changing action clears the memory; failed reads don't count |
| Refused calls use no turn, so a looping model ran to the timeout | A case ends after 8 refusals in a row |
| Screenshots the model cannot see ate a third of its turns | Counted as observations, with a note |
| Fixed budgets were wrong both ways | The model sizes each case's turns, time and tokens (`src/agent/budget.ts`), bounded 6–35 turns, 30–225 s, 30k–300k tokens per step; falls back to 14 turns / 90 s / 120k tokens per step; explicit `AGENT_TEST_TIMEOUT_MS` / `AGENT_MAX_TOKENS_PER_TEST` are used exactly; `AGENT_AUTO_BUDGET=false` turns it off |
| No value moved between cases | A case that names an earlier case of the run is shown the values that case recorded (when it passed); otherwise the agent picks a suitable record (`src/core/carry.ts`) |
| Gemini rejected requests | OpenAI-compatible provider returns `extra_content` (thought signatures) unchanged |

Several of these reverse parts of the Nov 29 stack (#50–53): the 1,000-char cap, step-scoped hold memory, errored reads counting as observations, and the rule that no value leaves its case.

## Progress: suite 24, latest result per case (Sonnet via Kilo, 2026-12-03)

Baseline before any fix (Haiku, 2026-12-02): 0 of 10 passed, all blocked. Now 2 of 10 pass.

| Case | Title | Result | Why |
|---|---|---|---|
| 072 [34] | Purchase requisition with catalog lines | Blocked at step 4 (3 steps pass) | The step says "Add items"; this sandbox's toolbar has Add line / Add products / External catalogues. Test wording, not code |
| 073 [27] | Noncatalog requisition line | Failed at step 6 (5 of 7 pass) | Requested date 2026-11-24 is now in the past; F&O rejects "must not be before today". Test data |
| 083 [30] | Create purchase order | **Pass (7/7)** | Needed every harness fix below; fails on Haiku, passes on Sonnet |
| 088 [29] | Confirm purchase order | **Pass** | Used the PO that 083 created (carry between cases works) |
| 093 [25] | Register arrival | Failed at step 2 | "PO not listed in the Receipts FastTab after Update for warehouse 11". Not diagnosed: check the PO's delivery warehouse/site and whether the Arrival overview needs the PO's inbound-order setup |
| 094 [26] | Partial product receipt | Failed at step 4 | "No cost rollup is found for item T0100". F&O setup |
| 095 [33] | Full product receipt | Blocked at step 4 | Same cost rollup gap |
| 118 [28] | Vendor invoice from PO | Timed out at step 2 | Slow Purchase update dialog; needs a receipt (094/095) to match, so also blocked by the cost gap |
| 119 [32] | Non-PO vendor invoice | Completed all 7 steps but hit the token budget; later run stopped by credits | Not yet rerun with the model-assigned budgets |
| 129 [31] | Vendor payment journal | Failed at step 1 | No payment line to settle; depends on the invoice cases |

Suite 35 has not been run. Every run of 083 leaves a draft purchase order in USMF.

## Findings

**Root causes in the harness (fixed in PR #56):** the agent could not sign in unaided; tool results were cut at 1,000 characters so it never saw a dialog; the app closed the dialog a step had just opened; snapshots and finds were refused after the page had changed; refs went stale as F&O re-rendered; screenshots it cannot see ate its turns; the budgets were flat and too small; no value moved between cases. See the table above for each fix.

**Model:** the saved Haiku model cannot work F&O dialogs even with all fixes. Sonnet passes. Free models (Kilo, OpenCode, Gemini free tier) are rate-limited or too weak.

**Sandbox / environment (needs a person in F&O, not code):**
- Item T0100 has no cost rollup, so product receipts cannot post (blocks 094, 095, and through them 118 and probably 119/129).
- USMF labels are UK English (Supplier, Purchase ledger, Stock management) while the steps are US English. The app now bridges this, but expect new wording gaps.
- Date fields in the cases are fixed dates and go stale (see 073).

**Test cases (needs editing in Azure DevOps):**
- 072: replace "Add items" with the sandbox's actual controls ("Add products"), or enable the catalog feature.
- 073: update 2026-11-24 to a date on or after the run date, or leave it unset so the agent picks one.
- Cases that say "the number assigned in TC-S2P-083" only work when run in the same run as 083, in order.

**Behaviour to know:** the agent sometimes reports a step it could not verify as unverified, and the app then does not count it as a pass (088 showed this once; the rerun passed). Do not loosen that.

**Known risk of the changes:** several fixes reverse parts of the Nov 29 stack (#50 to #53). A future change that re-tightens the result cap or the hold memory will bring the dialog blindness back; the tests in `playwright-response.test.ts` and `orchestrator-loop.test.ts` cover it.

## Rules that kept this honest

- Classify each non-pass as **code bug** (fix it), **environment/data gap** (report it, do not loop on it) or **flake** (retry once). "All pass" is capped by the data gaps above until they are fixed.
- Never soften a verdict to get a pass. A step whose expected result was not verified against the page is not a pass.
- For each fix: add a colocated `*.test.ts`, run `npm run lint && npm test`, and never commit `reports/` or stray screenshots/snapshots (the agent sometimes writes them in the repo root; delete them).
- Probe through the app's own commands (`run --local` with a probe case, `doctor`, `discover`). Do not script credential use outside the app.

## Prompt to run the loop again

> Continue the end-to-end test-and-fix loop in this repository (read `docs/e2e-loop-handoff.md` first). Azure DevOps test plan 23 holds the test cases: suite 24 (10 cases) and suite 35 (35 cases). Goal: every case passes against the F&O sandbox.
>
> 1. Confirm a funded LLM key and use Sonnet (see "Model and credits"). Run `doctor` with `env -u ANTHROPIC_BASE_URL`. If credits are missing, ask me for exactly what you need and do what you can from the repo meanwhile.
> 2. Run suite 24 in dependency order (see "Where the test cases are"), then suite 35 chain by chain. After each run copy `reports/results.json` aside.
> 3. For each non-pass, read the verbose log and classify it as code bug, environment/data gap, or flake. Fix code bugs with a test each, rerun that case, and open or update a PR. Report data and wording gaps to me with the exact item and fix needed (T0100 cost price, stale 2026-11-24 dates, the "Add items" wording). Do not loop on them.
> 4. Never soften a verdict, commit `reports/`, paste secrets, or extract tokens from a subscription app. Tell me early what caps "all pass".
> 5. Stop and ask me when credits run out, or when a decision is mine (model choice, changing test cases, changing sandbox data).
