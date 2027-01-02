import { spawn, type ChildProcess } from 'node:child_process';
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defaultRepoRoot } from '../runtime/paths.js';
import { FIELD_CATALOG, GROUP_INFO, PROVIDER_LABELS } from '../profiles/catalog.js';
import { FAILURE_CATEGORY_HINTS } from '../testing/triage.js';
import { serverFile, tokenFile, legacyToolTokenFile, toolTokenFile } from '../profiles/paths.js';
import { ID as PROFILE_ID, ID_KEY, isSecretKey, keepSaved, MASK, ProfileError, ProfileStore, type ProfileEntry } from '../profiles/store.js';
import { AiSettings, aiFile } from '../profiles/ai.js';
import { publicationBlock } from '../core/verdict.js';
import { CaseSelectionError, iterationCount, iterationPlan, testCaseForIteration } from '../core/iterations.js';
import { approvalDigest, discoverTestCases, selectCases } from '../core/runner.js';
import { parameterSuggestions } from '../core/suggestions.js';
import { CaseSync } from './case-sync.js';
import { resolveCaseDir, TestCaseFileError, TestCaseFiles } from '../testing/store.js';
import { HistoryIndex, isRunId, REPORT_FILES, RunHistory, type ReportFile } from './history.js';
import { openRunIndexStore } from './run-index.js';
import { compareResults, MAX_WAIT_SECONDS, nextStep, openApiSpec, rerunSelection, RunProgressTracker, savedRunSource, summarizeResults, TOOLS_PREFIX } from './tools.js';
import { AzureDevOpsClient } from '../devops/client.js';
import { environmentForChild, requireNetworkSettings } from '../config/load-env.js';
import { SecretBox, UNLOCKED_ENV, type SecretCipher } from '../profiles/secrets.js';
import { protectStoredSecrets, sealedSignIn } from '../profiles/protect-files.js';
import { parseConfig, type AppConfig } from '../config/index.js';
import { createLlmProvider } from '../llm/index.js';
import { checkModel as checkModelEndpoint } from '../llm/check.js';
import { ANTHROPIC_DEFAULT_BASE_URL, checkAnthropicEndpoint, isAllowedApiUrl, normalizeAnthropicBaseUrl } from '../llm/endpoint.js';
import { normalizeOpenAiBaseUrl } from '../llm/openai.js';
import { redactSecrets } from '../d365fo/login.js';
import { removeOldTraces } from '../reporting/old-traces.js';
import type { LlmProvider } from '../llm/types.js';
import type { TestResult } from '../testing/types.js';
import { chatToolCatalog } from './chat/catalog.js';
import { ChatService } from './chat/service.js';
import { createChatController } from './chat/controller.js';
import { JsonChatRepository } from './chat/store.js';
import type { ChatRepository } from './chat/types.js';

/**
 * The UI binds to loopback and checks the Host header. The app shell, report placeholder,
 * static assets and health check are public. Protected UI requests use a fresh bearer token
 * for each server start. Reports, downloads and the event stream also accept a single-use
 * ticket for one exact GET. Writes require the UI header and reject foreign origins.
 * The optional tool API uses a separate credential and rejects requests with an Origin.
 */
export const DEFAULT_PORT = 4365;
const MAX_BODY = 256 * 1024;
const WEB_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'web');
const MAX_LINES = 5000;
/** Files of the app page besides index.html, with their content types. */
const STATIC_ASSETS: Record<string, string> = {
  'icon.svg': 'image/svg+xml',
  'app.css': 'text/css; charset=utf-8',
  'app.js': 'text/javascript; charset=utf-8',
  'ui.js': 'text/javascript; charset=utf-8',
  'settings.js': 'text/javascript; charset=utf-8',
  'sync.js': 'text/javascript; charset=utf-8',
  'tests.js': 'text/javascript; charset=utf-8',
  'opening-report.js': 'text/javascript; charset=utf-8',
  'results.js': 'text/javascript; charset=utf-8',
  'chat.css': 'text/css; charset=utf-8',
  'chat.js': 'text/javascript; charset=utf-8',
  'markdown.js': 'text/javascript; charset=utf-8',
};
const assetCache = new Map<string, Buffer>();
/** The page's files are read once; set D365FO_UI_DEV=1 to re-read them on every request while editing. */
async function asset(name: string): Promise<Buffer> {
  const hit = process.env.D365FO_UI_DEV ? undefined : assetCache.get(name);
  if (hit) return hit;
  const body = await readFile(join(WEB_DIR, name));
  assetCache.set(name, body);
  return body;
}
const ID = /^[\w.-]{1,64}$/;

interface RunState {
  id: number;
  kind: 'run' | 'upload';
  status: 'running' | 'passed' | 'failed' | 'stopped';
  args: string[];
  /** The profile the run belongs to. */
  profile?: string;
  destinationId?: string;
  approvedDestination?: string;
  startedAt: string;
  finishedAt?: string;
  exitCode?: number | null;
  lines: string[];
  progress?: RunProgressTracker;
  savedAs?: string;
  /** Absolute number of the first line kept in `lines` (older lines are dropped past MAX_LINES). */
  base: number;
  child?: ChildProcess;
  stopRequested?: boolean;
  /** Set once the job has ended and its history entry is written, so its results can be read. */
  settled?: boolean;
  phase: 'starting' | 'running' | 'finalizing' | 'finished';
}

export interface ToolActionApproval {
  /** `switch` changes the environment in use, `stop` ends the job in progress; the others start one. */
  kind: 'run' | 'rerun' | 'upload' | 'switch' | 'stop';
  profile: string | null;
  /** For `switch`: the environment in use until now. */
  from?: string | null;
  review?: { digest: string; diagnostic: boolean; actions: string[]; provider: string };
  environment?: { url: string; company: string };
  /** The company each case runs in, when it is known: its own, else the environment's. */
  legalEntities?: Array<{ company: string; cases: string[] }>;
  source?: { type: 'local'; folder: string } | { type: 'devops'; plan?: string; suite?: string };
  cases: string[];
  caseRows?: string[];
  casePoints?: string[];
  runId?: string;
  plan?: string;
  devops?: { organization: string; project: string };
}

/** Build the complete, sanitized native prompt before requesting user approval. */
export function toolActionDetail(action: ToolActionApproval): string | undefined {
  const companies = action.legalEntities?.length ? action.legalEntities : undefined;
  const details = [
    ...(action.review ? [
      action.review.diagnostic ? 'Diagnostic run with authenticated reads' : 'Live run with authenticated access',
      'Business data may be sent to ' + action.review.provider,
      'Case digest ' + action.review.digest,
    ] : []),
    ...(action.devops ? [action.devops.organization + ' / ' + action.devops.project] : []),
    ...(action.kind === 'switch' ? [`In use now: ${action.from || 'None selected'}`] : []),
    `${action.kind === 'switch' ? 'New environment' : 'Environment'}: ${action.profile || 'None selected'}`,
    ...(action.environment ? [`F&O address: ${action.environment.url}`] : []),
    ...(companies?.length === 1 ? [`Legal entity: ${companies[0].company}`] : []),
    ...(companies && companies.length > 1 ? companies.map((c) => `Legal entity ${c.company}: ${c.cases.join(', ')}`) : []),
    ...(action.environment && !companies ? [`Legal entity: ${action.environment.company}`] : []),
    ...(action.source?.type === 'local' ? [`Cases folder: ${action.source.folder}`] : []),
    ...(action.source?.type === 'devops' ? [`DevOps plan/suite: ${action.source.plan || 'default'} / ${action.source.suite || 'default'}`] : []),
    ...(action.cases?.length ? [`Cases: ${action.cases.join(', ')}`] : []),
    ...(action.casePoints?.length ? [`Selected test points (case:point): ${action.casePoints.join(', ')}`] : []),
    ...(action.caseRows?.length ? [`Selected data rows (case:row): ${action.caseRows.join(', ')}`] : []),
    ...(action.runId ? [`Saved run: ${action.runId}`] : []),
    ...(action.review?.actions ?? []),
    ...(action.plan ? [`Upload plan: ${action.plan}`] : []),
  ];
  const lines = details.map(line => line.replace(/[\p{Cc}\p{Bidi_Control}\p{Zl}\p{Zp}]+/gu, ' '));
  const detail = lines.join('\n');
  return action.review && (detail.length > 1800 || lines.length > 28) ? undefined : detail;
}

export interface UiServerOptions {
  home: string;
  /** Path of the CLI entry point, run for the "check setup" button. */
  cliPath?: string;
  port?: number;
  host?: string;
  /** Project folder: test-case folders and the report folder are resolved inside it. Defaults to the repo root. */
  root?: string;
  /**
   * Environment for the commands the app starts (checks, runs, uploads). It must not contain what this process
   * read from its own settings file, or those values would override the profile the command is told to use.
   * Defaults to this process's environment.
   */
  childEnv?: () => NodeJS.ProcessEnv;
  /** Delete, once, the browser recordings earlier versions saved: they can hold the sign-in. Set by the app and `ui`. */
  removeOldTraces?: boolean;
  /** Builds the chat model from the profile in use. Defaults to the provider the profile selects; tests pass a fake. */
  modelProvider?: (cfg: AppConfig) => LlmProvider;
  /** Lists the models an OpenAI-compatible or Claude endpoint offers, for the model picker. Tests pass a fake. */
  modelLister?: (cfg: AppConfig) => Promise<ModelListing>;
  /** Builds the Azure DevOps client for the profile in use (test plans and suites). Tests pass a fake. */
  devopsClient?: (cfg: AppConfig) => Pick<AzureDevOpsClient, 'listPlans' | 'listSuites'>;
  /** Native, non-model approval for chat runs/reruns and uploads. Without it those tool actions are denied. */
  approveToolAction?: (action: ToolActionApproval) => Promise<boolean>;
  /** Conversation persistence. Defaults to private per-user JSON storage in the agent home. */
  chatRepository?: ChatRepository;
  /**
   * The operating system's protection for saved secrets (the desktop app's safeStorage). With it, keys, tokens and
   * passwords are saved encrypted, and the commands the app starts are handed the ones they need. Without it they
   * are saved as before.
   */
  secretCipher?: SecretCipher;
}

export interface ModelListing {
  reachable: boolean;
  /** False when the server answered 401/403: the key or token was refused. */
  authorized: boolean;
  models: string[];
  detail: string;
}

export interface RunningUi {
  server: Server;
  port: number;
  token: string;
  url: string;
  /** The URL that signs the browser in (fragment bootstrap) and then lands on the app. */
  openUrl: string;
  /** Bearer token for the optional OpenAPI integration endpoint at `<url>tools`. */
  toolToken: string;
  close: () => Promise<void>;
}

/** What the running app answers a challenge with. It proves the app knows the token, on this port, without showing it. */
function healthProof(token: string, challenge: string, port: number): string {
  return createHmac('sha256', token).update(`${challenge}:${port}`).digest('hex');
}

/** The key external integration clients send to the tool routes. Delete the file and restart to rotate it. */
export const loadOrCreateToolToken = async (home: string): Promise<string> => {
  const file = toolTokenFile(home);
  const previous = legacyToolTokenFile(home);
  const read = async (path: string): Promise<string | undefined> => {
    const t = await readFile(path, 'utf8').then((text) => text.trim(), () => '');
    return t.length >= 32 ? t : undefined;
  };
  let token = await read(file);
  if (!token) {
    // An install from before the Open WebUI runtime was removed keeps its token, so external
    // integrations stay connected across the upgrade.
    token = (await read(previous)) ?? randomBytes(24).toString('hex');
    await mkdir(home, { recursive: true, mode: 0o700 });
    await writeFile(file, token, { mode: 0o600 });
  }
  // Moved once: left there, it would bring a token back that the person has deleted.
  await rm(previous, { force: true }).catch((e: Error) => console.warn(`[ui] the old token file could not be deleted: ${e.message}`));
  return token;
};

const same = (a: string, b: string): boolean => {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
};

/** The app page loads its scripts from files, so no inline script may run there. Inline styles stay: the page uses style attributes. */
const APP_POLICY = "default-src 'self'; style-src 'self' 'unsafe-inline'; script-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'";
/**
 * A saved report holds text from the system under test and from the model. It is escaped when written, but the file
 * can also be edited or replaced on disk, so it is shown as a document with no origin: no scripts, no requests, no
 * access to the app's token-protected API.
 */
const REPORT_POLICY = "sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

function send(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  const isText = typeof body === 'string';
  res.writeHead(status, {
    'Content-Type': isText ? 'text/html; charset=utf-8' : 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'Content-Security-Policy': APP_POLICY,
    ...headers,
  });
  res.end(isText ? body : JSON.stringify(body));
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY) throw new ProfileError('Request is too large.', 413);
    chunks.push(chunk as Buffer);
  }
  if (!size) return {};
  try {
    const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
  } catch {
    throw new ProfileError('Request body is not valid JSON.');
  }
}

/** Secret values of a profile, used to scrub child-process output before it reaches the browser. */
async function profileSecrets(store: ProfileStore, name: string, env: NodeJS.ProcessEnv = {}): Promise<string[]> {
  return [...await store.read(name, true), ...await new AiSettings(store.home, store.secrets).read(true), ...Object.entries(env).map(([key, value]) => ({ key, value: value ?? '' }))].filter((e) => isSecretKey(e.key) && e.value.length >= 4).map((e) => e.value);
}

/** Runs `doctor` against a profile and returns its output with that profile's secrets scrubbed. */
function runDoctor(store: ProfileStore, name: string, cliPath: string, baseEnv: NodeJS.ProcessEnv): Promise<{ exitCode: number | null; output: string }> {
  return runProfileCommand('doctor', 90_000, store, name, cliPath, baseEnv);
}

/** Runs a CLI command against a profile and returns its output with that profile's secrets scrubbed. */
async function runProfileCommand(command: 'doctor' | 'devops-login' | 'session-login' | 'd365-data-login', timeoutMs: number, store: ProfileStore, name: string, cliPath: string, baseEnv: NodeJS.ProcessEnv, extra: string[] = []): Promise<{ exitCode: number | null; output: string }> {
  const secrets = await profileSecrets(store, name, baseEnv);
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [cliPath, command, ...extra], {
      env: { ...baseEnv, D365FO_PROFILE: name, D365FO_AGENT_HOME: store.home, FORCE_COLOR: '0' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    const add = (b: Buffer): void => {
      if (output.length < 20_000) output += b.toString('utf8');
    };
    child.stdout.on('data', add);
    child.stderr.on('data', add);
    const timer = setTimeout(() => child.kill(), timeoutMs);
    const done = (exitCode: number | null): void => {
      clearTimeout(timer);
      for (const s of secrets) output = output.split(s).join('***');
      resolve({ exitCode, output: output.trim() });
    };
    child.on('error', (e) => {
      output += `Could not start the check: ${e.message}`;
      done(null);
    });
    child.on('close', done);
  });
}

/** Asks the configured endpoint which models it serves, for the model picker in Settings. */
async function defaultModelLister(cfg: AppConfig): Promise<ModelListing> {
  const openai = cfg.LLM_API_FORMAT === 'openai';
  const base = openai
    ? normalizeOpenAiBaseUrl(cfg.ANTHROPIC_BASE_URL)
    : normalizeAnthropicBaseUrl(cfg.ANTHROPIC_BASE_URL) ?? ANTHROPIC_DEFAULT_BASE_URL;
  if (!base) return { reachable: false, authorized: false, models: [], detail: 'Set the API URL of the local server or gateway first.' };
  return checkAnthropicEndpoint(base, { apiKey: cfg.ANTHROPIC_API_KEY, authToken: cfg.ANTHROPIC_AUTH_TOKEN }, 8000, undefined, openai ? 'openai' : 'anthropic');
}

/** The AI fields from the form, with masked secrets replaced by what is already saved. */
function aiEntriesForConfig(posted: unknown, saved: Array<{ key: string; value: string }>): Array<{ key: string; value: string }> {
  if (!Array.isArray(posted)) return saved;
  const entries = posted.flatMap((raw) => {
    const entry = raw as { key?: unknown; value?: unknown };
    return typeof entry.key === 'string' ? [{ key: entry.key, value: typeof entry.value === 'string' ? entry.value : '' }] : [];
  });
  return keepSaved(entries, new Map(saved.map((e) => [e.key, e.value])));
}

export async function startUiServer(opts: UiServerOptions): Promise<RunningUi> {
  requireNetworkSettings();
  const secrets = new SecretBox(opts.secretCipher);
  const store = new ProfileStore(opts.home, secrets);
  const ai = new AiSettings(opts.home, secrets);
  await ai.migrate(store);
  for (const problem of [...await ai.protectAll(), ...await store.protectAll(), ...await protectStoredSecrets(opts.home, secrets)]) console.warn(`[settings] ${problem}`);
  /** A command the app started may have written a renewed data-access sign-in as plain text: encrypt it again. */
  const protectAgain = (): Promise<void> => protectStoredSecrets(opts.home, secrets).then((problems) => { for (const p of problems) console.warn(`[settings] ${p}`); }, (e: Error) => console.warn(`[settings] ${e.message}`));
  // New at each start, so an address or token from an earlier one opens nothing.
  const token = randomBytes(24).toString('hex');
  const toolToken = await loadOrCreateToolToken(opts.home);
  const host = opts.host ?? '127.0.0.1';
  let port = opts.port ?? DEFAULT_PORT;
  const cliPath = opts.cliPath ?? join(dirname(fileURLToPath(import.meta.url)), '..', 'cli', 'index.js');
  const repoRoot = opts.root ?? defaultRepoRoot();
  const baseChildEnv = opts.childEnv ?? environmentForChild;
  const childEnv = (): NodeJS.ProcessEnv => {
    const env = { ...baseChildEnv() };
    delete env[UNLOCKED_ENV];
    return env;
  };
  /**
   * The environment of a command. It reads its profile from disk but cannot decrypt it, so it is handed what the app
   * unlocked: the secrets of that profile and of the AI connection, never those of another profile.
   */
  const commandEnv = async (profile?: string): Promise<NodeJS.ProcessEnv> => {
    const own = [...await ai.sealedValues(), ...(profile ? [...await store.sealedValues(profile), ...await sealedSignIn(opts.home, await store.idOf(profile))] : [])];
    const unlocked = secrets.unlocked(new Set(own));
    return Object.keys(unlocked).length ? { ...childEnv(), [UNLOCKED_ENV]: JSON.stringify(unlocked) } : childEnv();
  };
  const caseFiles = new TestCaseFiles(repoRoot);
  let run: RunState | undefined;
  let runSeq = 0;
  const listeners = new Set<ServerResponse>();
  const chatRepository = opts.chatRepository ?? new JsonChatRepository(join(opts.home, 'chats'));
  const chatService = new ChatService({
    repository: chatRepository,
    provider: async () => (opts.modelProvider ?? createLlmProvider)(await modelConfig()),
    tools: () => chatToolCatalog(executeChatOperation),
    redact: async (message) => {
      const cfg = await modelConfig().catch(() => undefined);
      return cfg ? redactSecrets(cfg, message) : message;
    },
  });
  const chatController = createChatController({ repository: chatRepository, service: chatService, send, readJson });
  /** get_run calls waiting for the current job to settle. */
  const settleWaiters = new Set<() => void>();

  const broadcast = (event: string, data: unknown): void => {
    const msg = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const res of listeners) res.write(msg);
  };
  /** Permanent ids of every saved profile; case links are stored per profile. */
  const profileIds = async () => {
    const ids: string[] = [];
    for (const summary of await store.list()) {
      const id = (await store.read(summary.name, true).catch(() => [])).find((entry) => entry.key === ID_KEY)?.value;
      if (id && PROFILE_ID.test(id)) ids.push(id);
    }
    return ids;
  };
  const sync = new CaseSync(store.home, caseFiles, profileIds);
  let syncing = false;
  let switching = false;
  const jobBusy = (): boolean => switching || syncing || Boolean(run && !run.settled);

  async function switchActive(name?: string): Promise<void> {
    if (jobBusy()) throw new ProfileError('Wait for the current job before switching environments.', 409);
    switching = true;
    try { await store.setActive(name); } finally { switching = false; }
  }
  const publicRun = (r: RunState) => ({ id: r.id, kind: r.kind, status: r.settled ? r.status : 'running', phase: r.phase, args: r.args, profile: r.profile ?? null, startedAt: r.startedAt, finishedAt: r.finishedAt, exitCode: r.exitCode });
  type StartResult = { error?: string; status?: number; busy?: boolean; run?: ReturnType<typeof publicRun>; cases?: string[] };
  const settleJob = (state: RunState): void => {
    state.finishedAt ??= new Date().toISOString();
    state.phase = 'finished';
    state.settled = true;
    history.invalidate();
    for (const wake of [...settleWaiters]) wake();
    broadcast('status', { ...publicRun(state), settled: true, savedAs: state.savedAs });
  };
  // Hold the same slot as profile switches while reading the request and saving
  // settings. A run must never start approval halfway through a settings change.
  async function saveSettings<T>(save: () => Promise<T>): Promise<T> {
    if (jobBusy()) throw new ProfileError('Wait for the current job before changing settings.', 409);
    switching = true;
    try { return await save(); } finally { switching = false; }
  }

  /** Claim the slot before the first await, including source lookup and native approval. */
  async function reservedJob(kind: RunState['kind'], action: (state: RunState) => Promise<StartResult>): Promise<StartResult> {
    if (jobBusy()) return { error: 'A run is already in progress', busy: true };
    const state: RunState = { id: ++runSeq, kind, status: 'running', phase: 'starting', args: [], startedAt: new Date().toISOString(), lines: [], base: 0 };
    if (kind === 'run') state.progress = new RunProgressTracker();
    run = state;
    broadcast('status', publicRun(state));
    try {
      const result = await action(state);
      if (result.error) {
        state.status = state.stopRequested ? 'stopped' : 'failed';
        settleJob(state);
      }
      return result;
    } catch (e) {
      state.status = state.stopRequested ? 'stopped' : 'failed';
      settleJob(state);
      throw e;
    }
  }
  /** The run as the app page shows it: status, per-case progress and the log lines after `since` (absolute line number). */
  const runForPage = (r: RunState, since?: number) => {
    const total = r.base + r.lines.length;
    const from = since === undefined || since < r.base || since > total ? r.base : since;
    return {
      ...publicRun(r),
      progress: r.progress?.snapshot(),
      settled: Boolean(r.settled),
      savedAs: r.savedAs,
      lineCount: total,
      from,
      lines: r.lines.slice(from - r.base),
    };
  };

  /** Starts the CLI as a child so a run reads the current profile, and streams its stdout/stderr back. */
  function runCli(args: string[], given: NodeJS.ProcessEnv, active?: string): ChildProcess {
    const env: NodeJS.ProcessEnv = { ...given, FORCE_COLOR: '0', NO_COLOR: '1', D365FO_ORIGIN: 'app' };
    env.D365FO_AGENT_HOME = store.home;
    env.D365FO_PROFILE = active ?? 'none';
    if (args[0] === 'run') env.AGENT_DRY_RUN = String(args.includes('--dry-run'));
    return spawn(process.execPath, [cliPath, ...args], {
      cwd: repoRoot,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
    });
  }

  interface RunRequest {
    source: NonNullable<ToolActionApproval['source']>;
    cases: string[];
    args: string[];
    profileId?: string;
    needsApproval: boolean;
  }

  function parseRun(body: Record<string, unknown>, fromTools: boolean): RunRequest | { error: string } {
    const bad = (error: string) => ({ error });
    const unsupported = ['model', 'retries', 'upload', 'tags', 'modules', 'maxPriority', 'sortByPriority', 'caseRows'];
    if (unsupported.some((key) => body[key] !== undefined) || (fromTools && body.allIterations !== undefined)) {
      return bad('Choose cases and use the shared AI connection. Choose data rows in Tests and upload a saved run from Results.');
    }
    if (body.casePoints !== undefined && (!Array.isArray(body.casePoints) || body.casePoints.some(v => typeof v !== 'string' || !/^\d+:[1-9]\d*$/.test(v)))) return bad('Invalid test point.');
    if (body.profileId !== undefined && typeof body.profileId !== 'string') return bad('Invalid environment ID.');
    if (body.dryRun !== undefined && typeof body.dryRun !== 'boolean') return bad('Choose a live or diagnostic run.');
    if (body.allIterations !== undefined && typeof body.allIterations !== 'boolean') return bad('Choose the first row or all data rows.');
    const args = ['run'];
    let source: RunRequest['source'];
    const str = (k: string) => (typeof body[k] === 'string' ? (body[k] as string).trim() : '');
    if (body.source === 'local') {
      const dir = str('local');
      if (!dir) return bad('Choose a local test-case directory');
      source = { type: 'local', folder: resolveCaseDir(repoRoot, dir) };
      args.push('--local', dir);
    } else if (body.source === 'devops') {
      const plan = str('plan');
      const suite = str('suite');
      for (const [name, v] of [['plan', plan], ['suite', suite]]) {
        if (body[name] !== undefined && !/^\d+$/.test(v)) return bad(`Invalid ${name} id`);
      }
      source = { type: 'devops', plan, suite };
      if (plan) args.push('--plan', plan);
      if (suite) args.push('--suite', suite);
    } else return bad('Choose a local or Azure DevOps source.');
    // An omitted selection means "all". Never turn an empty or malformed selection into that request.
    if (body.cases !== undefined && (!Array.isArray(body.cases) || !body.cases.length)) return bad('Select at least one test case.');
    const requested: unknown[] = Array.isArray(body.cases) ? [...body.cases] : [];
    if (body.caseId !== undefined) requested.unshift(body.caseId);
    const caseIds = [...new Set(requested.map((id) => typeof id === 'string' ? id.trim() : ''))];
    if (caseIds.some((id) => !ID.test(id))) return bad('Invalid case id');
    if (caseIds.length) args.push('--case', caseIds.join(','));
    for (const point of (body.casePoints as string[] | undefined) ?? []) args.push('--case-point', point);
    if (body.dryRun === true) args.push('--dry-run');
    if (body.allIterations === true) args.push('--all-iterations');
    args.push('--fail-on', 'failed,blocked');
    return { args, cases: caseIds, source, profileId: body.profileId, needsApproval: fromTools };
  }

  async function configForProfile(profile: string | undefined): Promise<AppConfig> {
    return parseConfig({ ...(profile ? Object.fromEntries((await store.read(profile, true)).map((e) => [e.key, e.value])) : {}), ...childEnv() });
  }

  async function launchRun(state: RunState, request: RunRequest, rerun?: { id: string; caseRows: string[] }): Promise<StartResult> {
    const { args, source } = request;
    for (const row of rerun?.caseRows ?? []) args.push('--case-row', row);
    const active = await currentProfile(request.profileId);
    state.profile = active;
    state.args = args;
    let digest: string | undefined;
    if (request.needsApproval) {
      if (!opts.approveToolAction) return { error: 'A native approval is required for chat runs. Start this run from Tests instead.', status: 403 };
      const profileId = active ? await store.idOf(active) : undefined;
      const profile = await configForProfile(active);
      // Match load-env: a shared file replaces all legacy model settings. In its
      // absence the profile supplies them, with process overrides already applied.
      const model = existsSync(aiFile(opts.home)) ? await modelConfig() : profile;
      const cfg = {
        ...profile, PROFILE_ID: profileId, LLM_PROVIDER: model.LLM_PROVIDER,
        LLM_API_FORMAT: model.LLM_API_FORMAT, ANTHROPIC_BASE_URL: model.ANTHROPIC_BASE_URL, LLM_MODEL: model.LLM_MODEL,
      };
      const endpoint = cfg.ANTHROPIC_BASE_URL || ANTHROPIC_DEFAULT_BASE_URL;
      if (!isAllowedApiUrl(endpoint)) return { error: 'Check the model endpoint in Settings before running.' };
      const address = new URL(endpoint);
      if (address.username || address.password || address.search || address.hash) {
        return { error: 'Use a model endpoint without embedded credentials, query or fragment before running from Chat.' };
      }
      const provider = cfg.LLM_API_FORMAT + ' at ' + address.href;
      if (!active || !cfg.D365_BASE_URL) return { error: 'Choose an environment with an F&O address before starting a chat run.' };
      if (source.type === 'devops') {
        source.plan ||= cfg.AZDO_TEST_PLAN_ID;
        source.suite ||= cfg.AZDO_TEST_SUITE_ID;
      }
      const available = source.type === 'local'
        ? await caseFiles.approvalCases(source.folder, !request.cases.length)
        : await discoverTestCases(cfg, source);
      const known = new Set(available.map((c) => c.id));
      const cases = request.cases.length ? request.cases : [...known];
      if (!cases.length || cases.some((id) => !known.has(id))) return { error: 'The selected cases are missing from that source. Load the cases again before running.' };
      const byCompany = new Map<string, string[]>();
      for (const c of available) {
        if (!cases.includes(c.id)) continue;
        const company = c.legalEntity?.trim() || cfg.D365_COMPANY;
        if (!byCompany.get(company)?.includes(c.id)) byCompany.set(company, [...(byCompany.get(company) ?? []), c.id]);
      }
      const casePoints = args.flatMap((arg, i) => arg === '--case-point' ? [args[i + 1]] : []);
      const selected = selectCases(available, { caseId: cases.join(',') });
      const diagnostic = args.includes('--dry-run');
      digest = approvalDigest(cfg, selected, diagnostic);
      const actions: string[] = [];
      let reviewLength = provider.length;
      const tooLarge = 'The complete review does not fit in the approval dialog. Select fewer cases or shorten the steps.';
      try {
        for (const { tc, rows } of iterationPlan(selected, { caseRows: rerun?.caseRows, allIterations: args.includes('--all-iterations') })) {
          for (const row of rows) {
            const label = tc.id + (iterationCount(tc) > 1 ? ' row ' + (row + 1) : '');
            const reviewed = testCaseForIteration(tc, row);
            const show = (value: string): void => {
              const line = (label + ' — ' + value).replace(/[\p{Cc}\p{Bidi_Control}\p{Zl}\p{Zp}]+/gu, ' ');
              reviewLength += line.length + 1;
              if (actions.length >= 16 || reviewLength > 1200) throw new CaseSelectionError(tooLarge);
              actions.push(line);
            };
            if (reviewed.preconditions) show('Preconditions: ' + reviewed.preconditions);
            for (const step of reviewed.steps) {
              show(step.action);
              if (step.expected) show('Expected: ' + step.expected);
            }
          }
        }
      } catch (error) {
        if (error instanceof CaseSelectionError) return { error: error.message };
        throw error;
      }
      const action: ToolActionApproval = {
        review: { digest, diagnostic, actions, provider },
        ...(casePoints.length ? { casePoints } : {}),
        kind: rerun ? 'rerun' : 'run', profile: active, environment: { url: cfg.D365_BASE_URL, company: cfg.D365_COMPANY },
        legalEntities: [...byCompany].map(([company, ids]) => ({ company, cases: ids })),
        source, cases, ...(rerun ? { runId: rerun.id } : {}), ...(rerun?.caseRows.length ? { caseRows: rerun.caseRows } : {}),
      };
      if (toolActionDetail(action) === undefined) return { error: tooLarge };
      const approved = await opts.approveToolAction(action);
      if (!approved) return { error: 'The run was not approved.', status: 403 };
      // Bind an "all cases" approval to the exact selection shown in the native dialog.
      if (!request.cases.length) args.push('--case', cases.join(','));
    }
    return startCli(state, args, active, undefined, digest);
  }

  async function startRun(body: Record<string, unknown>, fromTools = false): Promise<StartResult> {
    const request = parseRun(body, fromTools);
    if ('error' in request) return request;
    return reservedJob('run', (state) => launchRun(state, request));
  }

  /** Verify the active profile and the recorded destination while holding the job slot. */
  function withSavedResults(id: string, expectedId: unknown, start: (state: RunState, input: string) => Promise<StartResult>): Promise<StartResult> {
    return reservedJob('upload', async (state) => {
      const input = await history.file(id, 'results.json');
      const meta = await history.meta(id);
      if (!input || !meta) return { error: 'That run has no results to upload.' };
      // The report can constrain a write, never select a credential.
      if (meta.profileId || meta.profile) {
        state.profile = await currentProfile();
        const owner = meta.profileId ? await store.nameForId(meta.profileId) : await store.resolve(meta.profile!);
        if (!state.profile || owner !== state.profile) {
          return { error: 'Select the original environment (' + (owner || meta.profile || meta.profileId) + ') in Settings. It may have changed or no longer exists.' };
        }
        if (expectedId != null && expectedId !== await store.idOf(state.profile)) {
          throw new ProfileError('The destination environment changed. Refresh the page and check the saved run.', 409);
        }
      } else {
        state.profile = await currentProfile(expectedId);
        if (!state.profile) return { error: 'Select an environment in Settings before writing to Azure DevOps.' };
      }
      state.destinationId = await store.idOf(state.profile);
      if (meta.profileId && meta.profileId !== state.destinationId) throw new ProfileError('The environment changed.', 409);
      const cfg = await configForProfile(state.profile);
      state.approvedDestination = cfg.AZDO_ORG_URL && cfg.AZDO_PROJECT
        ? cfg.AZDO_ORG_URL.replace(/\/$/, '') + '/' + encodeURIComponent(cfg.AZDO_PROJECT) : '';
      if (!meta.destination) return { error: 'This report has no recorded Azure destination. Run the tests again before publishing.' };
      if (meta.destination !== state.approvedDestination) {
        return { error: 'Restore the original Azure project before publishing.' };
      }
      const rows = JSON.parse(await readFile(input, 'utf8')) as TestResult[];
      const reason = publicationBlock(rows, meta.args?.includes('--dry-run') ? 'dry-run' : meta.mode, meta.status);
      if (reason) return { error: reason };
      return start(state, input);
    });
  }

  function startUpload(id: string, body: Record<string, unknown>, fromTools = false): Promise<StartResult> {
    // Native approval below shows the actual destination. In Results, null means no profile was active.
    return withSavedResults(id, fromTools ? undefined : body.profileId ?? null, async (state, input) => {
      let plan = typeof body.plan === 'string' ? body.plan.trim() : '';
      if (plan && !/^\d+$/.test(plan)) return { error: 'Invalid plan id' };
      const saved = await history.meta(id);
      if (saved?.source?.source === 'devops') {
        if (plan && plan !== saved.source.plan) return { error: 'Use the original Azure plan for these results.' };
        plan = saved.source.plan;
      }
      if (fromTools) {
        if (!opts.approveToolAction) return { error: 'A native approval is required for chat uploads. Upload this run from Results instead.', status: 403 };
        const cfg = await configForProfile(state.profile);
        plan ||= cfg.AZDO_TEST_PLAN_ID ?? '';
        if (!cfg.AZDO_ORG_URL || !cfg.AZDO_PROJECT || !/^\d+$/.test(plan)) {
          return { error: 'The saved run needs a configured Azure DevOps organization, project and numeric test plan.' };
        }
        const destination = cfg.AZDO_ORG_URL.replace(/\/$/, '') + '/' + encodeURIComponent(cfg.AZDO_PROJECT);
        if (state.approvedDestination !== destination) return { error: 'The Azure project changed. Review the destination again.' };
        const results = JSON.parse(await readFile(input, 'utf8')) as TestResult[];
        const approved = await opts.approveToolAction({
          kind: 'upload', profile: state.profile ?? null, cases: results.map((r) => String(r.testCaseId)), runId: id, plan,
          devops: { organization: cfg.AZDO_ORG_URL, project: cfg.AZDO_PROJECT },
        });
        if (!approved) return { error: 'The upload was not approved.', status: 403 };
      }
      const args = ['upload', '--input', input, ...(plan ? ['--plan', plan] : [])];
      return startCli(state, args, state.profile, async (job) => {
        if (job.status !== 'passed') return;
        const line = job.lines.find((l) => l.startsWith('Uploaded run #'));
        const m = line && /^Uploaded run #(\d+): (\S+)/.exec(line);
        await history.update(id, { upload: { runId: m ? Number(m[1]) : undefined, url: m ? m[2] : undefined, at: new Date().toISOString() } });
      });
    });
  }

  /** Only the Results page can request this, after showing the values and obtaining confirmation. */
  function startSaveParameters(id: string, body: Record<string, unknown>): Promise<StartResult> {
    return withSavedResults(id, body.profileId ?? null, (state, input) => startCli(state, ['save-parameters', '--input', input, '--yes'], state.profile));
  }

  async function startCli(
    state: RunState,
    args: string[],
    active: string | undefined,
    onDone?: (state: RunState) => Promise<void>,
    digest?: string,
  ): Promise<StartResult> {
    if (active) await store.idOf(active); // older profiles get their id (and report folder) before the run reads the file
    const env = await commandEnv(active);
    if (state.kind === 'upload') {
      if (!active || !state.destinationId || state.destinationId !== await store.idOf(active)) return { error: 'The environment changed. Review the destination again.' };
      // Explicit selection takes precedence over the saved run, even if metadata changed during approval.
      args = [...args, '--profile', state.destinationId];
      env.D365FO_WRITE_DESTINATION = state.approvedDestination;
      env.D365FO_WRITE_PROFILE_ID = state.destinationId;
    }
    const secrets = active ? await profileSecrets(store, active, env) : (await ai.read(true)).filter((e) => isSecretKey(e.key)).map((e) => e.value);
    if (state.kind === 'upload') await currentProfile(state.destinationId);
    if (state.stopRequested) return { error: 'The job was stopped before it started.' };
    state.profile = active;
    state.args = args;
    if (digest) env.D365FO_APPROVED_CASES = digest;
    else delete env.D365FO_APPROVED_CASES;
    state.phase = 'running';
    const kind = state.kind;
    const push = (line: string): void => {
      let clean = line;
      for (const s of secrets) clean = clean.split(s).join('***');
      state.lines.push(clean);
      if (state.lines.length > MAX_LINES) {
        const drop = state.lines.length - MAX_LINES;
        state.lines.splice(0, drop);
        state.base += drop;
      }
      broadcast('line', { id: state.id, line: clean, n: state.base + state.lines.length - 1 });
      if (state.progress?.addLine(clean)) broadcast('progress', { id: state.id, progress: state.progress.snapshot() });
      const saved = /^Saved to run history as (\d{8}-\d{6}-\d+)\.$/.exec(clean);
      if (saved) state.savedAs = saved[1];
    };
    push(`$ d365fo-agent ${args.join(' ')}`);
    const child = runCli(args, env, active);
    state.child = child;
    for (const stream of [child.stdout, child.stderr]) {
      let buf = '';
      stream?.setEncoding('utf8');
      stream?.on('data', (chunk: string) => {
        buf += chunk;
        const parts = buf.split(/\r?\n/);
        buf = parts.pop() ?? '';
        for (const p of parts) push(p);
      });
      stream?.on('end', () => buf && push(buf));
    }
    child.on('error', (e) => push(`Failed to start: ${e.message}`));
    child.on('close', (code) => {
      state.exitCode = code;
      state.finishedAt = new Date().toISOString();
      state.status = state.stopRequested ? 'stopped' : code === 0 ? 'passed' : 'failed';
      state.phase = 'finalizing';
      state.child = undefined;
      const finish = async (): Promise<void> => {
        await protectAgain();
        try {
          // The run saves itself to the history; only a run that failed before it could is recorded here.
          if (kind === 'run' && !state.savedAs) {
            const meta = await new RunHistory(async () => active ? reportDirOf(active) : resolve(repoRoot, 'reports')).record(
              { status: state.status, args, profile: active ?? null, profileId: active ? await store.idOf(active) : null, origin: 'app', mode: args.includes('--dry-run') ? 'dry-run' : 'live', startedAt: state.startedAt, finishedAt: state.finishedAt },
              state.id,
            );
            push(`Saved to run history as ${meta.id}.`);
          }
          await onDone?.(state);
        } catch (e) {
          console.error(`[ui] could not update the run history: ${(e as Error).message}`);
        }
        settleJob(state);
      };
      void finish();
    });
    broadcast('status', publicRun(state));
    return { run: publicRun(state) };
  }

  function stopRun(): boolean {
    const child = run?.child;
    if (!run || run.settled || run.phase === 'finalizing') return false;
    run.stopRequested = true;
    if (!child?.pid) return true;
    // The run spawns MCP servers and a browser; signal the whole process group.
    const kill = (sig: NodeJS.Signals): void => {
      try {
        if (process.platform === 'win32') child.kill(sig);
        else process.kill(-child.pid!, sig);
      } catch {
        /* already gone */
      }
    };
    kill('SIGTERM');
    // SIGTERM lets the run mark the case in flight as interrupted and write its reports; give it time to do so.
    setTimeout(() => run?.child === child && kill('SIGKILL'), 20_000).unref();
    return true;
  }

  /** Chat reads text from tests and results, so a stop it asks for is confirmed by the person first. */
  async function stopRunAfterAsking(): Promise<boolean> {
    const job = run;
    if (!job || job.settled || job.phase === 'finalizing') return false;
    if (!opts.approveToolAction) throw new ProfileError('Chat cannot stop a run here, because the app cannot ask you first. Stop it from the Tests page.', 403);
    const cases = job.args.flatMap((arg, i) => (arg === '--case' ? (job.args[i + 1] ?? '').split(',') : []));
    if (!(await opts.approveToolAction({ kind: 'stop', profile: job.profile ?? null, cases }))) throw new ProfileError('Stopping the run was not approved.', 403);
    // The answer was about that job, not one started since.
    return run === job && stopRun();
  }

  /** A profile's own report folder: its REPORT_DIR, else reports/<profile id>. */
  async function reportDirOf(name: string): Promise<string> {
    const explicit = (await store.read(name)).find((e) => e.key === 'REPORT_DIR')?.value;
    return resolve(repoRoot, explicit || join('reports', await store.idOf(name)));
  }
  /** The report folder the CLI writes to for the profile in use. */
  async function reportDir(): Promise<string> {
    const active = await store.getActive();
    return active ? reportDirOf(active) : resolve(repoRoot, 'reports');
  }
  /** Every folder that can hold runs: one per profile, and the plain reports folder of runs without a profile. */
  async function allReportDirs(): Promise<string[]> {
    const reports = resolve(repoRoot, 'reports');
    const dirs = [reports];
    for (const p of await store.list()) dirs.push(await reportDirOf(p.name).catch(() => resolve(repoRoot, 'reports')));
    // Deleting a profile removes its settings, not the history in its default report folder.
    for (const entry of await readdir(reports, { withFileTypes: true }).catch(() => [])) {
      if (entry.isDirectory() && PROFILE_ID.test(entry.name)) dirs.push(join(reports, entry.name));
    }
    return dirs;
  }
  if (opts.removeOldTraces) {
    const { removed, problems } = await removeOldTraces(opts.home, await allReportDirs());
    if (removed) console.log(`[traces] deleted ${removed} file(s) of browser recordings from earlier versions, because they can hold the test account's sign-in`);
    for (const problem of problems) console.warn(`[traces] an old browser recording could not be deleted, so this is tried again at the next start: ${problem}`);
  }
  // Kept in the app's own data folder, never the workspace, which may be synced by OneDrive (see run-index.ts).
  const history = new HistoryIndex(allReportDirs, await openRunIndexStore(join(opts.home, 'history-index.sqlite')));

  /** The last setup check of each profile, by profile id, so the environment cards can show it. */
  const checksFile = join(opts.home, 'setup-checks.json');
  async function readChecks(): Promise<Record<string, { ok: boolean; at: string }>> {
    try {
      return JSON.parse(await readFile(checksFile, 'utf8')) as Record<string, { ok: boolean; at: string }>;
    } catch {
      return {};
    }
  }
  async function checkProfile(name: string): Promise<{ exitCode: number | null; output: string }> {
    const result = await runDoctor(store, name, cliPath, await commandEnv(name));
    await protectAgain();
    try {
      const checks = await readChecks();
      checks[await store.idOf(name)] = { ok: result.exitCode === 0, at: new Date().toISOString() };
      await writeFile(checksFile, JSON.stringify(checks, null, 2), { mode: 0o600 });
    } catch (e) {
      console.error(`[ui] could not save the setup check: ${(e as Error).message}`);
    }
    return result;
  }

  /** What an environment card shows: no secret values, only whether they are set. */
  async function profileCards() {
    const checks = await readChecks();
    const env = childEnv();
    const out = [];
    for (const p of await store.list()) {
      try {
        // Masked: a card needs no secret value, and a secret this computer cannot unlock must not hide the card.
        const entries = await store.read(p.name);
        const map = new Map(entries.map((e) => [e.key, e.value]));
        const id = await store.idOf(p.name);
        let host = '';
        try {
          host = map.get('D365_BASE_URL') ? new URL(map.get('D365_BASE_URL')!).host : '';
        } catch {
          host = map.get('D365_BASE_URL') ?? '';
        }
        let effectiveCompany = env.D365_COMPANY?.trim() || map.get('D365_COMPANY')?.trim() || 'USMF';
        try {
          effectiveCompany = parseConfig({ ...Object.fromEntries(entries.map((e) => [e.key, e.value])), ...env }).D365_COMPANY || 'USMF';
        } catch { /* fallback above handles partially-configured profiles */ }
        out.push({
          ...p,
          id,
          host,
          company: map.get('D365_COMPANY') || '',
          effectiveCompany,
          type: map.get('D365_ENVIRONMENT_TYPE') || '',
          signIn: map.get('D365_STORAGE_STATE') ? 'session' : map.get('D365_USERNAME') && map.get('D365_PASSWORD') ? 'password' : 'none',
          devops: Boolean(map.get('AZDO_ORG_URL') && map.get('AZDO_PROJECT')),
          check: checks[id] ?? null,
        });
      } catch {
        out.push({ ...p, id: '', host: '', company: '', effectiveCompany: env.D365_COMPANY?.trim() || 'USMF', type: '', signIn: 'none', devops: false, check: null });
      }
    }
    return out;
  }

  /** Signs in to F&O in a visible browser (MFA included) and stores the session file on the profile. */
  async function sessionLogin(name: string): Promise<{ exitCode: number | null; output: string; saved?: string }> {
    const id = await store.idOf(name);
    const file = join(opts.home, 'sessions', `${id}.json`);
    await mkdir(dirname(file), { recursive: true, mode: 0o700 });
    const result = await runProfileCommand('session-login', 15 * 60_000, store, name, cliPath, await commandEnv(name), ['--output', file]);
    if (result.exitCode !== 0 || !existsSync(file)) return result;
    const entries = (await store.read(name)).filter((e) => e.key !== 'D365_STORAGE_STATE');
    await store.write(name, [...entries, { key: 'D365_STORAGE_STATE', value: file }], 'replace');
    return { ...result, saved: file };
  }

  /** The Azure DevOps test plans of the profile in use, or the suites of one plan. */
  async function devopsListing(rawPlan: string | undefined): Promise<{ status: number; body: unknown }> {
    const plan = rawPlan ? decodeURIComponent(rawPlan) : undefined;
    if (plan !== undefined && !/^\d+$/.test(plan)) return { status: 400, body: { error: 'Give a numeric plan ID.' } };
    let client: Pick<AzureDevOpsClient, 'listPlans' | 'listSuites'>;
    try {
      client = (opts.devopsClient ?? ((cfg: AppConfig) => new AzureDevOpsClient(cfg)))(await activeConfig());
    } catch (e) {
      if (e instanceof ProfileError) throw e;
      return { status: 400, body: { error: (e as Error).message } };
    }
    try {
      return { status: 200, body: plan ? { plan, suites: await client.listSuites(plan) } : { plans: await client.listPlans() } };
    } catch (e) {
      return { status: 502, body: { error: `Azure DevOps could not be read: ${(e as Error).message.split('\n')[0].slice(0, 400)}` } };
    }
  }

  /** Starts a run of the failed and blocked cases of a run from the history, from the source it read them from. */
  async function rerunFailed(id: string, body: Record<string, unknown>, fromTools = false): Promise<StartResult> {
    return reservedJob('run', async (state) => {
      const meta = await history.meta(id);
      if (!meta) return { error: 'No such run.' };
      const raw = await reportFile('results.json', id);
      if (!raw) return { error: 'That run has no results to repeat.' };
      const { cases, caseRows } = rerunSelection(JSON.parse(raw) as TestResult[]);
      if (!cases.length) return { error: 'There are no failed, blocked or interrupted cases to rerun.' };
      const { resolved: source } = savedRunSource(meta);
      if (!source) return { error: 'The source of that run is not known. Load its cases in Tests and run them from there.' };
      const casePoints = source.source === 'devops' ? source.casePoints?.filter(p => cases.includes(p.split(':')[0])) : undefined;
      const request = parseRun({ ...source, casePoints, cases, dryRun: body.dryRun, profileId: body.profileId }, fromTools);
      if ('error' in request) return request;
      const started = await launchRun(state, request, { id, caseRows });
      return { ...started, cases };
    });
  }

  async function compareRun(id: string, withId?: string | null): Promise<{ error?: string; status: number; comparison?: ReturnType<typeof compareResults> }> {
    const raw = await reportFile('results.json', id);
    if (!raw) return { status: 404, error: 'That run has no results.' };
    const other = withId || (await history.previous(id))?.id;
    if (!other) return { status: 404, error: 'No earlier run of the same environment to compare with.' };
    const before = await reportFile('results.json', other);
    if (!before) return { status: 404, error: 'The run to compare with has no results.' };
    return { status: 200, comparison: compareResults(JSON.parse(raw) as TestResult[], JSON.parse(before) as TestResult[], other) };
  }

  /** A page can stay open while Chat or another window changes the active environment. */
  async function currentProfile(expectedId?: unknown): Promise<string | undefined> {
    const active = await store.getActive();
    if (expectedId !== undefined && (active ? await store.idOf(active) : null) !== expectedId) {
      throw new ProfileError('The active environment changed. Refresh the page and check the selection before continuing.', 409);
    }
    return active;
  }

  async function modelConfig(): Promise<AppConfig> {
    return parseConfig({ ...Object.fromEntries((await ai.read(true)).map((e) => [e.key, e.value])), ...childEnv() });
  }

  /** The agent's settings for the profile in use, as a run would read them. */
  async function activeConfig(expectedId?: string): Promise<AppConfig> {
    const active = await currentProfile(expectedId);
    if (!active) throw new ProfileError('Choose an environment in Settings first.');
    return configForProfile(active);
  }
  async function casesFor(url: URL) {
    const plan = url.searchParams.get('plan');
    const suite = url.searchParams.get('suite');
    if (plan || suite) {
      if (!plan || !suite || !/^\d+$/.test(plan) || !/^\d+$/.test(suite)) throw new ProfileError('Give numeric plan and suite IDs.');
      return discoverTestCases(await activeConfig(url.searchParams.get('profileId') ?? undefined), { plan, suite });
    }
    return caseFiles.list(url.searchParams.get('local') || url.searchParams.get('dir') || 'examples/testcases');
  }

  /** Reads a report written by the CLI: the latest archived run via latest.json, or a specific run from the history. */
  async function reportFile(name: ReportFile, runId?: string | null): Promise<string | undefined> {
    if (runId) {
      const path = await history.file(runId, name);
      return path && existsSync(path) ? readFile(path, 'utf8') : undefined;
    }
    const dir = await reportDir();
    try {
      const latest = JSON.parse(await readFile(join(dir, 'latest.json'), 'utf8')) as { id?: unknown };
      if (typeof latest?.id === 'string' && isRunId(latest.id)) {
        const archived = join(dir, 'history', latest.id, name);
        if (existsSync(archived)) return readFile(archived, 'utf8');
      }
    } catch { /* fall back to compatibility export for legacy runs */ }
    const path = join(dir, name);
    return existsSync(path) ? readFile(path, 'utf8') : undefined;
  }

  const tsend = (res: ServerResponse, status: number, body: unknown): void => send(res, status, body, { 'Content-Type': 'application/json; charset=utf-8' });
  const intParam = (url: URL, name: string, def: number, max: number): number => {
    const n = Number.parseInt(url.searchParams.get(name) ?? '', 10);
    return Number.isFinite(n) ? Math.min(Math.max(n, 0), max) : def;
  };
  /** Waits until the job settles, `ms` pass, the caller goes away or the chat answer is cancelled. */
  const waitToSettle = (state: RunState, ms: number, res?: ServerResponse, signal?: AbortSignal): Promise<void> =>
    state.settled || ms <= 0 || signal?.aborted
      ? Promise.resolve()
      : new Promise((resolve) => {
          const wake = (): void => {
            clearTimeout(timer);
            settleWaiters.delete(wake);
            res?.off('close', wake);
            signal?.removeEventListener('abort', wake);
            resolve();
          };
          const timer = setTimeout(wake, ms);
          settleWaiters.add(wake);
          res?.on('close', wake);
          signal?.addEventListener('abort', wake, { once: true });
        });
  /** The results a finished run saved to the history, for get_run to hand back without another call. */
  async function settledResults(state: RunState): Promise<TestResult[] | undefined> {
    if (state.kind !== 'run' || !state.settled) return undefined;
    const saved = state.savedAs;
    const raw = saved ? await reportFile('results.json', saved) : undefined;
    return raw ? (JSON.parse(raw) as TestResult[]) : undefined;
  }
  async function runView(tail: number): Promise<Record<string, unknown>> {
    if (!run) return { run: null, next: nextStep(null) };
    const state = run;
    const progress = state.progress?.snapshot();
    const results = await settledResults(state);
    return {
      run: { ...publicRun(state), ...(progress ? { progress } : {}), log: tail ? state.lines.slice(-tail) : [], appUrl: `http://127.0.0.1:${port}/` },
      ...(results ? { results: summarizeResults(results) } : {}),
      // Between the end of the command and its history entry the job still counts as running.
      next: nextStep({ kind: state.kind, status: state.settled ? state.status : 'running' }, progress, Boolean(results)),
    };
  }

  /**
   * The application operations available to an LLM. This is the single execution path for the app's own Chat and
   * for the optional OpenAPI adapter below. Approval remains inside startRun, startUpload and rerunFailed, so
   * neither transport can bypass the native desktop policy.
   */
  async function executeChatOperation(name: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> {
    const text = (key: string): string => typeof args[key] === 'string' ? String(args[key]).trim() : '';
    const numeric = (key: string, fallback: number, max: number): number => {
      const parsed = Number(args[key] ?? fallback);
      if (!Number.isFinite(parsed)) throw new ProfileError(`${key} must be a number.`);
      return Math.min(Math.max(Math.trunc(parsed), 0), max);
    };
    switch (name) {
      case 'list_profiles':
        return { active: (await store.getActive()) ?? null, profiles: await store.list() };
      case 'use_profile': {
        if (jobBusy()) throw new ProfileError('Stop the current run before switching environments.', 409);
        if (!text('name')) throw new ProfileError('Give the profile name.');
        const entries = new Map((await store.read(text('name'))).map((e) => [e.key, e.value]));
        const from = (await store.getActive()) ?? null;
        const to = await store.resolve(text('name'));
        if (!to || to === from) return { active: from };
        if (!opts.approveToolAction) throw new ProfileError('Chat cannot switch the environment here, because the app cannot ask you first. Choose it in Settings.', 403);
        const approved = await opts.approveToolAction({
          kind: 'switch', profile: to, from, cases: [],
          ...(entries.get('D365_BASE_URL') ? { environment: { url: entries.get('D365_BASE_URL')!, company: entries.get('D365_COMPANY')?.trim() || childEnv().D365_COMPANY?.trim() || 'USMF' } } : {}),
        });
        if (!approved) throw new ProfileError('Switching the environment was not approved.', 403);
        if (jobBusy()) throw new ProfileError('Stop the current run before switching environments.', 409);
        await switchActive(to);
        return { active: await store.getActive() };
      }
      case 'list_test_cases': {
        const query = new URLSearchParams();
        for (const key of ['plan', 'suite', 'dir', 'local']) if (text(key)) query.set(key, text(key));
        return casesFor(new URL(`http://tools/testcases?${query}`));
      }
      case 'read_test_case':
        return caseFiles.read(text('dir'), text('file'));
      case 'list_devops_plans':
      case 'list_devops_suites': {
        const result = await devopsListing(name === 'list_devops_suites' ? text('plan') : undefined);
        if (result.status !== 200) throw new ProfileError(typeof (result.body as { error?: unknown })?.error === 'string' ? String((result.body as { error: string }).error) : 'Azure DevOps could not be read.', result.status);
        return result.body;
      }
      case 'start_run':
        return startRun(args, true);
      case 'get_run':
        signal?.throwIfAborted();
        if (run) await waitToSettle(run, numeric('waitSeconds', 0, MAX_WAIT_SECONDS) * 1000, undefined, signal);
        signal?.throwIfAborted();
        return runView(numeric('tail', 40, 400));
      case 'stop_run':
        return { stopped: await stopRunAfterAsking() };
      case 'get_results': {
        const requested = text('run');
        const raw = await reportFile('results.json', requested || null);
        if (!raw) throw new ProfileError(requested ? 'That run has no results.' : 'No results yet. Start a run first.', 404);
        return { run: requested || 'latest', ...summarizeResults(JSON.parse(raw) as TestResult[]) };
      }
      case 'check_setup': {
        const active = await store.getActive();
        if (!active) throw new ProfileError('No profile is in use. Create one in Settings, then call use_profile.');
        return { profile: active, ...(await checkProfile(active)) };
      }
      case 'list_runs':
        return { runs: (await history.list()).slice(0, numeric('limit', 20, 200) || 20) };
      case 'rerun_failed':
        return rerunFailed(text('id'), args, true);
      case 'compare_runs': {
        const result = await compareRun(text('id'), text('with') || null);
        return result.comparison ? { run: text('id'), ...result.comparison } : { run: text('id'), status: result.status, error: result.error };
      }
      case 'upload_run':
        return startUpload(text('id'), args, true);
      default:
        throw new ProfileError(`Unknown tool: ${name}`, 404);
    }
  }

  /**
   * Optional OpenAPI adapter over the exact operations used by the app's Chat, for external integration clients
   * (scripts, a self-hosted assistant) holding the tool token. Those send no Origin header; any request that does
   * comes from a web page, which has no business here, so browsers are refused and no CORS is offered.
   */
  async function toolsHandler(req: IncomingMessage, res: ServerResponse, url: URL, method: string): Promise<void> {
    const path = url.pathname.slice(TOOLS_PREFIX.length) || '/';
    if (req.headers.origin) return tsend(res, 403, { error: 'The tool API does not accept requests from web pages.' });
    if (method === 'GET' && path === '/openapi.json') {
      const base = `http://${req.headers.host ?? `127.0.0.1:${port}`}${TOOLS_PREFIX}`;
      return tsend(res, 200, openApiSpec(base));
    }
    const auth = /^Bearer\s+(.+)$/i.exec(req.headers.authorization ?? '');
    if (!auth || !same(auth[1].trim(), toolToken)) return tsend(res, 401, { error: 'Missing or wrong tool-server token. Restart the desktop app to reconnect.' });

    const invoke = async (name: string, args: Record<string, unknown>): Promise<void> => {
      const result = await executeChatOperation(name, args);
      const value = result as { status?: number; error?: string; busy?: boolean } | undefined;
      const missing = value?.error === 'No such run.' || value?.error === 'That run has no results to upload.';
      const status = value?.busy ? 409 : value?.status ?? (value?.error ? (missing ? 404 : 400) : 200);
      return tsend(res, status, result);
    };
    if (method === 'GET' && path === '/profiles') return invoke('list_profiles', {});
    if (method === 'POST' && path === '/profiles/active') return invoke('use_profile', await readJson(req));
    if (method === 'GET' && path === '/testcases') return invoke('list_test_cases', Object.fromEntries(url.searchParams));
    if (method === 'GET' && path === '/testcases/file') return invoke('read_test_case', Object.fromEntries(url.searchParams));
    if (method === 'POST' && path === '/runs') return invoke('start_run', await readJson(req));
    if (method === 'GET' && path === '/runs/current') {
      if (run) await waitToSettle(run, intParam(url, 'waitSeconds', 0, MAX_WAIT_SECONDS) * 1000, res);
      return tsend(res, 200, await runView(intParam(url, 'tail', 40, 400)));
    }
    const plans = /^\/devops\/plans(?:\/([^/]+)\/suites)?$/.exec(path);
    if (method === 'GET' && plans) return invoke(plans[1] === undefined ? 'list_devops_plans' : 'list_devops_suites', plans[1] === undefined ? {} : { plan: plans[1] });
    if (method === 'POST' && path === '/runs/current/stop') return invoke('stop_run', {});
    if (method === 'GET' && path === '/results') return invoke('get_results', Object.fromEntries(url.searchParams));
    if (method === 'POST' && path === '/setup/check') return invoke('check_setup', {});
    if (method === 'GET' && path === '/history') return invoke('list_runs', Object.fromEntries(url.searchParams));
    const rr = /^\/history\/([\w-]+)\/rerun$/.exec(path);
    if (method === 'POST' && rr) return invoke('rerun_failed', { ...(await readJson(req)), id: rr[1] });
    const cmp = /^\/history\/([\w-]+)\/compare$/.exec(path);
    if (method === 'GET' && cmp) return invoke('compare_runs', { ...Object.fromEntries(url.searchParams), id: cmp[1] });
    const up = /^\/history\/([\w-]+)\/upload$/.exec(path);
    if (method === 'POST' && up) return invoke('upload_run', { ...(await readJson(req)), id: up[1] });
    return tsend(res, 404, { error: 'Not found.' });
  }

  // Browser APIs that cannot set headers get a single-use grant for an exact read, never the UI token.
  const tickets = new Map<string, { path: string; expires: number }>();
  const handler = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const method0 = req.method ?? 'GET';
    const path0 = (req.url ?? '/').split('?')[0];
    if (path0 === TOOLS_PREFIX || path0.startsWith(`${TOOLS_PREFIX}/`)) {
      try {
        return await toolsHandler(req, res, new URL(req.url ?? '/', 'http://tools'), method0);
      } catch (e) {
        if (e instanceof ProfileError || e instanceof TestCaseFileError) return tsend(res, e.status, { error: e.message });
        console.error(`[ui] ${(e as Error).message}`);
        return tsend(res, 500, { error: 'Something went wrong. See the settings app window for details.' });
      }
    }
    const hostHeader = (req.headers.host ?? '').toLowerCase();
    if (hostHeader !== `127.0.0.1:${port}` && hostHeader !== `localhost:${port}`) return send(res, 403, { error: 'Unexpected Host header.' });
    const url = new URL(req.url ?? '/', `http://${hostHeader}`);
    const method = req.method ?? 'GET';
    if (url.searchParams.has('token')) return send(res, 403, { error: 'Use the current app link.' });
    if (method === 'GET' && url.pathname === '/opening-report') {
      return send(res, 200, '<!doctype html><meta charset="utf-8"><title>Opening report</title><p>Opening report…</p><script src="/opening-report.js"></script>');
    }
    if (url.pathname === '/api/health') {
      const challenge = url.searchParams.get('challenge') ?? '';
      return send(res, 200, { app: 'd365fo-agent-ui', uiAuth: 'fragment', ...(/^[0-9a-f]{32,128}$/.test(challenge) ? { proof: healthProof(token, challenge, port) } : {}) });
    }

    const assetName = url.pathname.slice(1);
    const publicAsset = method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html' || Object.hasOwn(STATIC_ASSETS, assetName));
    const ticket = url.searchParams.get('ticket') ?? '';
    const grant = tickets.get(ticket);
    if (grant) tickets.delete(ticket);
    url.searchParams.delete('ticket');
    const allowedRead = method === 'GET' && grant && grant.expires > Date.now() && grant.path === url.pathname + url.search;
    if (!publicAsset && !allowedRead && !same(req.headers.authorization ?? '', 'Bearer ' + token)) {
      if (ticket) {
        const error = url.pathname === '/api/run/events'
          ? 'This event link has expired or was used. Reconnect to get a new link.'
          : 'This link has expired or was used. Reopen the report or download from Results.';
        return send(res, 403, { code: 'UI_READ_TICKET_INVALID', error });
      }
      return send(res, 403, { code: 'UI_SIGN_IN_REQUIRED', error: 'Open the current link from the app.' });
    }
    if (method !== 'GET') {
      const origin = req.headers.origin;
      if ((origin && origin !== `http://${hostHeader}`) || req.headers['x-requested-with'] !== 'd365fo-ui') return send(res, 403, { error: 'Cross-site request refused.' });
    }

    try {
      if (method === 'POST' && url.pathname === '/api/read-ticket') {
        const { path } = await readJson(req);
        if (typeof path !== 'string' || !/^(?:\/api\/run\/events|(?:\/report|\/download\/results\.(?:json|junit\.xml))(?:\?run=[\w-]+)?)$/.test(path)) {
          return send(res, 400, { error: 'Unsupported read.' });
        }
        const now = Date.now();
        for (const [key, item] of tickets) if (item.expires <= now) tickets.delete(key);
        if (tickets.size >= 128) return send(res, 429, { error: 'Too many pending reads.' });
        const key = randomBytes(24).toString('hex');
        tickets.set(key, { path, expires: now + 30_000 });
        return send(res, 200, { ticket: key });
      }
      if (method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
        return send(res, 200, (await asset('index.html')).toString('utf8'));
      }
      const file = method === 'GET' ? STATIC_ASSETS[url.pathname.slice(1)] : undefined;
      if (file) {
        res.writeHead(200, { 'Content-Type': file, 'Cache-Control': 'no-cache', 'X-Content-Type-Options': 'nosniff' });
        return void res.end(await asset(url.pathname.slice(1)));
      }
      if (method === 'GET' && url.pathname === '/api/state') {
        const profiles = await profileCards();
        const active = profiles.find((p) => p.active);
        // Masked: only whether a key or token is set matters, and Settings must open even when one cannot be unlocked.
        const connection = { ...Object.fromEntries((await ai.read()).map((e) => [e.key, e.value])), ...childEnv() };
        return send(res, 200, {
          profiles, active: active?.name ?? null, activeId: active?.id ?? null,
          aiConfigured: Boolean(connection.ANTHROPIC_API_KEY || connection.ANTHROPIC_AUTH_TOKEN),
          home: opts.home, secretMask: MASK, catalog: FIELD_CATALOG, groups: GROUP_INFO, providers: PROVIDER_LABELS, categoryHints: FAILURE_CATEGORY_HINTS,
        });
      }
      if (await chatController.handle(req, res, url, method)) return;
      if (method === 'POST' && url.pathname === '/api/active') {
        const body = await readJson(req);
        if (jobBusy()) return send(res, 409, { error: 'A run is in progress. Wait for it to finish or stop it before switching profiles.' });
        await switchActive(typeof body.name === 'string' ? body.name : undefined);
        return send(res, 200, { active: (await store.getActive()) ?? null });
      }
      if (method === 'POST' && url.pathname === '/api/profiles') {
        const name = await saveSettings(async () => {
          const body = await readJson(req);
          const target = String(body.name ?? '');
          if (typeof body.copyFrom === 'string' && body.copyFrom) await store.duplicate(body.copyFrom, target);
          else await store.write(target, body.entries ?? [], 'create');
          return target;
        });
        return send(res, 201, { name });
      }
      const m = /^\/api\/profiles\/([^/]+)(\/check|\/devops-login|\/session-login|\/d365-data-login)?$/.exec(url.pathname);
      if (m) {
        const name = decodeURIComponent(m[1]);
        if (method !== 'GET' && jobBusy()) return send(res, 409, { error: 'Wait for the current job before changing environments.' });
        if (m[2] === '/check' && method === 'POST') return send(res, 200, await checkProfile(name));
        if (m[2] === '/session-login' && method === 'POST') return send(res, 200, await sessionLogin(name));
        // Opens the Microsoft sign-in in the browser and waits for it (up to 5 minutes), then checks the project.
        if (m[2] === '/devops-login' && method === 'POST') return send(res, 200, await runProfileCommand('devops-login', 300_000, store, name, cliPath, await commandEnv(name)));
        if (m[2] === '/d365-data-login' && method === 'POST') {
          const result = await runProfileCommand('d365-data-login', 360_000, store, name, cliPath, await commandEnv(name));
          await protectAgain();
          return send(res, 200, result);
        }
        if (!m[2] && method === 'GET') return send(res, 200, { name, id: await store.idOf(name), entries: await store.read(name) });
        if (!m[2] && method === 'PUT') {
          const { cleared } = await saveSettings(async () => store.write(name, (await readJson(req)).entries, 'replace'));
          return send(res, 200, { name, cleared });
        }
        if (!m[2] && method === 'PATCH') {
          const to = await saveSettings(async () => {
            const target = String((await readJson(req)).name ?? '');
            await store.rename(name, target);
            return target;
          });
          return send(res, 200, { name: to });
        }
        if (!m[2] && method === 'DELETE') {
          await saveSettings(() => store.delete(name));
          return send(res, 200, { deleted: name });
        }
      }
      if (url.pathname === '/api/ai') {
        if (method === 'GET') return send(res, 200, { entries: await ai.read() });
        if (method === 'PUT') {
          if (jobBusy()) return send(res, 409, { error: 'Wait for the current run before changing the AI connection.' });
          await saveSettings(async () => ai.write((await readJson(req)).entries));
          return send(res, 200, { saved: true });
        }
      }
      if (method === 'POST' && url.pathname === '/api/ai/check') {
        const cfg = await modelConfig();
        const secrets = Object.entries(cfg).filter(([key, value]) => isSecretKey(key) && typeof value === 'string' && value.length >= 4).map(([, value]) => String(value));
        return send(res, 200, await checkModelEndpoint(cfg, secrets, opts.modelProvider));
      }
      if (method === 'POST' && url.pathname === '/api/ai/models') {
        const body = await readJson(req).catch(() => ({}) as Record<string, unknown>);
        let cfg: AppConfig;
        try {
          const entries = aiEntriesForConfig(body.entries, await ai.read(true).catch(() => [] as ProfileEntry[]));
          cfg = parseConfig({ ...Object.fromEntries(entries.map((e) => [e.key, e.value])), ...childEnv() });
          if (cfg.ANTHROPIC_BASE_URL && !isAllowedApiUrl(cfg.ANTHROPIC_BASE_URL))
            return send(res, 400, { reachable: false, authorized: false, models: [], detail: 'The API URL must be HTTPS, or plain HTTP on this machine.' });
        } catch (e) {
          return send(res, 400, { reachable: false, authorized: false, models: [], detail: (e as Error).message.split('\n')[0].slice(0, 300) });
        }
        return send(res, 200, await (opts.modelLister ?? defaultModelLister)(cfg));
      }
      if (method === 'POST' && url.pathname === '/api/devops/sync') {
        const body = await readJson(req);
        if (typeof body.profileId !== 'string' || !body.profileId) throw new ProfileError('Choose an environment first.');
        if (jobBusy()) return send(res, 409, { error: 'Wait for the current operation to finish.' });
        syncing = true;
        try {
          const client = new AzureDevOpsClient(await activeConfig(body.profileId));
          return send(res, 200, await sync.handle(client, body));
        } catch (e) {
          if (e instanceof ProfileError || e instanceof TestCaseFileError) throw e;
          const message = (e as Error).message;
          if (/Azure DevOps (401|403)|refused/.test(message)) return send(res, 403, { error: 'Check your Azure sign-in and Work Items and Test Management permissions.' });
          return send(res, 409, { error: message.startsWith('Azure DevOps ') ? 'Azure rejected the request. Check the case and suite before trying again.' : message.split('\n')[0].slice(0, 250) });
        } finally { syncing = false; }
      }
      if (method === 'GET' && url.pathname === '/api/cases') return send(res, 200, await casesFor(url));
      const dp = /^\/api\/devops\/plans(?:\/([^/]+)\/suites)?$/.exec(url.pathname);
      if (method === 'GET' && dp) {
        const result = await devopsListing(dp[1]);
        return send(res, result.status, result.body);
      }
      if (method === 'POST' && url.pathname === '/api/run') {
        const result = await startRun(await readJson(req));
        return send(res, result.busy ? 409 : result.status ?? (result.error ? 400 : 200), result);
      }
      if (method === 'POST' && url.pathname === '/api/run/stop') {
        const { id } = await readJson(req);
        if (id !== undefined && id !== run?.id) return send(res, 409, { error: 'The job you wanted to stop has already ended.' });
        return send(res, 200, { stopped: stopRun() });
      }
      if (method === 'GET' && url.pathname === '/api/run') {
        const since = url.searchParams.has('since') ? intParam(url, 'since', 0, Number.MAX_SAFE_INTEGER) : undefined;
        const sameRun = !url.searchParams.has('id') || url.searchParams.get('id') === String(run?.id);
        return send(res, 200, run ? runForPage(run, sameRun ? since : undefined) : null);
      }
      if (method === 'GET' && url.pathname === '/api/run/events') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive' });
        res.write(': connected\n\n');
        listeners.add(res);
        const ping = setInterval(() => res.write(': ping\n\n'), 15000);
        req.on('close', () => {
          clearInterval(ping);
          listeners.delete(res);
        });
        return;
      }
      if (method === 'GET' && url.pathname === '/api/results') {
        const raw = await reportFile('results.json', url.searchParams.get('run'));
        return raw ? send(res, 200, raw, { 'Content-Type': 'application/json; charset=utf-8' }) : send(res, 200, null);
      }
      if (method === 'GET' && url.pathname === '/report') {
        const html = await reportFile('report.html', url.searchParams.get('run'));
        return html ? send(res, 200, html, { 'Content-Security-Policy': REPORT_POLICY }) : send(res, 404, { error: 'No report yet. Run some tests first.' });
      }
      const dl = /^\/download\/([\w.-]+)$/.exec(url.pathname);
      if (method === 'GET' && dl && (REPORT_FILES as readonly string[]).includes(dl[1])) {
        const runId = url.searchParams.get('run');
        const body = await reportFile(dl[1] as ReportFile, runId);
        if (body === undefined) return send(res, 404, { error: 'No such report.' });
        const type = dl[1].endsWith('.html') ? 'text/html' : dl[1].endsWith('.xml') ? 'application/xml' : 'application/json';
        res.writeHead(200, {
          'Content-Type': `${type}; charset=utf-8`,
          'Content-Disposition': `attachment; filename="${runId ?? 'latest'}-${dl[1]}"`,
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
          'Content-Security-Policy': REPORT_POLICY,
        });
        return void res.end(body);
      }
      if (method === 'GET' && url.pathname === '/api/history') return send(res, 200, await history.list());
      const ch = /^\/api\/cases\/([^/]+)\/history$/.exec(url.pathname);
      if (ch && method === 'GET') {
        // The environment defaults to the active one; `profileId` picks another. Older runs saved only the profile's name.
        const asked = url.searchParams.get('profileId');
        let named: string | null | undefined = asked ? undefined : await store.getActive();
        if (asked) for (const p of await store.list()) if ((await store.idOf(p.name)) === asked) named = p.name;
        const owner = { id: asked ?? (named ? await store.idOf(named) : null), name: named ?? null };
        const row = Number(url.searchParams.get('row') ?? 1);
        if (!Number.isInteger(row) || row < 1) return send(res, 400, { error: 'row must be a whole number from 1.' });
        const point = url.searchParams.get('testPointId');
        const company = url.searchParams.get('company');
        if (point !== null && !/^\d+$/.test(point)) return send(res, 400, { error: 'testPointId must be a number.' });
        const ctx = { caseId: decodeURIComponent(ch[1]), row, ...(point ? { testPointId: Number(point) } : {}), ...(company ? { company } : {}) };
        return send(res, 200, { outcomes: await history.outcomesOf(ctx, owner, 20) });
      }
      const hx = /^\/api\/history\/([\w-]+)\/(rerun|compare)$/.exec(url.pathname);
      if (hx && hx[2] === 'rerun' && method === 'POST') {
        const result = await rerunFailed(hx[1], await readJson(req));
        return send(res, result.busy ? 409 : result.status ?? (result.error ? (result.error === 'No such run.' ? 404 : 400) : 200), result);
      }
      if (hx && hx[2] === 'compare' && method === 'GET') {
        const result = await compareRun(hx[1], url.searchParams.get('with'));
        return send(res, result.status, result.comparison ?? { error: result.error });
      }
      const hm = /^\/api\/history\/([\w-]+)(\/upload|\/parameters)?$/.exec(url.pathname);
      if (hm) {
        if (hm[2] && method === 'POST') {
          const body = await readJson(req);
          const result = hm[2] === '/parameters' ? await startSaveParameters(hm[1], body) : await startUpload(hm[1], body);
          return send(res, result.busy ? 409 : result.status ?? (result.error ? (result.error === 'That run has no results to upload.' ? 404 : 400) : 200), result);
        }
        const meta = await history.meta(hm[1]);
        if (!meta) return send(res, 404, { error: 'No such run.' });
        if (!hm[2] && method === 'GET') {
          const raw = await reportFile('results.json', meta.id);
          const rows: TestResult[] = raw ? JSON.parse(raw) : [];
          const { resolved: source, devops } = savedRunSource(meta);
          return send(res, 200, {
            uploadBlock: source?.source === 'devops' && rows.some(r => !r.testPointId)
              ? 'This run has a case without an Azure test point. Review its suite configurations before running again.' : undefined,
            rows, source, publishBlock: publicationBlock(rows, meta.args?.includes('--dry-run') ? 'dry-run' : meta.mode, meta.status),
            rerun: source ? rerunSelection(rows) : undefined,
            suggestions: devops && meta.mode !== 'dry-run' ? parameterSuggestions(rows) : [],
            caseHistory: await history.caseHistory(meta.id),
          });
        }
        if (!hm[2] && method === 'DELETE' && jobBusy()) return send(res, 409, { error: 'Wait for the current job before deleting history.' });
        if (!hm[2] && method === 'DELETE') return send(res, 200, { deleted: await history.delete(hm[1]) });
      }
      if (url.pathname === '/api/testcases') {
        if (method !== 'GET' && syncing) return send(res, 409, { error: 'Wait for the case sync to finish.' });
        const dir = url.searchParams.get('dir') ?? '';
        const file = url.searchParams.get('file') ?? '';
        if (method === 'GET') return send(res, 200, file ? await caseFiles.read(dir, file) : await caseFiles.list(dir));
        if (method === 'PUT') {
          const body = await readJson(req);
          return send(res, 200, await caseFiles.save(dir, body.testCase, file || undefined));
        }
        if (method === 'DELETE' && file) {
          // Links go first: if this fails the case is still there and still linked, never a file without its link cleared.
          await sync.forget(dir, file, await profileIds());
          await caseFiles.delete(dir, file);
          return send(res, 200, { deleted: file });
        }
      }
      return send(res, 404, { error: 'Not found.' });
    } catch (e) {
      if (e instanceof ProfileError || e instanceof TestCaseFileError) return send(res, e.status, { error: e.message });
      console.error(`[ui] ${(e as Error).message}`);
      return send(res, 500, { error: 'Something went wrong. See the terminal window for details.' });
    }
  };

  // One request per connection. Node closes an idle keep-alive socket after 5 seconds, but Safari keeps reusing it
  // longer and does not retry a PUT or POST that hits the closed socket: the save fails with "Load failed".
  // On the loopback address a fresh connection per request costs nothing.
  const server = createServer((req, res) => {
    res.setHeader('Connection', 'close');
    void handler(req, res);
  });
  // Try the preferred port and the few after it, so a second copy or another program on 4365 does not block the UI.
  const first = port;
  for (;;) {
    try {
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, host, () => {
          server.off('error', reject);
          resolve();
        });
      });
      break;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EADDRINUSE' || first === 0 || port >= first + 20) throw e;
      port++;
    }
  }
  port = (server.address() as AddressInfo).port;
  const url = `http://127.0.0.1:${port}/`;
  await mkdir(opts.home, { recursive: true, mode: 0o700 });
  await writeFile(tokenFile(opts.home), token, { mode: 0o600 });
  await writeFile(serverFile(opts.home), JSON.stringify({ port, pid: process.pid }), { mode: 0o600 });
  return {
    server,
    port,
    token,
    url,
    openUrl: `${url}#token=${token}`,
    toolToken,
    close: async () => {
      // A run in progress gets SIGTERM and time to mark its case interrupted and write its partial reports
      // (the child is force-killed after 20 s), so quitting the app does not leave a run without a history entry.
      const pending = run && !run.settled ? run : undefined;
      stopRun();
      chatController.close();
      if (pending) await waitToSettle(pending, 25_000);
      for (const l of listeners) l.end();
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      history.close();
    },
  };
}

/**
 * If a UI from an earlier launch is still running, returns its address so a new start can reuse it. Another program can
 * be on the port by now, so it must prove it knows the token before the address with the token in it is opened.
 */
export async function findRunningUi(home: string): Promise<string | undefined> {
  try {
    const token = (await readFile(tokenFile(home), 'utf8')).trim();
    const { port } = JSON.parse(await readFile(serverFile(home), 'utf8')) as { port: number };
    if (!token || !Number.isInteger(port)) return undefined;
    const challenge = randomBytes(32).toString('hex');
    const res = await fetch(`http://127.0.0.1:${port}/api/health?challenge=${challenge}`, { signal: AbortSignal.timeout(1500), redirect: 'error' });
    const { proof, uiAuth } = (await res.json()) as { proof?: unknown; uiAuth?: unknown };
    if (!res.ok || typeof proof !== 'string' || !same(proof, healthProof(token, challenge, port))) return undefined;
    if (uiAuth === 'fragment') return `http://127.0.0.1:${port}/#token=${token}`;
  } catch {
    return undefined;
  }
  // A verified older server only accepts a query-string credential. Never send one or start a competing server.
  throw new ProfileError('An older settings app is running. Close it and run the ui command again to sign in securely.');
}

export const webAssetsPresent = (): boolean => existsSync(join(WEB_DIR, 'index.html'));
