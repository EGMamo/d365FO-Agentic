import { ProfileError } from './errors.js';

/**
 * The operating system's protection for saved secrets: Windows DPAPI or the macOS Keychain, through Electron's
 * safeStorage. Only the desktop app has it; the command line reads secrets from its environment instead.
 */
export interface SecretCipher {
  encrypt(plain: string): Promise<Buffer>;
  decrypt(data: Buffer): Promise<string>;
}

/** Marks a value that the desktop app encrypted. What follows is the encrypted bytes in base64. */
export const SEALED_PREFIX = 'sealed:v1:';
/** The parent app hands a child command the secrets it unlocked, keyed by their encrypted form (JSON). */
export const UNLOCKED_ENV = 'D365FO_UNLOCKED_SECRETS';

export const isSealed = (value: string): boolean => value.startsWith(SEALED_PREFIX);

/** What the command line says about a secret it cannot read. */
export function lockedMessage(key: string): string {
  return `${key} is saved encrypted by the desktop app, so only the app can read it. To use it from the command line, set ${key} in the environment.`;
}

/**
 * Encrypts and decrypts saved secrets with the operating system's protection, when there is one. Without a cipher
 * it stores values as they are, as before, and refuses to read a value the desktop app encrypted. It remembers each
 * value it has encrypted or decrypted, so the app can hand them to the commands it starts (see UNLOCKED_ENV).
 */
export class SecretBox {
  private readonly known = new Map<string, string>();

  constructor(private readonly cipher?: SecretCipher) {}

  get protects(): boolean {
    return this.cipher !== undefined;
  }

  /**
   * The value to write to disk: encrypted when this computer can protect it. `remember` false is for a value no
   * command needs (a settings backup), so it is not handed to the commands the app starts.
   */
  async seal(plain: string, remember = true): Promise<string> {
    if (!this.cipher || !plain || isSealed(plain)) return plain;
    const sealed = SEALED_PREFIX + (await this.cipher.encrypt(plain)).toString('base64');
    if (remember) this.known.set(sealed, plain);
    return sealed;
  }

  /** The value as typed. A value that was never encrypted comes back unchanged. */
  async open(key: string, stored: string): Promise<string> {
    if (!isSealed(stored)) return stored;
    const known = this.known.get(stored);
    if (known !== undefined) return known;
    if (!this.cipher) throw new ProfileError(lockedMessage(key), 409);
    let plain: string;
    try {
      plain = await this.cipher.decrypt(Buffer.from(stored.slice(SEALED_PREFIX.length), 'base64'));
    } catch {
      throw new ProfileError(`The saved ${key} cannot be unlocked on this computer or for this Windows user. Enter it again in Settings.`, 409);
    }
    this.known.set(stored, plain);
    return plain;
  }

  /** The secrets unlocked so far, keyed by their encrypted form. `only` names the ones to give, by that form. */
  unlocked(only?: ReadonlySet<string>): Record<string, string> {
    return Object.fromEntries([...this.known].filter(([sealed]) => !only || only.has(sealed)));
  }
}

/** What the desktop app handed this command (see UNLOCKED_ENV), kept in memory once the variable itself is removed. */
let handedOver: Record<string, string> = {};

export function rememberHandedOver(unlocked: Record<string, string>): void {
  handedOver = { ...unlocked };
}

/** The plain value of something the app saved encrypted, when the app handed it to this command. */
export function handedOverValue(sealed: string): string | undefined {
  return handedOver[sealed];
}
