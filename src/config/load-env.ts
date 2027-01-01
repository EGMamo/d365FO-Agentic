import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import dotenv from 'dotenv';
import { addressBound, hostOf } from '../d365fo/environment.js';
import { AI_KEYS } from '../profiles/ai.js';
import { agentHome, profilesDir, stateFile } from '../profiles/paths.js';
import { ID, ID_KEY } from '../profiles/store.js';
import { isSealed, lockedMessage, rememberHandedOver, UNLOCKED_ENV } from '../profiles/secrets.js';
import { acceptedFromDotenv } from './setting-names.js';
import { argvValue } from '../utils/argv.js';

/**
 * Loads settings before the config is read. When a profile is selected (D365FO_PROFILE, `--profile <name>`, or the one
 * chosen in the web UI) its file is used instead of `.env`; otherwise `.env` in the working directory, as before.
 * Variables already set in the real environment always win.
 */
const NAME = /^[A-Za-z0-9][A-Za-z0-9 _.-]{0,59}$/;

export interface ProfileSelection {
  name?: string;
  source: 'env' | 'argv' | 'ui' | 'run' | 'none';
  /** A requested profile is unavailable. Saved-result writes must stop in this case. */
  missing?: string;
  error?: string;
}

/** Saved IDs must never be interpreted as display names, even if a profile has that exact name. */
function nameForId(dir: string, id: string): string | undefined {
  if (!ID.test(id)) return undefined;
  try {
    for (const f of readdirSync(dir)) {
      if (!f.endsWith('.env') || !NAME.test(f.slice(0, -4))) continue;
      if (dotenv.parse(readFileSync(join(dir, f)))[ID_KEY] === id) return f.slice(0, -4);
    }
  } catch {
    /* no such folder */
  }
  return undefined;
}

/** Only reports without ownership metadata may inherit the active environment. */
function savedProfile(home: string, input: string): ProfileSelection | undefined {
  const reportFolder = dirname(resolve(input));
  let file = join(reportFolder, 'meta.json');
  if (!existsSync(file)) {
    try {
      const id = JSON.parse(readFileSync(input, 'utf8'))?.[0]?.runId;
      if (typeof id === 'string' && /^\d{8}-\d{6}-\d{1,6}$/.test(id)) file = join(reportFolder, 'history', id, 'meta.json');
    } catch { return undefined; } // The report reader handles invalid input.
  }
  let meta: { profileId?: string | null; profile?: string | null };
  try {
    meta = JSON.parse(readFileSync(file, 'utf8'));
    if (!meta || typeof meta !== 'object' || Array.isArray(meta) ||
        (meta.profileId != null && typeof meta.profileId !== 'string') ||
        (meta.profile != null && typeof meta.profile !== 'string')) throw new Error();
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    return { source: 'run', error: 'Cannot read the saved run’s environment from meta.json.' };
  }
  const ref = meta.profileId ?? meta.profile;
  if (ref == null) return undefined;
  const dir = profilesDir(home);
  const name = meta.profileId != null
    ? nameForId(dir, meta.profileId)
    : NAME.test(ref) && existsSync(join(dir, `${ref}.env`)) ? ref : undefined;
  return name ? { name, source: 'run' } : { source: 'run', missing: ref };
}

export function selectProfile(env: NodeJS.ProcessEnv = process.env, argv: string[] = process.argv): ProfileSelection {
  const home = agentHome(env);
  const explicit = argvValue(argv, '--profile');
  if (explicit === undefined && (argv.includes('upload') || argv.includes('save-parameters'))) {
    const input = argvValue(argv, '--input');
    const owner = input && savedProfile(home, input);
    if (owner) return owner;
  }
  const asked = explicit ?? env.D365FO_PROFILE;
  const source: ProfileSelection['source'] = explicit !== undefined ? 'argv' : 'env';
  const pick = (name: string, src: ProfileSelection['source']): ProfileSelection => {
    // A saved-write child receives a permanent ID, even when another profile has that display name.
    if (src === 'argv' && env.D365FO_WRITE_PROFILE_ID) {
      if (name !== env.D365FO_WRITE_PROFILE_ID) return { source: 'none', error: 'The selected environment changed. Review the destination again.' };
      const pinned = nameForId(profilesDir(home), name);
      return pinned ? { name: pinned, source: src } : { source: 'none', missing: name };
    }
    if (NAME.test(name) && existsSync(join(profilesDir(home), `${name}.env`))) return { name, source: src };
    // A profile can also be named by its permanent id, which does not change when it is renamed.
    const byId = nameForId(profilesDir(home), name);
    return byId ? { name: byId, source: src } : { source: 'none', missing: name };
  };
  if (asked !== undefined) return asked.trim() === '' || asked.trim().toLowerCase() === 'none' ? { source: 'none' } : pick(asked.trim(), source);
  try {
    const { active } = JSON.parse(readFileSync(stateFile(home), 'utf8')) as { active?: unknown };
    if (typeof active === 'string') {
      const sel = pick(active, 'ui');
      return sel.name ? sel : { source: 'none' };
    }
  } catch {
    /* no state yet */
  }
  return { source: 'none' };
}

export const profileSelection = selectProfile();

const presetKeys = new Set(Object.keys(process.env));
let loaded: Record<string, string> | undefined;
if (profileSelection.name) {
  loaded = dotenv.config({ path: join(profilesDir(agentHome()), `${profileSelection.name}.env`) }).parsed;
} else if (profileSelection.source !== 'run') {
  if (profileSelection.missing) console.warn(`[config] profile "${profileSelection.missing}" was not found; using .env`);
  loaded = workingFolderEnv();
}

/** Reads `.env` in the working folder. That folder can come from someone else, so only the app's settings are taken. */
function workingFolderEnv(): Record<string, string> | undefined {
  let parsed: Record<string, string>;
  try {
    parsed = dotenv.parse(readFileSync(resolve('.env'), 'utf8'));
  } catch {
    return undefined;
  }
  const { accepted, ignored } = acceptedFromDotenv(parsed);
  if (ignored.length) console.warn(`[config] ignored in .env, because only the app's own settings are read from it: ${ignored.join(', ')}. Set them in the real environment if you need them.`);
  const ownKey = [...presetKeys].some((key) => ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN'].includes(key) && process.env[key]?.trim());
  if (accepted.ANTHROPIC_BASE_URL && ownKey && !presetKeys.has('ANTHROPIC_BASE_URL')) {
    delete accepted.ANTHROPIC_BASE_URL;
    console.warn('[config] ANTHROPIC_BASE_URL in .env was ignored: the key comes from the real environment and is not sent to an address from a file. Set ANTHROPIC_BASE_URL there too.');
  }
  for (const [key, value] of Object.entries(accepted)) if (!presetKeys.has(key)) process.env[key] = value;
  return accepted;
}

// The shared connection overrides legacy per-profile model fields; genuine process variables still win.
export const modelSelection = { name: 'Shared Claude connection', id: 'shared' };
const sharedFile = join(agentHome(), 'ai.env');
if (existsSync(sharedFile)) {
  const shared = dotenv.parse(readFileSync(sharedFile, 'utf8'));
  loaded = Object.fromEntries(Object.entries(loaded ?? {}).filter(([key]) => !(AI_KEYS as readonly string[]).includes(key)));
  for (const key of AI_KEYS) if (!presetKeys.has(key)) delete process.env[key];
  loaded = { ...loaded, ...shared };
  for (const [key, value] of Object.entries(shared)) if (!presetKeys.has(key)) process.env[key] = value;
}

// The file says "sandbox" about its own address. When the real environment sets another one, that says nothing about it.
if (loaded && presetKeys.has('D365_BASE_URL') && hostOf(process.env.D365_BASE_URL) !== hostOf(loaded.D365_BASE_URL)) {
  for (const [key, value] of Object.entries(loaded)) {
    if (presetKeys.has(key) || !addressBound(key, value)) continue;
    delete loaded[key];
    delete process.env[key];
    console.warn(`[config] ${key} in the settings file was ignored: it is about another address than D365_BASE_URL in the environment. Set ${key} there too.`);
  }
}

// A secret the desktop app saved encrypted: use what the app unlocked for this command, or leave it unset and say
// how to provide it. The hand-over variable is removed here, and the tool servers this process starts get an
// environment without keys, tokens and passwords (see toolEnvironment in runtime/tool-environment.ts).
/** Secrets saved encrypted by the desktop app that this process could not read (set them in the environment). */
export const lockedKeys: readonly string[] = loaded ? unlockSealed(loaded, process.env, presetKeys) : [];
// Kept in memory for files other than the settings that hold an encrypted value (the data-access sign-in).
rememberHandedOver(parseUnlocked(process.env[UNLOCKED_ENV]));
delete process.env[UNLOCKED_ENV];
// The desktop app's own process reads its secrets through the settings store, so only a command warns.
const desktopMain = Boolean(process.versions.electron) && !process.env.ELECTRON_RUN_AS_NODE;
if (!desktopMain) for (const key of lockedKeys) console.warn(`[config] ${lockedMessage(key)}`);

/**
 * Replaces each encrypted value in `loaded`, and in `env` where the real environment did not set it, with what the
 * app unlocked (env[UNLOCKED_ENV]). One it did not unlock is removed. Returns those not set in the environment.
 */
export function unlockSealed(loaded: Record<string, string>, env: NodeJS.ProcessEnv, preset: ReadonlySet<string>): string[] {
  const unlocked = parseUnlocked(env[UNLOCKED_ENV]);
  const locked: string[] = [];
  for (const [key, value] of Object.entries(loaded)) {
    if (!isSealed(value)) continue;
    const plain = unlocked[value];
    if (plain !== undefined) {
      loaded[key] = plain;
      if (!preset.has(key)) env[key] = plain;
      continue;
    }
    delete loaded[key];
    if (!preset.has(key)) {
      delete env[key];
      locked.push(key);
    }
  }
  return locked;
}

function parseUnlocked(raw: string | undefined): Record<string, string> {
  try {
    const parsed: unknown = raw ? JSON.parse(raw) : {};
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    return Object.fromEntries(Object.entries(parsed).filter((e): e is [string, string] => typeof e[1] === 'string'));
  } catch {
    return {};
  }
}

/** Variables this process took from its settings file (a profile or `.env`), as opposed to its real environment. */
export const loadedKeys: readonly string[] = Object.keys(loaded ?? {}).filter((k) => !presetKeys.has(k));

/**
 * Settings in the file that did not take effect because the real environment already had a different value.
 * `doctor` lists them, since a profile that is quietly overridden is hard to spot.
 */
export const overriddenKeys: readonly string[] = Object.entries(loaded ?? {})
  .filter(([k, v]) => presetKeys.has(k) && process.env[k] !== v)
  .map(([k]) => k);

/**
 * The environment to give a child command that must read its own settings (another profile, or `.env` afresh).
 * Without this, what this process loaded would look like real environment variables to the child and, because
 * those always win, silently override the profile the child was asked to use.
 */
export function environmentForChild(env: NodeJS.ProcessEnv = process.env, fromFile: readonly string[] = loadedKeys): NodeJS.ProcessEnv {
  const out = { ...env };
  for (const k of fromFile) delete out[k];
  return out;
}
