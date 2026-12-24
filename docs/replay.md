# Standalone recording and replay

Agent runs can save a standalone Playwright project under `<REPORT_DIR>/replay` (or `AGENT_REPLAY_DIR`). Each environment profile therefore keeps its own tests, data and replay results. Recording defaults to on; set `AGENT_RECORD_TESTS=false` to disable it.

## What is recorded

- Only code in Playwright MCP's **Ran Playwright code** result from a successful, allowlisted browser call that acts or checks. This includes assertions emitted by the `browser_verify_*` tools. Each statement must be one the recorder knows (a page action, a check, a wait); a call with any other code is left out and its step is marked incomplete.
- `begin_step` associates calls with steps. If the model omits it, the first unreported step is used.
- `capture_value` can read a new non-secret document number from an exact D365 `data-dyn-controlname`. The app constructs `page.getByTestId(...).inputValue()` or `.textContent()` itself and stores the bounded/redacted value. Model-provided JavaScript, arbitrary code tools, credential entry, secret-shaped captures, hidden tools, failed calls and dry-run pseudo-actions are never recorded.
- The F&O menu items and forms the run opened (see [Menu items and forms a case opens](#menu-items-and-forms-a-case-opens)).
- Non-secret parameter rows are written as data. A recording with secret-shaped parameter names or values is refused rather than written to spec/data artifacts. Recorded absolute F&O URLs become environment-relative, D365 busy waits are added, and ADO IDs/URLs become test annotations.
- Saved rows keep their original positions. Values discovered during a run stay in the row that produced them. Newly generated standalone tests skip a row if a value the recording reads is missing.

Failed or incomplete recordings are saved as `test.fixme`; interrupted runs and dry runs do not write a spec. A passing recording is not replaced by a later failed row. Generated config/helpers/package files are created only when missing, and only an unedited older helpers file is updated, so user edits to them are preserved. Generated spec and data paths appear in case artifacts and `results.json`.

## Replay

Build the app, then use the active profile (or `--profile`):

```bash
node dist/cli/index.js replay
node dist/cli/index.js replay 'tests/TC-1234-*.spec.ts' --grep 'row 2' --headed
# Explicitly publish only the fresh results of this invocation:
node dist/cli/index.js replay --upload --plan 1234
```

Replay starts the pinned `@playwright/test` runner directly, with no model and no MCP. It resolves the replay project's install first and otherwise the app's bundled dependency. The active profile supplies the F&O URL, saved storage state and browser selection. The child gets a minimal environment without LLM, ADO or D365 password/token settings. Paths and globs are confined to the replay project. Ctrl+C/SIGTERM cancels the run.

Old JSON/JUnit results are deleted before launch, and upload requires fresh results with ADO case IDs from that invocation. Failed test outcomes can still be uploaded; an interrupted or unsuccessful launch cannot upload stale data. Replay is intentionally a CLI operation, not a Chat/model tool. Chat cannot start it or override its filters/publishing choice.

For a generated standalone project, ordinary manual execution also works (a lockfile is not required or assumed):

```bash
cd <REPORT_DIR>/replay
npm install
npx playwright test
```

The generated config writes HTML, JUnit and JSON reports and retains traces, screenshots and video on failure. `@playwright/test` is pinned exactly to the app's Playwright runtime, `1.64.0-alpha-1789764292000`; `@playwright/mcp` remains `0.0.82`.

## Replay first, agent on a miss (proof of concept)

`run --replay-first` (or `AGENT_REPLAY_FIRST=true`, **Start from the recording** in Settings) starts each case from its passing recording instead of from the model. Off by default.

- The saved fingerprint must match the current source, ID, revision, preconditions, company and step template, including expected results. Parameter row values can vary. A missing or stale fingerprint sends the case to the agent. Replacing a stale fingerprinted spec keeps its previous text in a timestamped backup.
- Incomplete generated tests skip standalone execution. During replay-first the agent can take over from the last verified step.
- The case's spec (`tests/TC-<id>-*.spec.ts`) is read back and run **in the agent's own browser**, one step per call to Playwright MCP's trusted run-code tool. No model is called: no budget sizing, no preflight, no turns.
- A step is replayed only when its recording has actions and, if the step has an expected result, a recorded check (`expect(...)` from a `browser_verify_*` call). Actions that merely ran are never reported as a verified result.
- The first step that throws, has nothing recorded, or has no recorded check is handed to the agent. The replayed steps are already reported as passed and verified; the agent is told which step to start at and why, and works on the page the replay left.
- A case whose every step replays passes with zero tokens. Values the recording captures (`vars.*`) are returned as the case's data, as `capture_value` would.
- If the recorded row count has changed, the selected row has unresolved parameters, or required data is unavailable, the agent follows its normal preflight and execution settings.
- Not replayed (the agent runs them as before): cases with no recording, draft (`test.fixme`) recordings, and cases that use another case's values (`priorValues`, or a step that names another `TC-` id), because the recording holds that earlier run's document number.
- The run-code sandbox has only `page`, so the replay defines the spec's helpers itself: `waitForD365`, `data`, `vars`, relative `page.goto('./…')` resolved against `D365_BASE_URL`, and a subset of `expect` (`toBeVisible`, `toBeHidden`, `toBeChecked`, `toBeEnabled`, `toBeDisabled`, `toHaveValue`, `toHaveText`, `toContainText`, `toHaveCount`, and `.not`). Any other matcher hands the step to the agent.
- Only statements the recorder writes are run. A spec with anything else, such as code added by hand, is left to the agent; `replay` still runs it and lists it first.
- Each recorded step runs only on the F&O host, Microsoft sign-in pages and `AGENT_ALLOWED_HOSTS`. On any other page the step stops and goes to the agent.
- The code run is the spec the app generated in the replay project. Anyone who can edit that project can already run code through `replay`. Keep the replay folder as protected as the saved sign-in.

Known gaps: a check of a number F&O generates (a new order number) cannot hold on a later run, so that step goes to the agent; a step the agent heals is not written back into the passing spec yet.

## Menu items and forms a case opens

Each case result in `results.json` has two lists, each entry once, in the order first opened. The HTML report, the Results page and Chat's run summary show them too.

- `menuItems`: read from the page URL (`mi=`) after every browser action, so a form opened by clicking counts the same as one opened by direct navigation.
- `forms`: the forms and dialogs the page shows, by form name (`data-dyn-form-name`). This covers those that open without changing the URL, such as the create-order dialog. Lookups, column filters and form parts inside another form are left out. The app reads the names with its own read-only code. The list is absent when the page could not be read.
- Only pages on the configured F&O address count. What the previous case left open is not credited to the next case, a menu item F&O does not have (it shows the dashboard instead) is left out, and so is what the clean-up after a case opens or closes.
- The generated test lists what its own recording opened, in the header comment and as `menu-item` and `form` annotations. A test saved without lists gets them from the next passing run of the case (agent, replay-first or `replay`); its code does not change, and a test edited in those places is left alone.
- The standalone `replay` command prints what each row opened, and Playwright's own reports show it as `opened-menu-item` and `opened-form` annotations. `support/helpers.ts` records them. An unedited older copy is updated automatically; an edited one is kept, and the command says that it lists nothing.

## Shared steps and parameter iterations

Nested ADO `compref` shared steps are expanded with their action paths and shared-step IDs. Direct dependencies are read in batches of at most 200 and cached; nested dependencies use the same cache. An unreadable or recursive dependency creates an explicit case problem and a preflight blocked result **before any model or browser execution**. The remaining steps are never presented as a complete test.

All local and shared parameter rows are retained. The default remains row 1. Use `run --all-iterations`, or **All data rows** in Tests, to execute every row in deterministic order. Each row has its own substituted steps, result, logs/artifacts and outcome; case IDs stay stable. Values made by a row are not shared with another row, and failed rows never supply carry values. Direct-run confirmation shows the number of cases and iterations. Chat cannot enable all iterations or alter suite/publishing choices.

Publishing creates one ADO case result with per-row `iterationDetails`, `actionResults`/`actionPath`, and a Failed > Blocked > NotExecuted > Passed worst-outcome rollup. If the service rejects those details, the client retries with the case-level rollup. Artifact attachment and explicit upload confirmation are unchanged. The existing REST publishing flow retains its current first-test-point/service mapping behavior; this stage does **not** claim full multi-configuration/test-point coverage.

## Limitations and validation

Recordings are code generated from a particular run, not a guarantee that selectors or business data remain valid. Review `test.fixme` drafts and environment-specific values before activating them. Saved storage state is sensitive and should be protected like a sign-in. Do not capture secrets intentionally; the tool's checks are a backstop, not a classification system for every possible secret.

The test suite uses generated-spec TypeScript compilation and mocked/local replay and ADO integrations. No live D365 or Azure DevOps validation is claimed by this stage.
