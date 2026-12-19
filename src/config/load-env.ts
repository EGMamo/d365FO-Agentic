import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import dotenv from 'dotenv';
import { AI_KEYS } from '../profiles/ai.js';
import { agentHome, profilesDir, stateFile } from '../profiles/paths.js';
import { ID, ID_KEY } from '../profiles/store.js';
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
  loaded = dotenv.config().parsed;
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
