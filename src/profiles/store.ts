import { randomBytes } from 'node:crypto';
import { chmod, mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import dotenv from 'dotenv';
import { SECRET_NAME } from '../config/dotenv-check.js';
import { addressBound, hostOf } from '../d365fo/environment.js';
import { ProfileError } from './errors.js';
import { profilesDir, stateFile } from './paths.js';
import { isSealed, SecretBox } from './secrets.js';

/** Sent in place of a secret so it never leaves the machine's disk through the UI; sending it back keeps the stored value. */
export const MASK = '••••••••';

const NAME = /^[A-Za-z0-9][A-Za-z0-9 _.-]{0,59}$/;
/** Stored in the profile file; never shown or edited in the UI. It does not change when the profile is renamed. */
export const ID_KEY = 'PROFILE_ID';
export const ID = /^[a-z0-9]{8,32}$/;
export const newId = (): string => randomBytes(5).toString('hex');
const KEY = /^[A-Za-z_][A-Za-z0-9_]{0,99}$/;
const MAX_ENTRIES = 200;
const MAX_VALUE = 4096;

export { ProfileError } from './errors.js';

export interface ProfileEntry {
  key: string;
  value: string;
}

export interface ProfileSummary {
  name: string;
  updatedAt: string;
  active: boolean;
}

export const isSecretKey = (key: string): boolean => SECRET_NAME.test(key);

export function validateName(name: unknown): string {
  if (typeof name !== 'string' || !NAME.test(name) || /[. ]$/.test(name)) {
    throw new ProfileError('Profile names use letters, digits, spaces, dots, dashes and underscores (up to 60 characters).');
  }
  return name;
}

/** Quotes a value so the .env parser reads back exactly what was typed (a "#" or spaces would otherwise be cut off). */
export function formatValue(value: string): string {
  if (value === '') return '';
  if (!/[\s#'"`\\$]/.test(value)) return value;
  if (!value.includes("'")) return `'${value}'`;
  if (!value.includes('"') && !value.includes('\\')) return `"${value}"`;
  if (!value.includes('`')) return `\`${value}\``;
  throw new ProfileError('A value cannot contain all of the quote characters \' " and `.');
}

export function serialize(entries: ProfileEntry[]): string {
  const lines = ['# d365fo-agent profile. Managed by the web UI; edits made by hand are kept.'];
  for (const e of entries) lines.push(`${e.key}=${formatValue(e.value)}`);
  return `${lines.join('\n')}\n`;
}

export function checkEntries(entries: unknown): ProfileEntry[] {
  if (!Array.isArray(entries)) throw new ProfileError('`entries` must be a list of { key, value }.');
  if (entries.length > MAX_ENTRIES) throw new ProfileError(`At most ${MAX_ENTRIES} variables per profile.`);
  const seen = new Set<string>();
  return entries.map((raw) => {
    const e = raw as Partial<ProfileEntry>;
    const key = typeof e?.key === 'string' ? e.key.trim() : '';
    const value = typeof e?.value === 'string' ? e.value : '';
    if (!KEY.test(key)) throw new ProfileError(`"${key}" is not a valid variable name (letters, digits and underscores).`);
    if (seen.has(key)) throw new ProfileError(`${key} appears twice.`);
    if (/[\r\n]/.test(value)) throw new ProfileError(`${key}: values must be a single line.`);
    if (value.length > MAX_VALUE) throw new ProfileError(`${key}: value is too long.`);
    seen.add(key);
    return { key, value };
  });
}

/** The address each saved secret is sent to, and where that is when none is set. */
const SENT_TO: Record<string, { address: string; standard?: string }> = {
  ANTHROPIC_API_KEY: { address: 'ANTHROPIC_BASE_URL', standard: 'https://api.anthropic.com' },
  ANTHROPIC_AUTH_TOKEN: { address: 'ANTHROPIC_BASE_URL', standard: 'https://api.anthropic.com' },
  AZDO_PAT: { address: 'AZDO_ORG_URL' },
};

function originOf(address: string | undefined): string | undefined {
  const value = address?.trim();
  if (!value) return undefined;
  try {
    return new URL(value).origin;
  } catch {
    return value;
  }
}

/**
 * Puts the saved value back for each secret that came back as MASK. One whose address moved to another server is
 * refused: whoever changes where a secret is sent has to know it.
 */
export function keepSaved(entries: ProfileEntry[], saved: ReadonlyMap<string, string>): ProfileEntry[] {
  const next = new Map(entries.map((e) => [e.key, e.value]));
  return entries.map((e) => {
    if (e.value !== MASK || !isSecretKey(e.key)) return e;
    const value = saved.get(e.key) ?? '';
    const sent = SENT_TO[e.key];
    if (value && sent && (originOf(saved.get(sent.address)) ?? sent.standard) !== (originOf(next.get(sent.address)) ?? sent.standard)) {
      throw new ProfileError(`Enter ${e.key} again: its address changed, and a saved secret is not sent to a new one.`);
    }
    return { key: e.key, value };
  });
}

export class ProfileStore {
  /** `secrets` encrypts saved secrets where the computer can protect them (the desktop app); see SecretBox. */
  constructor(
    readonly home: string,
    readonly secrets: SecretBox = new SecretBox(),
  ) {}

  private dir = (): string => profilesDir(this.home);

  /** Path of a profile's .env file (the name is validated, so it cannot point outside the profiles folder). */
  fileFor(name: string): string {
    return join(this.dir(), `${validateName(name)}.env`);
  }

  private async names(): Promise<string[]> {
    try {
      return (await readdir(this.dir())).filter((f) => f.endsWith('.env')).map((f) => f.slice(0, -4)).filter((n) => NAME.test(n)).sort((a, b) => a.localeCompare(b));
    } catch {
      return [];
    }
  }

  async list(): Promise<ProfileSummary[]> {
    const active = await this.getActive();
    const out: ProfileSummary[] = [];
    for (const name of await this.names()) {
      const st = await stat(this.fileFor(name));
      out.push({ name, updatedAt: st.mtime.toISOString(), active: name === active });
    }
    return out;
  }

  /** The stored name that matches regardless of letter case (macOS and Windows file systems ignore it). */
  private async find(name: string): Promise<string | undefined> {
    const lower = name.toLowerCase();
    return (await this.names()).find((n) => n.toLowerCase() === lower);
  }

  /** A profile's stored name, given its name or its permanent id. */
  async resolve(ref: string): Promise<string | undefined> {
    const byName = NAME.test(ref) ? await this.find(ref) : undefined;
    return byName ?? this.nameForId(ref);
  }

  /** Saved runs are bound to the original profile, even if its old name has been reused. */
  async nameForId(ref: string): Promise<string | undefined> {
    if (!ID.test(ref)) return undefined;
    for (const name of await this.names()) {
      if ((await this.stored(name).catch(() => [])).some((e) => e.key === ID_KEY && e.value === ref)) return name;
    }
    return undefined;
  }

  async exists(name: string): Promise<boolean> {
    return (await this.find(validateName(name))) !== undefined;
  }

  /**
   * Values of a profile, with secrets masked unless `reveal` is set (used only by the agent itself, never the UI).
   * Revealed secrets are decrypted; one that cannot be read here throws a ProfileError that says what to do.
   */
  async read(name: string, reveal = false): Promise<ProfileEntry[]> {
    const entries = (await this.stored(name)).filter((e) => reveal || e.key !== ID_KEY);
    if (!reveal) return entries.map((e) => (isSecretKey(e.key) && e.value ? { key: e.key, value: MASK } : e));
    return Promise.all(entries.map(async (e) => (isSecretKey(e.key) ? { key: e.key, value: await this.secrets.open(e.key, e.value) } : e)));
  }

  /** A profile's entries as saved, secrets still encrypted. */
  private async stored(name: string): Promise<ProfileEntry[]> {
    validateName(name);
    const stored = await this.find(name);
    if (!stored) throw new ProfileError(`No profile named "${name}".`, 404);
    return this.parseOrdered(await readFile(this.fileFor(stored), 'utf8'));
  }

  /** The encrypted values a profile's file holds, for handing a command only its own (see SecretBox.unlocked). */
  async sealedValues(name: string): Promise<string[]> {
    return (await this.stored(name)).map((e) => e.value).filter(isSealed);
  }

  /** Entries ready to save: each secret encrypted where the computer can protect it. */
  private async sealed(entries: ProfileEntry[]): Promise<ProfileEntry[]> {
    return Promise.all(entries.map(async (e) => (isSecretKey(e.key) ? { key: e.key, value: await this.secrets.seal(e.value) } : e)));
  }

  /**
   * Encrypts the secrets every profile still holds as plain text, and unlocks the encrypted ones so the commands the
   * app starts can be given them. Returns the problems, such as a secret saved for another Windows user.
   */
  async protectAll(): Promise<string[]> {
    const problems: string[] = [];
    for (const name of await this.names()) {
      const entries = await this.stored(name);
      for (const e of entries) {
        if (isSecretKey(e.key)) await this.secrets.open(e.key, e.value).catch((err: Error) => problems.push(`${name}: ${err.message}`));
      }
      if (this.secrets.protects && entries.some((e) => isSecretKey(e.key) && e.value && !isSealed(e.value))) {
        await this.save(name, await this.sealed(entries));
      }
    }
    return problems;
  }

  private async save(stored: string, entries: ProfileEntry[]): Promise<void> {
    await mkdir(this.dir(), { recursive: true, mode: 0o700 });
    const target = this.fileFor(stored);
    const tmp = `${target}.tmp`;
    await writeFile(tmp, serialize(entries), { mode: 0o600 });
    await rename(tmp, target);
    await chmod(target, 0o600).catch(() => undefined);
  }

  private parseOrdered(text: string): ProfileEntry[] {
    const parsed = dotenv.parse(text);
    const order: string[] = [];
    for (const line of text.split(/\r?\n/)) {
      const m = /^\s*(?:export\s+)?([A-Za-z_][\w]*)\s*=/.exec(line);
      if (m && !order.includes(m[1]) && m[1] in parsed) order.push(m[1]);
    }
    return order.map((key) => ({ key, value: parsed[key] }));
  }

  /**
   * Creates or replaces a profile. A secret sent back as MASK keeps the value already stored. When the F&O address
   * moves to another host, settings that were only confirmed for the old one are cleared; returns which.
   */
  async write(name: string, entries: unknown, mode: 'create' | 'replace'): Promise<{ cleared: string[] }> {
    validateName(name);
    const checked = checkEntries(entries);
    const existing = await this.find(name);
    if (mode === 'create' && existing) throw new ProfileError(`A profile named "${existing}" already exists.`, 409);
    if (mode === 'replace' && !existing) throw new ProfileError(`No profile named "${name}".`, 404);
    const stored = existing ?? name;
    const old = existing ? new Map((await this.stored(stored)).map((e) => [e.key, e.value])) : new Map<string, string>();
    const id = old.get(ID_KEY) && ID.test(old.get(ID_KEY)!) ? old.get(ID_KEY)! : newId();
    const oldHost = hostOf(old.get('D365_BASE_URL'));
    const moved = oldHost !== undefined && oldHost !== hostOf(checked.find((e) => e.key === 'D365_BASE_URL')?.value);
    const cleared = moved ? checked.filter((e) => addressBound(e.key, e.value) && e.value === old.get(e.key)).map((e) => e.key) : [];
    const final = [
      ...keepSaved(checked, old).filter((e) => e.key !== ID_KEY && !cleared.includes(e.key)),
      { key: ID_KEY, value: id },
    ];
    await this.save(stored, await this.sealed(final));
    return { cleared };
  }

  /**
   * The sign-in files the app keeps for a profile: its data-access sign-in, its saved session, and the session it was
   * copied with. Leaves out one another profile uses, and a session file kept outside the app's folder.
   */
  private async ownSignInFiles(stored: string): Promise<string[]> {
    const sessions = join(this.home, 'sessions');
    const read = async (name: string) => {
      const map = new Map((await this.stored(name).catch(() => [])).map((e) => [e.key, e.value]));
      const id = map.get(ID_KEY);
      const session = map.get('D365_STORAGE_STATE')?.trim();
      return { id: id && ID.test(id) ? id : undefined, session: session ? resolve(session) : undefined };
    };
    const own = await read(stored);
    const others = await Promise.all((await this.names()).filter((n) => n !== stored).map(read));
    const inUse = new Set(others.flatMap((o) => [...(o.session ? [o.session] : []), ...(o.id ? [resolve(sessions, `${o.id}.json`)] : [])]));
    const session = [
      ...(own.id ? [resolve(sessions, `${own.id}.json`)] : []),
      ...(own.session && dirname(own.session) === resolve(sessions) ? [own.session] : []),
    ].filter((file) => !inUse.has(file));
    return [...new Set([...session, ...(own.id ? [join(this.home, 'odata', `${own.id}.json`)] : [])])];
  }

  /** Deletes a profile and the sign-ins saved for it. */
  async delete(name: string): Promise<void> {
    const stored = await this.find(validateName(name));
    if (!stored) throw new ProfileError(`No profile named "${name}".`, 404);
    for (const file of await this.ownSignInFiles(stored)) await rm(file, { force: true });
    await rm(this.fileFor(stored));
    if ((await this.getActive()) === stored) await this.setActive(undefined);
  }

  async duplicate(from: string, to: string): Promise<void> {
    validateName(to);
    const stored = await this.find(validateName(from));
    if (!stored) throw new ProfileError(`No profile named "${from}".`, 404);
    if (await this.find(to)) throw new ProfileError(`A profile named "${to}" already exists.`, 409);
    const entries = (await this.stored(stored)).filter((e) => e.key !== ID_KEY);
    await mkdir(this.dir(), { recursive: true, mode: 0o700 });
    await writeFile(this.fileFor(to), serialize(await this.sealed([...entries, { key: ID_KEY, value: newId() }])), { mode: 0o600 });
  }

  /** The profile's permanent id, added to older profiles on first use. */
  async idOf(name: string): Promise<string> {
    const stored = await this.find(validateName(name));
    if (!stored) throw new ProfileError(`No profile named "${name}".`, 404);
    const entries = await this.stored(stored);
    const id = entries.find((e) => e.key === ID_KEY)?.value;
    if (id && ID.test(id)) return id;
    const fresh = newId();
    const target = this.fileFor(stored);
    await writeFile(target, serialize([...entries.filter((e) => e.key !== ID_KEY), { key: ID_KEY, value: fresh }]), { mode: 0o600 });
    return fresh;
  }

  /** Gives a profile a new display name. Its id, and so its report folder, stay the same. */
  async rename(from: string, to: string): Promise<void> {
    validateName(to);
    const stored = await this.find(validateName(from));
    if (!stored) throw new ProfileError(`No profile named "${from}".`, 404);
    const clash = await this.find(to);
    if (clash && clash !== stored) throw new ProfileError(`A profile named "${clash}" already exists.`, 409);
    await this.idOf(stored);
    const wasActive = (await this.getActive()) === stored;
    if (stored !== to) {
      const tmp = `${this.fileFor(stored)}.rename`;
      await rename(this.fileFor(stored), tmp);
      await rename(tmp, this.fileFor(to));
    }
    if (wasActive) await this.setActive(to);
  }

  async getActive(): Promise<string | undefined> {
    try {
      const { active } = JSON.parse(await readFile(stateFile(this.home), 'utf8')) as { active?: unknown };
      return typeof active === 'string' && NAME.test(active) ? ((await this.find(active)) ?? undefined) : undefined;
    } catch {
      return undefined;
    }
  }

  async setActive(name: string | undefined): Promise<void> {
    let stored: string | undefined;
    if (name !== undefined) {
      stored = await this.find(validateName(name));
      if (!stored) throw new ProfileError(`No profile named "${name}".`, 404);
    }
    await mkdir(this.home, { recursive: true, mode: 0o700 });
    let state: Record<string, unknown> = {};
    try {
      state = JSON.parse(await readFile(stateFile(this.home), 'utf8')) as Record<string, unknown>;
    } catch {
      /* no state yet */
    }
    await writeFile(stateFile(this.home), JSON.stringify({ ...state, active: stored ?? null }), { mode: 0o600 });
  }
}
