# Azure DevOps setup

The app connects to Azure DevOps through its REST API (version 7.1) ([`src/devops/client.ts`](../src/devops/client.ts)). Reading test cases and uploading results always use this client. It signs in one of two ways:

- **Your Microsoft work account (recommended).** No token to create, store or renew: the agent uses the account the Azure CLI is signed in with.
- **A personal access token (PAT)**, as before.

## Sign in with your Microsoft account

1. Install the Azure CLI once. On Windows: `winget install -e --id Microsoft.AzureCLI`, then reopen the app.
2. In **Settings**, choose **Edit** on the environment card and expand **Azure DevOps**. Enter the organization URL and project. Leave **Personal access token** empty and choose **Sign in with Microsoft…** or run `d365fo-agent devops-login`. Finish the sign-in and any MFA prompts in your browser.
3. **Check setup** (or `d365fo-agent doctor`) then shows `Azure DevOps: OK - … signed in as you@company.com, project … found`.

The agent asks the Azure CLI for a short-lived token (`az account get-access-token`) when it needs one, so the sign-in lasts as long as the Azure CLI's (usually weeks). When it expires, the check says so and you press the button again. Your account needs access to the test plan in Azure DevOps; no Azure subscription is needed.

If your account belongs to several organizations' Microsoft tenants and the sign-in is refused, set **Microsoft tenant** (`AZDO_TENANT_ID`) to the tenant ID or domain of the Azure DevOps organization and sign in again.

## Sign in with a personal access token

Set `AZDO_PAT`. When a token is set it is used; to switch to your Microsoft account, clear it (or set `AZDO_AUTH=azure-cli`). `AZDO_AUTH=pat` makes a missing token an error instead of falling back to the Azure CLI.

Required scopes:

- **Work Items** — Read (to read the test case work items and their steps)
- **Test Management** — Read & Write (to list suite test cases, create test runs, publish results, upload attachments)

## Environment

```env
AZDO_ORG_URL=https://dev.azure.com/your-org
AZDO_PROJECT=YourProject
# AZDO_PAT=...             # optional: without it, the Azure CLI sign-in is used
# AZDO_AUTH=azure-cli      # optional: pat or azure-cli; default picks the PAT when set
# AZDO_TENANT_ID=contoso.onmicrosoft.com  # optional: only for accounts in several tenants
AZDO_TEST_PLAN_ID=1234
AZDO_TEST_SUITE_ID=5678
```

`--plan` and `--suite` on `discover` and `run` override the plan and suite ids; `--plan` on `upload` overrides the plan id. Requests time out after `AZDO_HTTP_TIMEOUT_MS` (default 60 s) and are retried up to `AZDO_HTTP_MAX_RETRIES` times (default 3) with a backoff starting at `AZDO_HTTP_RETRY_BASE_MS` (default 800 ms).

## Test cases

The agent lists the suite's test cases from `Plans/<planId>/Suites/<suiteId>/testcases`, then reads the work items' title, area path, tags (split on `;`), priority and `Microsoft.VSTS.TCM.Steps`. Each step's first parameterized string becomes the action and the second the expected result. Nested `compref` shared steps are expanded, retaining action paths and shared-step metadata, with bounded batched reads and caching. Unreadable or recursive shared steps become an explicit case problem and block the case before model/browser execution. If the field has no `<step>` elements (for example plain text), the parser falls back to one step per line, without expected results.

The case's **Parameter values** (`Microsoft.VSTS.TCM.Parameters` and `Microsoft.VSTS.TCM.LocalDataSource`) and any **shared parameter sets** linked to it are read as well. Every row is retained. By default each `@Name` is replaced with its value from the first data row (see "Parameter values from Azure DevOps" in `docs/d365fo.md`); `run --all-iterations` or the Tests page's **All data rows** runs each row independently. Newer JSON shared-parameter mappings are supported. Nothing else is read from the test case: attachments such as Task recorder recordings or RSAT Excel parameter files are ignored.

In app-owned Chat, `list_devops_plans` lists the project's test plans with their ids and root suites, and `list_devops_suites` the suites of one plan (read only). `d365fo-agent discover --plan <id> --suite <id>` lists what would run; `--output <file>` writes the parsed cases as JSON.

## Runs & results

**Results** compares outcomes by case ID and data row. Rerunning failures uses the original source and the currently active environment. Check the destination in the confirmation dialog. To retry an individual row from the CLI, use `d365fo-agent run --plan 1234 --suite 5678 --case 42 --case-row 42:2`. Rows start at 1.

Run history records the plan and suite used, including defaults from the profile. Changing those defaults later leaves the saved selection intact. Older CLI runs that omitted the IDs can still show parameter suggestions. To rerun one of those cases, select its plan and suite in **Tests**.

Uploads and parameter saves use the environment that owns the saved run. Renaming that environment preserves the link. Deleting it makes these actions unavailable for runs linked by profile ID, even if a new environment has the same name. For runs without an owner, **Results** asks you to confirm the current destination. If the active environment changes before submission, reopen the run and confirm again.

Both CLI commands read the owner from `meta.json` beside the `--input` file. An explicit `--profile` selects a different destination. Check the project before overriding the saved owner.

`d365fo-agent run --upload` (after the run) or `d365fo-agent upload --input results.json` will:

1. Create a new automated Test Run under the configured Test Plan, state InProgress.
2. Publish one Test Result per test case, mapped to Passed / Failed / Blocked / NotExecuted (skipped), with duration and error message. Multiple parameter rows become `iterationDetails` on that one result (with `actionResults` and a worst-outcome rollup), not duplicate independent case results. Servers that reject iteration details receive the case-level fallback. A result is linked to its test case when the case id is numeric (an Azure DevOps work item id); local cases with other ids are published by title only. The existing first-test-point/service mapping is retained; full multi-configuration coverage is not claimed.
3. Attach the artifacts the agent captured for each case (screenshots, Playwright traces).
4. Mark the Test Run as Completed.

Cases stopped by Ctrl+C are not published, and a run aborted by a model-provider outage is not uploaded. A failed attachment upload is logged and skipped; it does not fail the upload. AI-free replay uses the same explicit publisher and will not upload stale or interrupted results; see [recording and replay](replay.md).

## Troubleshooting

- **Refused sign-in (401 or 203)** — With a PAT, create a new one with the scopes above. With your Microsoft account, press **Sign in to Azure DevOps** again, and set `AZDO_TENANT_ID` if your account is in several tenants.
- **Azure CLI is not installed** — Install it (above), or use a PAT.
- **404 on `Plans/.../testcases`** — The signed-in account (or the PAT's user) must have access to the test plan.
- **`Microsoft.VSTS.TCM.Steps` missing** — Some legacy plans use unstructured text. Add steps in the DevOps Test Plans UI or provide a local test case JSON as a fallback (`--local <dir>`).
