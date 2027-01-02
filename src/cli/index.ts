#!/usr/bin/env node
import { Command, InvalidArgumentError } from 'commander';
import { writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { describeSuggestions, parameterSuggestions } from '../core/suggestions.js';
import { retirementDate, retirementWarning } from '../llm/models.js';
import { activeModel, loadConfig, parseConfig, validateForRun } from '../config/index.js';
import { dotenvFileProblems } from '../config/dotenv-check.js';
import { AzureDevOpsClient } from '../devops/client.js';
import { azdoAuthMode, azLogin, azTokenProblem } from '../devops/auth.js';
import { ODataClient } from '../d365fo/odata.js';
import { BrowserTokenSource, dataClientId, fnoOrigin, odataAuthMode, signInFile } from '../d365fo/odata-auth.js';
import { writeReports } from '../reporting/reporters.js';
import type { TestCase, TestResult } from '../testing/types.js';
import { discoverTestCases, executeTestRun } from '../core/runner.js';
import { CaseSelectionError } from '../core/iterations.js';
import { checkSession, probeBlocksRun, probeSession, DEFAULT_SESSION_FILE, interactiveSessionLogin } from '../d365fo/session.js';
import { checkPlaywrightBrowser } from '../mcp/playwright-browser.js';
import { ANTHROPIC_DEFAULT_BASE_URL, checkAnthropicEndpoint, normalizeAnthropicBaseUrl } from '../llm/endpoint.js';
import { normalizeOpenAiBaseUrl } from '../llm/openai.js';
import { allowedHosts, assertSafeEnvironment, describeEnvironment } from '../d365fo/environment.js';
import { pendingMigration, requireNetworkSettings, requireEvalDirectory, requireMigratedSettings, environmentForChild, lockedKeys, modelSelection, overriddenKeys, profileSelection } from '../config/load-env.js';
import { lockedMessage } from '../profiles/secrets.js';
import { checkResults } from '../reporting/results-file.js';
import { readSavedResults as loadSavedResults } from '../reporting/saved.js';
import { agentHome } from '../profiles/paths.js';
import { ProfileError } from '../profiles/store.js';
import { DEFAULT_PORT, findRunningUi, startUiServer } from '../ui/server.js';
import { openBrowser } from '../ui/open.js';
import { configureNetwork, redactProxy } from '../net/network.js';
import { addOpenedToSpecs, readReplayResults, replayTestResults, startReplay } from '../replay/replay.js';
import { unknownStatements } from '../replay/replay-first.js';
import { replayDir } from '../replay/spec.js';
import { createLlmProvider } from '../llm/index.js';
import { describeScrub, fixtureDir, modelSettings, scrubFile } from '../eval/commands.js';
import { evalFailed, formatEval, runEval } from '../eval/replay.js';

// Before any request: trust the OS certificate store and use HTTPS_PROXY on corporate networks.
const network = configureNetwork();

const program = new Command();
program
  .name('d365fo-agent')
  .description('Portable AI agent for D365 F&O regression and unit testing')
  .version('0.1.0')
  .option('--profile <name>', 'Use an environment profile (name or permanent id)');

program.hook('preAction', (_program, command) => {
  if (['run', 'replay', 'session-login', 'd365-data-login', 'devops-login', 'discover', 'upload', 'save-parameters'].includes(command.name())) {
    requireMigratedSettings();
  }
});

program
  .command('doctor')
  .description('Validate configuration and MCP server connectivity')
  .option('--probe', 'Also ask the F&O server whether the saved session is still accepted (one HTTP request, no browser)')
  .action(async (opts: { probe?: boolean }) => {
    const cfg = parseConfig(process.env);
    const issues = validateForRun(cfg);
    if (pendingMigration.length) issues.push('Move these .env settings to a saved profile or the process environment: ' + pendingMigration.join(', '));
    for (const p of dotenvFileProblems()) issues.push(p.message);
    for (const key of lockedKeys) issues.push(lockedMessage(key));
    console.log(profileSelection.name ? `Settings profile: ${profileSelection.name}` : 'Settings profile: none (using .env)');
    if (overriddenKeys.length) {
      console.log(`  WARNING: ${overriddenKeys.join(', ')} ${overriddenKeys.length === 1 ? 'is' : 'are'} also set in this computer's environment, and that value is used instead of the one in ${profileSelection.name ? 'the profile' : '.env'}.`);
    }
    console.log(`Network: ${network.proxy ? `proxy ${redactProxy(network.proxy)}` : 'direct (no HTTPS_PROXY)'}; ${network.systemCertificates} certificate(s) added from the system store`);
    // Even without --probe, doctor can contact the configured model endpoint.
    requireNetworkSettings();
    for (const note of network.notes) console.log(`  NOTE: ${note}`);
    console.log(`LLM provider: ${cfg.LLM_PROVIDER} (${activeModel(cfg)})`);
    const retiring = retirementWarning(activeModel(cfg));
    if (retiring) {
      console.log(`  WARNING: ${retiring}`);
      if (retirementDate(activeModel(cfg))! <= new Date().toISOString().slice(0, 10)) issues.push(retiring);
    }
    if (cfg.LLM_PROVIDER === 'anthropic') {
      const openai = cfg.LLM_API_FORMAT === 'openai';
      console.log(`API format: ${openai ? 'OpenAI-compatible chat completions' : 'Claude Messages API'}`);
      const custom = openai ? normalizeOpenAiBaseUrl(cfg.ANTHROPIC_BASE_URL) : normalizeAnthropicBaseUrl(cfg.ANTHROPIC_BASE_URL);
      if (!custom) {
        console.log(`Claude API URL: default (${ANTHROPIC_DEFAULT_BASE_URL})`);
      } else if (!/^https?:\/\//i.test(custom)) {
        console.log(`Claude API URL: INVALID (${custom})`);
      } else {
        const ep = await checkAnthropicEndpoint(custom, { apiKey: cfg.ANTHROPIC_API_KEY, authToken: cfg.ANTHROPIC_AUTH_TOKEN }, 6000, fetch, openai ? 'openai' : 'anthropic');
        if (!ep.reachable) {
          console.log(`Claude API URL: NOT REACHABLE at ${custom} (${ep.detail})`);
          issues.push(`Cannot reach the custom Claude API URL ${custom} (${ep.detail}). Check the address, VPN or proxy.`);
        } else if (!ep.authorized) {
          console.log(`Claude API URL: reachable at ${custom}, but ${ep.detail}`);
          issues.push(`The custom Claude API URL refused the credentials: check ANTHROPIC_API_KEY, or set ANTHROPIC_AUTH_TOKEN if the gateway expects a bearer token.`);
        } else {
          console.log(`Claude API URL: reachable at ${custom} (${ep.detail})`);
          if (ep.models.length && !ep.models.includes(cfg.LLM_MODEL)) console.log(`  WARNING: model '${cfg.LLM_MODEL}' is not in the server's list: ${ep.models.slice(0, 8).join(', ')}`);
        }
      }
    }
    console.log(`D365 base URL: ${cfg.D365_BASE_URL ?? '(missing)'} [${describeEnvironment(cfg)}${cfg.AGENT_ALLOW_PRODUCTION ? '; production runs allowed' : ''}]`);
    console.log(`Guardrails: navigation limited to ${allowedHosts(cfg).join(', ')}; ${cfg.AGENT_ALLOWED_TOOLS_EXTRA.length} extra tool grant(s)`);
    console.log(`D365 credentials: username ${cfg.D365_USERNAME ? 'set' : 'MISSING'}, password ${cfg.D365_PASSWORD ? 'set' : 'MISSING'}`);
    const session = await checkSession(cfg);
    console.log(`D365 saved session: ${session.state === 'off' ? session.detail : `${session.state.toUpperCase()} - ${session.detail}`}`);
    if (session.state === 'expired' || session.state === 'unreadable') {
      const fallback = cfg.D365_USERNAME && cfg.D365_PASSWORD;
      if (fallback) console.log('  (username and password are set, so runs will fall back to them.)');
      else issues.push(`Saved D365 session is ${session.state}: ${session.detail}`);
    }
    for (const w of session.warnings ?? []) console.log(`  WARNING: ${w}`);
    if (opts.probe && session.state !== 'off') {
      const probe = await probeSession(cfg);
      console.log(`D365 session probe: ${probe.state.toUpperCase()} - ${probe.detail}`);
      if (probe.state === 'expired' && !(cfg.D365_USERNAME && cfg.D365_PASSWORD)) issues.push(`Saved D365 session is no longer accepted: ${probe.detail}`);
    }
    if (cfg.AZDO_ORG_URL && cfg.AZDO_PROJECT) {
      const how = azdoAuthMode(cfg) === 'pat' ? 'personal access token' : 'Microsoft account (az login)';
      const ado = await new AzureDevOpsClient(cfg).check();
      console.log(`Azure DevOps: ${ado.ok ? 'OK' : 'FAILED'} - ${cfg.AZDO_ORG_URL} / ${cfg.AZDO_PROJECT}, ${how}: ${ado.detail}`);
      // Only a problem for a profile that reads a test plan; otherwise Azure DevOps is optional.
      if (!ado.ok && cfg.AZDO_TEST_PLAN_ID) issues.push(`Azure DevOps: ${ado.detail}`);
    } else {
      console.log('Azure DevOps: not configured (optional)');
    }
    // Optional: reading F&O data (OData) to check prerequisites. A problem here never stops a run.
    if (!cfg.AGENT_ODATA || !cfg.D365_BASE_URL) {
      console.log(`F&O data access (OData): ${cfg.AGENT_ODATA ? 'no F&O address' : 'off (AGENT_ODATA=false)'}`);
    } else {
      try {
        const data = await new ODataClient(cfg).check();
        console.log(`F&O data access (OData): ${data.ok ? 'OK' : 'NOT READY'} - ${data.detail}`);
      } catch (e) {
        console.log(`F&O data access (OData): NOT READY - ${(e as Error).message.split('\n')[0]}`);
      }
    }
    const browser = await checkPlaywrightBrowser(cfg);
    if (browser.installed === false) {
      console.log(`Playwright browser (${cfg.PW_BROWSER}): NOT INSTALLED (looked in ${browser.cacheDir})`);
      console.log(`  Install it with: ${browser.installCommand}`);
      if (cfg.PW_AUTO_INSTALL) console.log('  (PW_AUTO_INSTALL is on, so `run` will also install it automatically.)');
      else issues.push(`Playwright ${cfg.PW_BROWSER} browser is missing and PW_AUTO_INSTALL is off. Run: ${browser.installCommand}`);
    } else if (browser.installed) {
      console.log(`Playwright browser (${cfg.PW_BROWSER}): installed`);
    } else {
      console.log(`Playwright browser (${cfg.PW_BROWSER}): not checked (PLAYWRIGHT_BROWSERS_PATH=0)`);
    }
    if (issues.length) {
      console.log('\nIssues:');
      for (const i of issues) console.log(`  - ${i}`);
      process.exitCode = 1;
    } else {
      console.log('\nConfiguration looks good.');
    }
  });

program
  .command('devops-login')
  .description('Sign in to Azure DevOps with your Microsoft work account (through the Azure CLI) instead of a personal access token')
  .action(async () => {
    const cfg = loadConfig();
    console.log('Opening the Microsoft sign-in in your browser. Finish it there, then come back here.');
    const res = await azLogin(cfg.AZDO_TENANT_ID);
    // Plain messages, no stack trace: the settings app shows this output as it is.
    if (res.missing || res.code !== 0) {
      console.error(res.missing ? azTokenProblem(res) : 'The sign-in did not finish. Try again.');
      process.exitCode = 1;
      return;
    }
    console.log('Signed in.');
    if (cfg.AZDO_ORG_URL && cfg.AZDO_PROJECT) {
      const check = await new AzureDevOpsClient({ ...cfg, AZDO_AUTH: 'azure-cli' }).check();
      console.log(`Azure DevOps: ${check.ok ? 'OK' : 'FAILED'} - ${check.detail}`);
      if (!check.ok) process.exitCode = 1;
    }
    if (azdoAuthMode(cfg) === 'pat') console.log('Note: a personal access token is also set and is used instead. Clear it (AZDO_PAT) to use this sign-in.');
  });

program
  .command('d365-data-login')
  .description('Sign in once, in a browser, so the agent can read F&O data over OData (read only). MFA is fine; later runs reuse the sign-in')
  .option('--logout', 'Forget the saved data-access sign-in instead')
  .action(async (opts: { logout?: boolean }) => {
    const cfg = loadConfig();
    // Plain messages, no stack trace: the settings app shows this output as it is.
    try {
      const origin = fnoOrigin(cfg.D365_BASE_URL);
      const file = signInFile(cfg);
      if (opts.logout) {
        await new BrowserTokenSource(origin, file).logout();
        console.log('The data-access sign-in was removed.');
        return;
      }
      const source = new BrowserTokenSource(origin, file, undefined, undefined, dataClientId(cfg));
      console.log(`Opening the Microsoft sign-in for ${origin} in your browser. Finish it there, then come back here.`);
      const { account } = await source.login();
      console.log(`Signed in${account ? ` as ${account}` : ''}. The sign-in is kept for this profile.`);
      const mode = odataAuthMode(cfg);
      // The check has to be the sign-in a run will use. The browser sign-in just saved is that sign-in only in browser mode.
      const check = mode === 'browser' ? await new ODataClient(cfg, source).check() : await new ODataClient(cfg).check();
      if (mode !== 'browser') console.log(`Note: this profile reads data with the ${mode} sign-in. Set "Data access sign-in" to browser (D365_ODATA_AUTH=browser) to use the sign-in just saved.`);
      console.log(`F&O data access (OData): ${check.ok ? 'OK' : 'NOT READY'} - ${check.detail}`);
      if (!check.ok) process.exitCode = 1;
    } catch (e) {
      console.error((e as Error).message);
      process.exitCode = 1;
    }
  });

program
  .command('session-login')
  .description('Sign in to D365 F&O in a headed browser (MFA included) and save the session for D365_STORAGE_STATE')
  .option('--output <file>', 'Where to save the session', undefined)
  .action(async (opts: { output?: string }) => {
    const cfg = loadConfig();
    const out = opts.output ?? cfg.D365_STORAGE_STATE ?? DEFAULT_SESSION_FILE;
    console.log(`Opening ${cfg.D365_BASE_URL ?? '(D365_BASE_URL missing)'} in a browser.`);
    console.log('Sign in yourself (MFA included), wait for the F&O dashboard, then close the browser window to save.');
    const saved = await interactiveSessionLogin(cfg, out);
    console.log(`\nSession saved to ${saved} (owner-only, gitignored by default; it grants access to your account, so keep it private).`);
    console.log(`Set D365_STORAGE_STATE=${out} in your saved profile or process environment to use it. Run \`doctor\` to check it later.`);
  });

program
  .command('discover')
  .description('List test cases from Azure DevOps (or local dir)')
  .option('--plan <id>', 'Azure DevOps test plan id')
  .option('--suite <id>', 'Azure DevOps test suite id')
  .option('--local <dir>', 'Load local test cases from a directory instead')
  .option('--output <file>', 'Write discovered test cases as JSON to this file')
  .action(async (opts: { plan?: string; suite?: string; local?: string; output?: string }) => {
    const cfg = loadConfig();
    const cases = await discover(cfg, opts);
    console.log(`Discovered ${cases.length} test case(s):`);
    for (const c of cases) {
      console.log(`  [${c.id}] ${c.title}`);
      for (const point of c.points ?? []) console.log(`    --case-point ${c.id}:${point.id}  ${point.name ?? point.configurationId ?? ''}`);
    }
    if (opts.output) {
      await writeFile(resolve(opts.output), JSON.stringify(cases, null, 2));
      console.log(`Wrote ${opts.output}`);
    }
  });

program
  .command('run')
  .description('Execute test cases via the AI agent')
  .option('--plan <id>', 'Azure DevOps test plan id')
  .option('--suite <id>', 'Azure DevOps test suite id')
  .option('--local <dir>', 'Load local test cases from a directory instead')
  .option('--case <ids>', 'Only these test-case ids (comma-separated)')
  .option('--tag <tags>', 'Only cases with one of these tags (comma-separated, repeatable)', collect, [] as string[])
  .option('--module <names>', 'Only cases whose module or area contains one of these (comma-separated, repeatable)', collect, [] as string[])
  .option('--max-priority <n>', 'Only cases with this priority or more urgent (1 = highest)', intArg)
  .option('--sort-by-priority', 'Run the most urgent cases first instead of in suite or file order')
  .option('--all-iterations', 'Run every Azure DevOps parameter row (default: only the first row)')
  .option('--case-point <id:point>', 'Choose one Azure test point per case (repeatable)', collect, [] as string[])
  .option('--case-row <id:row>', 'Restrict a case selected by --case to a data row (1-based, repeatable)', collect, [] as string[])
  .option('--values-from <file>', 'Also give the cases the values that passed cases of an earlier run recorded: its results.json (repeatable)', collect, [] as string[])
  .option('--value <name=value>', 'Give the cases a value as if an earlier case had recorded it, such as the number of a document made by hand (repeatable; not for secrets)', collect, [] as string[])
  .option('--fail-on <outcomes>', 'Exit with code 2 when any case ends with one of these outcomes (comma-separated, e.g. failed,blocked)')
  .option('--dry-run', 'Skip state-changing browser actions (click/type/fill/...); navigation and snapshots still run')
  .option('--upload', 'Upload results to Azure DevOps after the run')
  .option('--probe-session', 'Before running tests, verify the saved D365 session with one HTTP probe and fail fast if it is expired')
  .option('--replay-first', 'Start each case from its passing recording with no model; the agent takes over only at the first step the recording cannot do or check')
  .option('--capture <dir>', 'Also save each case\'s recording to this folder for the offline verdict check (holds business data: scrub it with eval-scrub)')
  .option('--preflight <mode>', 'Unresolved placeholders (TBC) for existing data: block = end the case blocked before it runs (default), partial = run only the other steps, off = no check')
  .action(async (opts: {
    plan?: string;
    suite?: string;
    local?: string;
    case?: string;
    tag: string[];
    module: string[];
    maxPriority?: number;
    sortByPriority?: boolean;
    allIterations?: boolean;
    caseRow: string[];
    casePoint: string[];
    valuesFrom: string[];
    value: string[];
    failOn?: string;
    dryRun?: boolean;
    upload?: boolean;
    probeSession?: boolean;
    preflight?: string;
    replayFirst?: boolean;
    capture?: string;
  }) => {
    const cfg = loadConfig();
    const runStartedAt = new Date().toISOString();
    const warnings: string[] = [];
    if (opts.dryRun) cfg.AGENT_DRY_RUN = true;
    if (cfg.AGENT_DRY_RUN && opts.upload) throw new CaseSelectionError('Diagnostics stay local. Remove --upload.');
    if (opts.replayFirst) cfg.AGENT_REPLAY_FIRST = true;
    if (opts.preflight !== undefined) {
      const mode = opts.preflight.trim().toLowerCase();
      if (mode !== 'block' && mode !== 'partial' && mode !== 'off') {
        console.error('config: --preflight takes block, partial or off');
        process.exit(1);
      }
      cfg.AGENT_PREFLIGHT = mode;
    }
    const failOn = parseOutcomes(opts.failOn);
    if (failOn === null) {
      console.error('config: --fail-on takes a comma-separated list of passed, failed, skipped, blocked');
      process.exit(1);
    }
    const issues = validateForRun(cfg);
    // A credential cut off at a "#" would be typed into the sign-in page and can lock the account after a few tries.
    for (const p of dotenvFileProblems()) (p.secret ? issues : warnings).push(p.message);
    for (const w of warnings) console.warn(`warning: ${w}`);
    if (issues.length) {
      for (const i of issues) console.error(`config: ${i}`);
      process.exit(1);
    }
    console.log(`LLM: ${cfg.LLM_PROVIDER} (${activeModel(cfg)})${modelSelection.name ? ` from AI model "${modelSelection.name}"` : ''}`);

    if (opts.probeSession) {
      const probe = await probeSession(cfg);
      console.log(`D365 session probe: ${probe.state.toUpperCase()} - ${probe.detail}`);
      const stop = probeBlocksRun(probe);
      if (stop) {
        console.error(stop);
        process.exit(1);
      }
    }

    // First Ctrl+C stops the current case (marked interrupted) and writes reports; a second one exits at once.
    const interrupt = new AbortController();
    // SIGTERM (a cancelled CI job, `kill`) is handled the same way, with exit code 143.
    let stopCode = 130;
    const onStop = (sig: NodeJS.Signals): void => {
      const code = sig === 'SIGTERM' ? 143 : 130;
      if (interrupt.signal.aborted) process.exit(code);
      stopCode = code;
      interrupt.abort();
      console.error(`\nInterrupted (${sig}): stopping the current case, then writing reports. ${sig === 'SIGTERM' ? 'Send it again' : 'Press Ctrl+C again'} to quit now.`);
    };
    process.on('SIGINT', onStop);
    process.on('SIGTERM', onStop);
    let execution: Awaited<ReturnType<typeof executeTestRun>>;
    try {
      execution = await executeTestRun(cfg, {
        plan: opts.plan,
        suite: opts.suite,
        local: opts.local,
        caseId: opts.case,
        tags: opts.tag,
        modules: opts.module,
        maxPriority: opts.maxPriority,
        sortByPriority: opts.sortByPriority,
        allIterations: opts.allIterations,
        caseRows: opts.caseRow, casePoints: opts.casePoint,
        valuesFrom: opts.valuesFrom,
        values: opts.value,
        history: {
          args: process.argv.slice(2), profile: profileSelection.name ?? null, model: modelSelection.name ?? null,
          modelId: modelSelection.id ?? null, origin: process.env.D365FO_ORIGIN === 'app' ? 'app' : 'cli', startedAt: runStartedAt,
        },
        onSaved: id => console.log(`Saved to run history as ${id}.`),
        signal: interrupt.signal,
        dryRun: cfg.AGENT_DRY_RUN,
        upload: opts.upload,
        ...(opts.capture ? { capture: opts.capture } : {}),
      });
    } finally {
      process.off('SIGINT', onStop);
      process.off('SIGTERM', onStop);
    }
    if (execution.cases.length === 0) {
      // An empty selection is almost always a typo in a filter; exiting 0 would show green in CI with nothing tested.
      console.error('No test cases matched the source and filters; nothing was run.');
      process.exitCode = 1;
      return;
    }
    console.log(`\nReports:\n  ${execution.reportPaths.html}\n  ${execution.reportPaths.json}\n  ${execution.reportPaths.junit}`);
    const suggested = parameterSuggestions(execution.results);
    if (suggested.length && cfg.AZDO_ORG_URL && cfg.AZDO_PROJECT) {
      console.log('\nThe agent chose these values for parameters the test case leaves unset (the cases passed with them):');
      for (const line of describeSuggestions(suggested)) console.log(line);
      console.log(`Save them to the test case parameters (only parameters without a value are filled; you are asked first):\n  d365fo-agent ${profileSelection.name ? `--profile "${profileSelection.name}" ` : ''}save-parameters`);
    }
    if (execution.interrupted) {
      console.error('\nThe run was interrupted; the case in flight is marked interrupted and the remaining cases were not run.');
      if (opts.upload) console.error('Results were not uploaded to Azure DevOps.');
      process.exitCode = stopCode;
    } else if (execution.aborted) {
      console.error(`\nThe run was aborted by an LLM provider problem, not by the tests: ${execution.aborted}`);
      if (opts.upload) console.error('Results were not uploaded to Azure DevOps. Fix the cause and run again.');
      process.exitCode = 1;
    } else if (failOn?.length) {
      const hits = execution.results.filter((r) => failOn.includes(r.outcome));
      if (hits.length) {
        console.error(`\n${hits.length} case(s) ended ${[...new Set(hits.map((r) => r.outcome))].join('/')} (--fail-on ${failOn.join(',')}).`);
        process.exitCode = 2;
      }
    }
    for (const warning of execution.upload?.warnings ?? []) console.warn(warning);
    if (execution.upload) console.log(`Uploaded to Azure DevOps run #${execution.upload.runId}: ${execution.upload.url}`);
  });

program
  .command('replay [filters...]')
  .description('Replay generated standalone Playwright tests without a model or MCP')
  .option('--grep <pattern>', 'Only run tests whose titles match this Playwright grep pattern')
  .option('--headed', 'Run the browser headed')
  .option('--upload', 'Explicitly upload the fresh replay results to Azure DevOps')
  .option('--plan <id>', 'Azure DevOps test plan id for --upload')
  .action(async (filters: string[], opts: { grep?: string; headed?: boolean; upload?: boolean; plan?: string }) => {
    const cfg = loadConfig();
    if (!cfg.D365_BASE_URL) throw new Error('D365_BASE_URL is required to replay tests against the active profile');
    assertSafeEnvironment(cfg);
    const interrupt = new AbortController();
    let stopCode = 130;
    const onStop = (sig: NodeJS.Signals): void => {
      stopCode = sig === 'SIGTERM' ? 143 : 130;
      if (interrupt.signal.aborted) process.exit(stopCode);
      interrupt.abort();
      console.error(`\nInterrupted (${sig}): stopping Playwright. Results from an incomplete replay are not uploaded.`);
    };
    process.on('SIGINT', onStop);
    process.on('SIGTERM', onStop);
    console.log('Replaying standalone Playwright tests (no model or MCP).');
    const unknown = unknownStatements(replayDir(cfg));
    if (unknown.length) console.warn(`Check before you rely on them: ${unknown.length} test file(s) hold statements the recorder does not write, added by hand or by an older version: ${unknown.join(', ')}`);
    const replay = startReplay(cfg, { files: filters, grep: opts.grep, headed: opts.headed, signal: interrupt.signal }, (text) => process.stdout.write(text));
    const code = await replay.done;
    process.off('SIGINT', onStop);
    process.off('SIGTERM', onStop);
    const rows = readReplayResults(cfg, replay.startedAt);
    for (const r of rows) {
      const row = r.count > 1 ? ` row ${r.row}/${r.count}` : '';
      if (r.menuItems?.length) console.log(`  ${r.caseId}${row} opened menu items: ${r.menuItems.join(', ')}`);
      if (r.forms?.length) console.log(`  ${r.caseId}${row} opened forms and dialogs: ${r.forms.join(', ')}`);
    }
    if (!interrupt.signal.aborted) addOpenedToSpecs(cfg, rows);
    if (opts.upload) {
      if (interrupt.signal.aborted) throw new Error('Not uploaded: the replay was interrupted.');
      const mappable = rows.filter((r) => /^\d+$/.test(r.caseId));
      if (!mappable.length) throw new Error('Not uploaded: this replay wrote no fresh results with Azure DevOps test case ids.');
      const planId = opts.plan ?? cfg.AZDO_TEST_PLAN_ID;
      if (!planId) throw new Error('--plan or AZDO_TEST_PLAN_ID is required to upload replay results');
      const uploaded = await new AzureDevOpsClient(cfg).publishResults(planId, replayTestResults(mappable));
      console.log(`Uploaded replay results to Azure DevOps run #${uploaded.runId}: ${uploaded.url}`);
    }
    if (interrupt.signal.aborted) process.exitCode = stopCode;
    else if (code !== 0 || !rows.length) process.exitCode = code === 0 && !rows.length ? 1 : (code ?? 1);
  });

program
  .command('eval-scrub <capture>')
  .description('Turn a recording from `run --capture` into a shareable verdict-check fixture: replaces environment, account, company and test data names, drops screenshots')
  .requiredOption('--expect <outcome>', 'The verdict you know is right for this run: passed, failed, skipped or blocked')
  .option('--out <dir>', 'Folder for the fixture (default AGENT_EVAL_DIR or evals/fixtures)')
  .option('--terms <file>', 'More words to replace, one per line (`word => replacement` to choose the replacement)')
  .option('--keep <words>', 'Words that look like test data but must stay (comma-separated, repeatable)', collect, [] as string[])
  .option('--id <id>', 'Fixture id (default: the case id, data row and capture time)')
  .option('--note <text>', 'Why the expected verdict is right, for whoever reads the fixture later')
  .option('--force', 'Replace a fixture of the same name')
  .action(async (input: string, opts: { expect: string; out?: string; terms?: string; keep: string[]; id?: string; note?: string; force?: boolean }) => {
    requireEvalDirectory(opts.out);
    let cfg: Partial<ReturnType<typeof loadConfig>> = {};
    try {
      cfg = parseConfig(process.env);
    } catch {
      // Settings are only used to look for secret values; scrubbing works without them.
    }
    const { file, report } = await scrubFile(input, {
      expect: opts.expect, out: opts.out, termsFile: opts.terms, id: opts.id, note: opts.note, force: opts.force, cfg,
      keep: opts.keep.flatMap((k) => k.split(',')).map((k) => k.trim()).filter(Boolean),
    });
    console.log(`Wrote ${file}\nReplaced:`);
    for (const line of describeScrub(report)) console.log(line);
    console.log('Read the fixture before sharing it: names the scrubber does not know (customers, vendors, items) need --terms.');
  });

program
  .command('eval')
  .description('Check recorded runs reach the verdict a person confirmed. Without --with-model it replays the recorded answers: no model, browser or network')
  .option('--fixtures <dir>', 'Folder of fixtures (default AGENT_EVAL_DIR or evals/fixtures)')
  .option('--with-model', 'Let the configured model drive each case again against the recorded pages (uses model calls) and report its accuracy')
  .option('--json <file>', 'Also write the report as JSON')
  .action(async (opts: { fixtures?: string; withModel?: boolean; json?: string }) => {
    requireEvalDirectory(opts.fixtures);
    const dir = resolve(opts.fixtures ?? fixtureDir());
    let llmOpts = {};
    if (opts.withModel) {
      const cfg = loadConfig();
      console.log(`LLM: ${cfg.LLM_PROVIDER} (${activeModel(cfg)})`);
      llmOpts = { llm: createLlmProvider(cfg), llmConfig: modelSettings(cfg) };
    }
    const report = await runEval(dir, llmOpts);
    console.log(formatEval(report));
    if (opts.json) {
      await writeFile(opts.json, JSON.stringify(report, null, 2) + '\n', 'utf8');
      console.log(`Report: ${resolve(opts.json)}`);
    }
    if (!report.total && !report.unusable.length) console.error(`No fixtures in ${dir}.`);
    if (evalFailed(report) || (!report.total && !report.unusable.length)) process.exitCode = 1;
  });

program
  .command('report')
  .description('Re-render reports from a saved results.json')
  .requiredOption('--input <file>', 'Path to results.json produced by `run`')
  .option('--output <dir>', 'Output directory', './reports')
  .action(async (opts: { input: string; output: string }) => {
    const raw = await import('node:fs').then((m) => m.promises.readFile(resolve(opts.input), 'utf8'));
    const results = checkResults(JSON.parse(raw));
    const paths = await writeReports(resolve(opts.output), results);
    console.log(`Reports:\n  ${paths.html}\n  ${paths.json}\n  ${paths.junit}`);
  });

async function readSavedResults(input: string, legacyLive = false) {
  const saved = await loadSavedResults(input, legacyLive);
  const expected = process.env.D365FO_WRITE_PROFILE_ID;
  if (expected) {
    const { meta } = saved;
    const destination = process.env.D365FO_WRITE_DESTINATION;
    if (!profileSelection.name || expected !== loadConfig().PROFILE_ID ||
        (meta?.profileId ? meta.profileId !== expected : meta?.profile && meta.profile.toLowerCase() !== profileSelection.name.toLowerCase())) {
      throw new ProfileError('The saved run or selected environment changed. Review the destination again.');
    }
    if (destination !== undefined && (!destination || destination !== new AzureDevOpsClient(loadConfig()).destination)) {
      throw new ProfileError('The approved Azure project changed. Review the destination again.');
    }
  }
  return saved;
}

/** A missing owner is never permission to write to the active project or a fallback .env. */
function savedResultConfig() {
  if (profileSelection.error) throw new ProfileError(profileSelection.error);
  if (profileSelection.missing !== undefined) {
    throw new ProfileError(`The environment for this run (${profileSelection.missing}) is unavailable. Check the saved run or select a destination with --profile.`);
  }
  if (!profileSelection.name) throw new ProfileError('Select the destination in Settings or with --profile before writing saved results.');
  return loadConfig();
}

program
  .command('upload')
  .description('Upload a saved results.json to Azure DevOps as a test run')
  .requiredOption('--input <file>', 'Path to results.json')
  .option('--plan <id>', 'Azure DevOps test plan id')
  .option('--legacy-live', 'Confirm a legacy report without mode metadata came from a live run')
  .action(async (opts: { input: string; plan?: string; legacyLive?: boolean }) => {
    const cfg = savedResultConfig();
    const client = new AzureDevOpsClient(cfg);
    const { results, meta, dir } = await readSavedResults(opts.input, opts.legacyLive);
    if (!meta?.destination || meta.destination !== client.destination) throw new Error('Restore the original Azure project before uploading.');
    if (meta?.source?.source === 'devops' && results.some(row => !row.testPointId)) throw new Error('A planned result is missing its Azure test point.');
    const planId = opts.plan ?? (meta?.source?.source === 'devops' ? meta.source.plan : cfg.AZDO_TEST_PLAN_ID);
    if (!planId) throw new Error('--plan or AZDO_TEST_PLAN_ID is required');
    if (meta?.source?.source === 'devops' && planId !== meta.source.plan) throw new Error('Use the original plan for these planned results.');
    const { runId, url, warnings } = await client.publishResults(planId, results, dir);
    for (const warning of warnings) console.warn(warning);
    console.log(`Uploaded run #${runId}: ${url}`);
  });

/** Whole-number option. Commander passes the previous value as a second argument, so `Number.parseInt` cannot be used directly. */
function intArg(value: string): number {
  if (!/^-?\d+$/.test(value.trim())) throw new InvalidArgumentError('Expected a whole number.');
  return Number.parseInt(value, 10);
}

function collect(value: string, previous: string[]): string[] {
  return [...previous, value];
}

/** undefined when not given, null when it names an unknown outcome. */
function parseOutcomes(csv: string | undefined): TestResult['outcome'][] | undefined | null {
  if (csv === undefined) return undefined;
  const all: TestResult['outcome'][] = ['passed', 'failed', 'skipped', 'blocked'];
  const list = csv.split(',').map((x) => x.trim().toLowerCase()).filter(Boolean);
  if (!list.length || list.some((x) => !all.includes(x as TestResult['outcome']))) return null;
  return list as TestResult['outcome'][];
}

async function discover(cfg: ReturnType<typeof loadConfig>, opts: { plan?: string; suite?: string; local?: string }): Promise<TestCase[]> {
  return discoverTestCases(cfg, opts);
}

program
  .command('save-parameters')
  .description('Save the parameter values the agent chose from F&O to the Azure DevOps test cases (only parameters that have no value yet)')
  .option('--input <file>', 'results.json of a run (default: the latest run of this profile)')
  .option('--case <ids>', 'Only these test-case ids (comma-separated)')
  .option('--legacy-live', 'Confirm a legacy report came from a live run')
  .option('--yes', 'Save without asking')
  .action(async (opts: { input?: string; case?: string; yes?: boolean; legacyLive?: boolean }) => {
    const cfg = savedResultConfig();
    const file = opts.input ?? join(resolve(cfg.REPORT_DIR), 'results.json');
    const { results, meta } = await readSavedResults(file, opts.legacyLive);
    if (!meta?.destination || meta.destination !== new AzureDevOpsClient(cfg).destination) throw new Error('Restore the original Azure project before saving parameters.');
    const only = (opts.case ?? '').split(',').map((s) => s.trim()).filter(Boolean);
    const list = parameterSuggestions(results, only);
    if (!list.length) {
      console.log('No parameter values to save: the agent chose none for a passed Azure DevOps test case in these results.');
      return;
    }
    if (!cfg.AZDO_ORG_URL || !cfg.AZDO_PROJECT) {
      console.error('Azure DevOps is not set up for this profile (organization URL and project).');
      process.exitCode = 1;
      return;
    }
    console.log(`These values will be saved to the test case parameters in ${cfg.AZDO_ORG_URL} / ${cfg.AZDO_PROJECT}:`);
    for (const line of describeSuggestions(list)) console.log(line);
    console.log('Only parameters without a value are filled; values already in the table are never changed.');
    if (!opts.yes) {
      if (!process.stdin.isTTY) {
        console.error('Not saved: this is not an interactive terminal. Run it again with --yes to save without asking.');
        process.exitCode = 1;
        return;
      }
      const rl = createInterface({ input: process.stdin, output: process.stdout });
      const answer = (await rl.question('Save them? [y/N] ')).trim().toLowerCase();
      rl.close();
      if (answer !== 'y' && answer !== 'yes') {
        console.log('Not saved.');
        return;
      }
    }
    const client = new AzureDevOpsClient(cfg);
    for (const s of list) {
      try {
        const { saved, skipped } = await client.saveParameterValues(s.caseId, Object.fromEntries(s.values.map((v) => [v.name, v.value])));
        console.log(`Case ${s.caseId}: saved ${saved.length ? saved.map((n) => `@${n}`).join(', ') : 'nothing'}${skipped.length ? `; left ${skipped.map((n) => `@${n}`).join(', ')} as it already had a value` : ''}.`);
      } catch (e) {
        console.error(`Case ${s.caseId}: ${(e as Error).message.split('\n')[0].slice(0, 400)}`);
        process.exitCode = 1;
      }
    }
  });

program
  .command('ui')
  .description('Start the local settings web app and open it in your browser')
  .option('--port <n>', `Port to listen on (default ${DEFAULT_PORT})`, intArg)
  .option('--no-open', 'Show the private sign-in link in the terminal without opening a browser')
  .action(async (opts: { port?: number; open: boolean;  }) => {
    const home = agentHome();
    const signIn = async (link: string) => {
      if (opts.open && await openBrowser(link)) return;
      // Keep live credentials out of redirected logs and the ordinary status message.
      const terminal = process.stderr.isTTY ? process.stderr : process.stdout.isTTY ? process.stdout : undefined;
      if (terminal) terminal.write('Private sign-in link (do not share): ' + link + '\n');
      else console.warn('Run ui --no-open in an interactive terminal to display the private sign-in link.');
    };
    const existing = await findRunningUi(home);
    if (existing) {
      console.log(`The settings app is already running: ${existing.split(/[?#]/)[0]}`);
      await signIn(existing);
      return;
    }
    const ui = await startUiServer({ home, port: opts.port, childEnv: environmentForChild, removeOldTraces: true });
    console.log(`Settings app running at ${ui.url} (this computer only). Press Ctrl+C to stop.`);
    console.log(`Profiles are stored in ${home}`);
    await signIn(ui.openUrl);
    const stop = (): void => void ui.close().then(() => process.exit(0));
    process.on('SIGINT', stop);
    process.on('SIGTERM', stop);
  });

program.parseAsync(process.argv).catch((e) => {
  console.error(e instanceof CaseSelectionError || e instanceof ProfileError ? e.message : e);
  process.exit(1);
});
