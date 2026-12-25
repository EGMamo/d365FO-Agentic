import type { AzdoAuthMode } from './auth.js';

const LOOPBACK = /^(?:localhost|\[::1\]|127(?:\.\d{1,3}){3})$/;

function microsoftHost(host: string): boolean {
  return host === 'dev.azure.com' || host.endsWith('.visualstudio.com');
}

/**
 * Why the sign-in must not be sent to this Azure DevOps address, or undefined when it may. The address can come from a
 * file someone else wrote, so it has to be Microsoft's, or a server the user named in AZDO_TRUSTED_HOST.
 */
export function azdoAddressProblem(orgUrl: string, mode: AzdoAuthMode, trustedHost?: string): string | undefined {
  let url: URL;
  try {
    url = new URL(orgUrl);
  } catch {
    return 'AZDO_ORG_URL is not a valid address. Use one such as https://dev.azure.com/your-org.';
  }
  const host = url.hostname.toLowerCase();
  if (url.username || url.password) return 'AZDO_ORG_URL must not contain sign-in details.';
  if (microsoftHost(host)) return url.protocol === 'https:' ? undefined : 'AZDO_ORG_URL must start with https://.';
  const known = 'AZDO_ORG_URL must be an Azure DevOps address (https://dev.azure.com/your-org or https://your-org.visualstudio.com)';
  if (mode === 'azure-cli') return `${known} to sign in with a Microsoft account; '${host}' is not. Your own Azure DevOps Server needs a personal access token (AZDO_PAT).`;
  if (host !== trustedHost?.trim().toLowerCase()) {
    return `${known}, and '${host}' is not. If it is your own Azure DevOps Server, name it in AZDO_TRUSTED_HOST (in the settings app: Azure DevOps, Advanced; for the command line: a real environment variable, not .env).`;
  }
  return url.protocol === 'https:' || LOOPBACK.test(host) ? undefined : 'AZDO_ORG_URL must start with https://.';
}
