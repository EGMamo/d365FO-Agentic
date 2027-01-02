import type { AppConfig } from '../config/index.js';

/**
 * Deterministic environment guardrails. The system prompt asks the model to be
 * careful, but a prompt is not a control: everything here is enforced in code
 * before a tool call reaches the browser.
 */
export type EnvironmentKind = 'production' | 'sandbox' | 'dev' | 'unknown';
export type DeclaredEnvironment = Exclude<EnvironmentKind, 'unknown'>;

// F&O hosts: <name>.operations[.<region>].dynamics.com (production),
// <name>.sandbox.operations[.<region>].dynamics.com (Tier-2+ sandbox), *.axcloud|cloudax|cloud.onebox.dynamics.com (dev VMs).
const PRODUCTION_HOST = /^[^.]+\.operations(\.[a-z]{2,5})?\.dynamics\.[a-z]{2,3}$/;
const SANDBOX_HOST = /^[^.]+\.sandbox\.operations(\.[a-z]{2,5})?\.dynamics\.[a-z]{2,3}$/;
const DEV_HOST = /\.(axcloud|cloudax|cloud\.onebox)\.dynamics\.[a-z]{2,3}$/;

/** Microsoft sign-in hosts the browser is expected to visit during login. */
const SIGN_IN_HOSTS = ['login.microsoftonline.com', 'login.microsoft.com', 'login.live.com', '*.microsoftonline.com', '*.microsoftonline-p.com'];

type EnvCfg = Pick<AppConfig, 'D365_BASE_URL' | 'D365_COMPANY'> &
  Partial<Pick<AppConfig, 'AGENT_ALLOW_PRODUCTION' | 'AGENT_ALLOWED_HOSTS'>>;

function parseUrl(raw: string): URL | undefined {
  const s = raw.trim();
  try {
    return new URL(/^[a-z][a-z0-9+.-]*:/i.test(s) ? s : `https://${s}`);
  } catch {
    return undefined;
  }
}

export function normalizeHost(host: string): string {
  return host.toLowerCase().replace(/\.$/, '');
}

export function hostOf(url: string | undefined): string | undefined {
  const parsed = url ? parseUrl(url) : undefined;
  return parsed ? normalizeHost(parsed.hostname) : undefined;
}

/**
 * The environment type. A value declared in D365_ENVIRONMENT_TYPE wins; otherwise it is guessed from the host,
 * which is only reliable for LCS-managed environments. Power Platform (unified) environments, sandbox or
 * production, use the same `<name>.operations.<geo>.dynamics.com` host, so the guess errs towards "production".
 */
export function classifyEnvironment(baseUrl: string | undefined, declared?: DeclaredEnvironment): EnvironmentKind {
  if (declared) return declared;
  const host = hostOf(baseUrl);
  if (!host) return 'unknown';
  if (SANDBOX_HOST.test(host)) return 'sandbox';
  if (PRODUCTION_HOST.test(host)) return 'production';
  if (DEV_HOST.test(host)) return 'dev';
  return 'unknown';
}

/**
 * The settings that vouch for one address and must be given again for another: that it is a sandbox or dev environment,
 * and that production is allowed. A `production` type is the strict answer and stays.
 */
export function addressBound(key: string, value: string | undefined): boolean {
  const v = value?.trim().toLowerCase();
  return (key === 'D365_ENVIRONMENT_TYPE' && Boolean(v) && v !== 'production') || (key === 'AGENT_ALLOW_PRODUCTION' && v === 'true');
}

type ProductionCfg = Pick<AppConfig, 'D365_BASE_URL'> & Partial<Pick<AppConfig, 'AGENT_ALLOW_PRODUCTION' | 'D365_ENVIRONMENT_TYPE'>>;

/** Human-readable classification for `doctor`, saying whether it was declared or guessed. */
export function describeEnvironment(cfg: ProductionCfg): string {
  const kind = classifyEnvironment(cfg.D365_BASE_URL, cfg.D365_ENVIRONMENT_TYPE);
  return cfg.D365_ENVIRONMENT_TYPE ? `${kind}, declared` : kind === 'unknown' ? kind : `${kind}, guessed from the URL`;
}

/** A message when the configured environment is, looks like, or cannot be told from production and that was not explicitly allowed. */
export function productionIssue(cfg: ProductionCfg): string | undefined {
  const kind = classifyEnvironment(cfg.D365_BASE_URL, cfg.D365_ENVIRONMENT_TYPE);
  if (cfg.AGENT_ALLOW_PRODUCTION) return undefined;
  const host = hostOf(cfg.D365_BASE_URL);
  const risk = 'The agent performs real UI actions (posting, deleting) and must not run against production.';
  // A custom or internal address says nothing about what is behind it, so it is not assumed to be a sandbox.
  if (kind === 'unknown' && host) {
    return (
      `D365_BASE_URL (${host}) is not a host the agent recognises, so it cannot tell a sandbox from production. ${risk} ` +
      'Declare what it is with D365_ENVIRONMENT_TYPE=sandbox (or dev). Set AGENT_ALLOW_PRODUCTION=true only for a real production run.'
    );
  }
  if (kind !== 'production') return undefined;
  if (cfg.D365_ENVIRONMENT_TYPE) {
    return `D365_ENVIRONMENT_TYPE is production (${host}). ${risk} Use a sandbox, or set AGENT_ALLOW_PRODUCTION=true only if you are certain.`;
  }
  return (
    `D365_BASE_URL (${host}) looks like a PRODUCTION F&O environment (no ".sandbox." in the host). ${risk} ` +
    'Power Platform (unified) sandboxes use the same host format, so if this is a sandbox or UAT environment, confirm it with D365_ENVIRONMENT_TYPE=sandbox. ' +
    'Set AGENT_ALLOW_PRODUCTION=true only for a real production run.'
  );
}

export function assertSafeEnvironment(cfg: ProductionCfg): void {
  const issue = productionIssue(cfg);
  if (issue) throw new Error(issue);
}

export function hostMatches(host: string, pattern: string): boolean {
  const p = pattern.toLowerCase();
  return p.startsWith('*.') ? host === p.slice(2) || host.endsWith(p.slice(1)) : host === p;
}

export function isSignInHost(host: string): boolean {
  return SIGN_IN_HOSTS.some((p) => hostMatches(host, p));
}

/**
 * Microsoft identity hosts an expired F&O session is sent to. F&O redirects to login.windows.net as often as to
 * login.microsoftonline.com, and sovereign clouds use their own login hosts.
 */
const EXPIRED_SESSION_HOSTS = ['login.microsoftonline.com', 'login.windows.net', 'login.microsoft.com', 'login.live.com', 'sts.windows.net', 'login.microsoftonline.us', 'login.partner.microsoftonline.cn', 'login.chinacloudapi.cn'];

export function isMicrosoftSignInHost(host: string): boolean {
  const h = host.toLowerCase();
  return EXPIRED_SESSION_HOSTS.some((s) => h === s || h.endsWith(`.${s}`));
}

/** Host patterns the browser may be on. The Microsoft sign-in is reached only by way of F&O (see `checkNavigation`). */
export function allowedHosts(cfg: Pick<AppConfig, 'D365_BASE_URL'> & Partial<Pick<AppConfig, 'AGENT_ALLOWED_HOSTS'>>): string[] {
  const base = hostOf(cfg.D365_BASE_URL);
  return [...(base ? [base] : []), ...SIGN_IN_HOSTS, ...(cfg.AGENT_ALLOWED_HOSTS ?? [])];
}

/**
 * The host of a live page this run may not work on, or undefined when the page is fine: an allowed host, or a page of
 * the browser itself (blank, or its own error page).
 */
export function offSiteHost(cfg: Pick<AppConfig, 'D365_BASE_URL'> & Partial<Pick<AppConfig, 'AGENT_ALLOWED_HOSTS'>>, pageUrl: string): string | undefined {
  const raw = pageUrl.trim().replace(/^blob:/i, '');
  if (/^(?:about|chrome-error):/i.test(raw)) return undefined;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return clip(raw);
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return clip(url.protocol);
  const host = normalizeHost(url.hostname);
  return allowedHosts(cfg).some((p) => hostMatches(host, p)) ? undefined : host;
}

/**
 * Returns why a model-requested navigation must be refused, or undefined when it is fine.
 * Covers only navigations the model asks for; where the browser ended up is checked with `offSiteHost` after each call.
 */
export function checkNavigation(cfg: EnvCfg, rawUrl: string, legalEntity: string | undefined = cfg.D365_COMPANY): string | undefined {
  if (rawUrl.trim().toLowerCase() === 'about:blank') return undefined;
  const url = parseUrl(rawUrl);
  if (!url) return `'${clip(rawUrl)}' is not a valid URL`;
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return `navigation to ${url.protocol} URLs is not allowed`;
  const host = normalizeHost(url.hostname);
  const base = hostOf(cfg.D365_BASE_URL);
  if (host !== base && !(cfg.AGENT_ALLOWED_HOSTS ?? []).some((p) => hostMatches(host, p))) {
    return isSignInHost(host)
      ? `a sign-in page ('${host}') is not opened directly; open the F&O address, which asks for the sign-in itself`
      : `navigation to '${host}' is not allowed; only the configured F&O host is permitted`;
  }
  if (host === base) {
    for (const [key, cmp] of url.searchParams) {
      if (key.toLowerCase() !== 'cmp' || !legalEntity) continue;
      if (cmp.toLowerCase() !== legalEntity.toLowerCase()) {
        return `the URL selects company '${cmp}', but this test is restricted to legal entity '${legalEntity}'`;
      }
    }
  }
  return undefined;
}

function clip(s: string, max = 80): string {
  return s.length > max ? `${s.slice(0, max)}…` : s;
}
