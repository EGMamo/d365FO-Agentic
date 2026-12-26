import { chmod, copyFile, mkdir, readdir, readFile, rename, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import dotenv from 'dotenv';
import {
  checkEntries,
  ID,
  isSecretKey,
  keepSaved,
  MASK,
  ProfileError,
  ProfileStore,
  serialize,
  type ProfileEntry,
} from './store.js';
import { isSealed, SecretBox } from './secrets.js';
import { parsePrice } from '../llm/pricing.js';

export const DEFAULT_MODEL = 'claude-opus-5-5';
export const AI_KEYS = [
  'LLM_PROVIDER',
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
  'ANTHROPIC_BASE_URL',
  'LLM_API_FORMAT',
  'LLM_MODEL',
  'LLM_MAX_TOKENS',
  'LLM_PRICE',
] as const;
export const aiFile = (home: string): string => join(home, 'ai.env');

/**
 * A gateway address is HTTPS, except a local model server (Ollama, LM Studio, a local LiteLLM), which
 * serves plain HTTP on the loopback interface. Anything else over HTTP would send the token in the clear.
 */
export function isAllowedApiUrl(value: string): boolean {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.protocol === 'https:') return true;
  if (url.protocol !== 'http:') return false;
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  return host === 'localhost' || host === '::1' || /^127(?:\.\d{1,3}){3}$/.test(host);
}

/** One connection shared by app-owned Chat and every test run. Legacy files are never deleted. */
export class AiSettings {
  /** `secrets` encrypts the key and token where the computer can protect them (the desktop app); see SecretBox. */
  constructor(
    readonly home: string,
    readonly secrets: SecretBox = new SecretBox(),
  ) {}

  /** The connection, with secrets masked unless `reveal` is set; revealed secrets are decrypted. */
  async read(reveal = false): Promise<ProfileEntry[]> {
    const entries = await this.stored();
    if (!reveal) return entries.map((e) => (isSecretKey(e.key) && e.value ? { key: e.key, value: MASK } : e));
    return Promise.all(entries.map(async (e) => (isSecretKey(e.key) ? { key: e.key, value: await this.secrets.open(e.key, e.value) } : e)));
  }

  /** The connection as saved, secrets still encrypted. */
  private async stored(): Promise<ProfileEntry[]> {
    if (!existsSync(aiFile(this.home))) return [];
    return Object.entries(dotenv.parse(await readFile(aiFile(this.home), 'utf8'))).map(([key, value]) => ({ key, value }));
  }

  /** The encrypted values of the connection, for handing them to a command (see SecretBox.unlocked). */
  async sealedValues(): Promise<string[]> {
    return (await this.stored()).map((e) => e.value).filter(isSealed);
  }

  /** Encrypts a key or token still saved as plain text, and unlocks the saved ones. Returns the problems. */
  async protectAll(): Promise<string[]> {
    const problems: string[] = [];
    const entries = await this.stored();
    for (const e of entries) {
      if (isSecretKey(e.key)) await this.secrets.open(e.key, e.value).catch((err: Error) => problems.push(`AI connection: ${err.message}`));
    }
    if (this.secrets.protects && entries.some((e) => isSecretKey(e.key) && e.value && !isSealed(e.value))) await this.save(entries);
    return problems;
  }

  private async save(entries: ProfileEntry[]): Promise<void> {
    const sealed = await Promise.all(entries.map(async (e) => (isSecretKey(e.key) ? { ...e, value: await this.secrets.seal(e.value) } : e)));
    await mkdir(this.home, { recursive: true, mode: 0o700 });
    const target = aiFile(this.home);
    await writeFile(`${target}.tmp`, serialize(sealed), { mode: 0o600 });
    await rename(`${target}.tmp`, target);
    await chmod(target, 0o600);
  }

  async write(entries: unknown): Promise<void> {
    const checked = checkEntries(entries);
    if (checked.some((e) => !(AI_KEYS as readonly string[]).includes(e.key)))
      throw new ProfileError('Only Claude connection settings belong here.');
    if (checked.some((e) => e.key === 'LLM_PROVIDER' && e.value && e.value !== 'anthropic'))
      throw new ProfileError('This release uses Claude. Your previous connections remain in the settings backup.');
    const old = new Map((await this.stored()).map((e) => [e.key, e.value]));
    const final = keepSaved(checked, old)
      .filter((e) => e.key !== 'LLM_PROVIDER' && !(['LLM_MODEL', 'LLM_MAX_TOKENS', 'LLM_API_FORMAT'].includes(e.key) && !e.value.trim()));
    const format = final.find((e) => e.key === 'LLM_API_FORMAT')?.value.trim().toLowerCase();
    if (format && !['anthropic', 'openai'].includes(format)) throw new ProfileError('Choose the Claude or the OpenAI-compatible API format.');
    try {
      parsePrice(final.find((e) => e.key === 'LLM_PRICE')?.value);
    } catch (e) {
      throw new ProfileError((e as Error).message);
    }
    const url = final.find((e) => e.key === 'ANTHROPIC_BASE_URL')?.value;
    if (format === 'openai' && !url?.trim()) throw new ProfileError('The OpenAI-compatible format needs the gateway API URL.');
    if (url && !isAllowedApiUrl(url)) {
      throw new ProfileError('The API URL must be an HTTPS address, or plain HTTP on this machine (localhost, 127.0.0.1 or [::1]) for a local model server.');
    }
    await this.save([{ key: 'LLM_PROVIDER', value: 'anthropic' }, ...final]);
  }

  /** Back up configuration once, then prefer the explicitly selected chat model, else the active profile. */
  async migrate(profiles: ProfileStore): Promise<void> {
    const marker = join(this.home, 'settings-v1.json');
    if (existsSync(marker)) return;
    const backup = join(this.home, 'backups', 'before-simplification-v1');
    await mkdir(backup, { recursive: true, mode: 0o700 });
    for (const dir of ['', 'profiles', 'models']) {
      const source = join(this.home, dir);
      const destination = join(backup, dir);
      await mkdir(destination, { recursive: true, mode: 0o700 });
      for (const name of await readdir(source).catch(() => [] as string[])) {
        if (!dir && name === 'ai.env') continue;
        if (!(name.endsWith('.env') || (!dir && name === 'state.json'))) continue;
        const target = join(destination, name);
        if (!existsSync(target)) await copyFile(join(source, name), target);
        await chmod(target, 0o600);
      }
    }
    const model = async (id: string | undefined): Promise<ProfileEntry[]> => {
      if (!id || !ID.test(id)) return [];
      try {
        return Object.entries(dotenv.parse(await readFile(join(this.home, 'models', `${id}.env`), 'utf8'))).map(
          ([key, value]) => ({ key, value }),
        );
      } catch {
        return [];
      }
    };
    let state: { chatModel?: string } = {};
    try {
      state = JSON.parse(await readFile(join(this.home, 'state.json'), 'utf8'));
    } catch {
      /* fresh install */
    }
    const active = await profiles.getActive();
    const profile = active ? await profiles.read(active, true) : [];
    const candidates = [
      await model(state.chatModel),
      await model(profile.find((e) => e.key === 'AI_MODEL')?.value),
      profile,
    ];
    if (!existsSync(aiFile(this.home))) {
      const chosen = candidates.find(
        (entries) =>
          (!entries.find((e) => e.key === 'LLM_PROVIDER')?.value ||
            entries.find((e) => e.key === 'LLM_PROVIDER')?.value === 'anthropic') &&
          entries.some((e) => ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN'].includes(e.key) && e.value),
      );
      if (chosen) await this.write(chosen.filter((e) => (AI_KEYS as readonly string[]).includes(e.key)));
    }
    await writeFile(marker, JSON.stringify({ version: 1, backup, at: new Date().toISOString() }), { mode: 0o600 });
  }
}
