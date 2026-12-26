import { SECRET_NAME } from '../config/dotenv-check.js';
import { SECRET_KEYS } from '../d365fo/login.js';
import { UNLOCKED_ENV } from '../profiles/secrets.js';

/**
 * The environment of a program this process starts (a tool server and its browser, the Azure CLI, the default
 * browser): this process's own, without the keys, tokens and passwords it holds. By now those are in the environment
 * (from the profile, `.env` or what the app unlocked), and none of these programs needs them. Proxy and certificate
 * settings stay.
 */
export function toolEnvironment(env: NodeJS.ProcessEnv = process.env, extra: Record<string, string> = {}): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined || key === UNLOCKED_ENV || SECRET_NAME.test(key) || (SECRET_KEYS as readonly string[]).includes(key)) continue;
    out[key] = value;
  }
  return { ...out, ...extra };
}
