import type { AppConfig } from '../config/index.js';
import { hostMatches, hostOf, isMicrosoftSignInHost, isSignInHost, normalizeHost } from './environment.js';

/**
 * Which Microsoft sign-in pages belong to this run. Being on a Microsoft sign-in host is not enough: any application
 * can send a browser there, and signing in would then hand the test account to that application. Only a sign-in F&O
 * asked for counts, which its return address shows.
 */

type SignInCfg = Pick<AppConfig, 'D365_BASE_URL'> & Partial<Pick<AppConfig, 'AGENT_ALLOWED_HOSTS'>>;

export interface SignInState {
  /** The browser is in the middle of a sign-in F&O asked for. */
  approved: boolean;
  /** F&O was just opened and nothing was done since, so it is F&O that sent the browser here. */
  arrived: boolean;
}

/** Where a sign-in request says to return to. OAuth and WS-Federation name it differently. */
const RETURN_PARAMS = ['redirect_uri', 'wreply'];
/** Parameters and paths that start a sign-in for an application, with or without a return address. */
const REQUEST_PARAMS = ['client_id', 'wtrealm', 'samlrequest', 'request', 'request_uri'];
const REQUEST_PATH = /\/(?:authorize|wsfed|saml2?)\/?$/i;
/** Pages that sign in another device or grant an application access. Never part of a test. */
export const NEVER_PATH = /\/(?:deviceauth|device|devicelogin|adminconsent|oauth20_remoteconnect\.srf)\/?$/i;
/** A personal account signs in on login.live.com, which returns to the work sign-in. */
export const PERSONAL_HOST = 'login.live.com';
export const WORK_HOST = 'login.microsoftonline.com';

/** Hosts a sign-in may return to: F&O and the hosts the user allowed. */
export function signInReturnHosts(cfg: SignInCfg): string[] {
  const base = hostOf(cfg.D365_BASE_URL);
  return [...(base ? [base] : []), ...(cfg.AGENT_ALLOWED_HOSTS ?? [])];
}

/** Why a page is a Microsoft sign-in this run did not ask for, or undefined when it is not one. */
export function foreignSignIn(cfg: SignInCfg, pageUrl: string, state: SignInState): string | undefined {
  let url: URL;
  try {
    url = new URL(pageUrl);
  } catch {
    return undefined;
  }
  const host = normalizeHost(url.hostname);
  if (!isSignInHost(host) || (cfg.AGENT_ALLOWED_HOSTS ?? []).some((p) => hostMatches(host, p))) return undefined;
  if (NEVER_PATH.test(url.pathname)) return `${host}, a page that signs in another device or application`;

  const params = [...url.searchParams].map(([name, value]) => ({ name: name.toLowerCase(), value }));
  const returns = params.filter((p) => RETURN_PARAMS.includes(p.name)).map((p) => returnHost(p.value));
  if (returns.length) {
    const own = signInReturnHosts(cfg);
    const personal = host === PERSONAL_HOST && state.approved;
    const other = returns.find((h) => !h || !(own.some((p) => hostMatches(h, p)) || (personal && h === WORK_HOST)));
    return returns.includes(undefined) || other ? `${host}, signing in to ${other ?? 'another application'}` : undefined;
  }
  if (state.arrived) return undefined;
  const asks = REQUEST_PATH.test(url.pathname) || params.some((p) => REQUEST_PARAMS.includes(p.name));
  // Later pages of login.live.com repeat the client id without the return address.
  if (state.approved && (!asks || host === PERSONAL_HOST)) return undefined;
  return `${host}, a sign-in F&O did not ask for`;
}

/**
 * Whether F&O itself sent the browser to this Microsoft sign-in: it was just opened and nothing was done since. That
 * means the session is not accepted. It gives no permission to sign in there; `foreignSignIn` decides that.
 */
export function sentToSignIn(pageUrl: string, state: SignInState): boolean {
  if (!state.arrived) return false;
  try {
    const url = new URL(pageUrl);
    return isMicrosoftSignInHost(url.hostname) && !NEVER_PATH.test(url.pathname);
  } catch {
    return false;
  }
}

function returnHost(value: string): string | undefined {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' ? normalizeHost(url.hostname) : undefined;
  } catch {
    return undefined;
  }
}
