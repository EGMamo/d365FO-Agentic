import type { AppConfig } from '../config/index.js';
import { McpManager, type McpServerSpec } from './manager.js';
import { playwrightMcpCommand } from './playwright-browser.js';
import { traceLaunchArgs } from './playwright-trace.js';
import { createODataTokenSource, fnoOrigin } from '../d365fo/odata-auth.js';

/**
 * The Dynamics 365 ERP MCP server, at `<F&O address>/mcp`. It takes the same Microsoft Entra token as F&O's data
 * access (the profile's "Data access sign-in"). Not registered when it is off, there is no F&O address, or no
 * sign-in can be made, so a run is never stopped by it.
 */
export function d365McpSpec(cfg: AppConfig): McpServerSpec | undefined {
  if (cfg.AGENT_D365_MCP === false || !cfg.D365_BASE_URL) return undefined;
  try {
    const origin = fnoOrigin(cfg.D365_BASE_URL);
    const url = cfg.D365_MCP_URL ?? `${origin}/mcp`;
    if (!receivesFnoToken(url, origin)) throw new Error('D365_MCP_URL must be an https address on the F&O host or another Dynamics 365 host (*.dynamics.com), because the F&O sign-in is sent there.');
    const source = createODataTokenSource(cfg);
    return { name: 'd365', transport: 'http', url, token: (signal) => source.token(signal) };
  } catch (e) {
    console.warn(`[agent] the F&O MCP server is off for this run: ${(e as Error).message}`);
    return undefined;
  }
}

/** Whether the F&O access token may be sent to this address: the F&O host itself, or a Dynamics 365 host of Microsoft. */
function receivesFnoToken(address: string, fno: string): boolean {
  try {
    const url = new URL(address);
    return url.protocol === 'https:' && !url.username && !url.password && (url.origin === fno || /\.dynamics\.(?:com|cn|us|de)$/.test(url.hostname));
  } catch {
    return false;
  }
}

/**
 * F&O renders every control with its AOT control name in `data-dyn-controlname` (the name Task Recorder
 * and RSAT record). Making it Playwright's test-id attribute means the locator an action resolves to is
 * `getByTestId('<ControlName>')`: stable across releases, languages and personalisation, so it can be
 * learned once and replayed. F&O also renders slowly, so actions get a longer element timeout.
 */
export function fnoLaunchArgs(cfg: Pick<AppConfig, 'PW_ACTION_TIMEOUT_MS'>): string[] {
  return ['--test-id-attribute', 'data-dyn-controlname', '--timeout-action', String(cfg.PW_ACTION_TIMEOUT_MS ?? 15000)];
}

/**
 * Playwright MCP takes one comma-separated `--caps` list. The testing tools (`browser_verify_*`) are always on: the
 * checks the agent makes with them are recorded and replayed in later runs. Tracing adds devtools.
 */
export function capsArgs(args: string[], base: string[] = ['testing']): string[] {
  const caps = [...base];
  const rest: string[] = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--caps' && i + 1 < args.length) caps.push(...args[++i].split(',').filter(Boolean));
    else rest.push(args[i]);
  }
  return ['--caps', Array.from(new Set(caps)).join(','), ...rest];
}

/**
 * Builds the default MCP server registry for the agent. Playwright and Learn
 * are always registered; Release Planner and Azure DevOps MCP are registered only if opted in.
 */
export function buildDefaultManager(cfg: AppConfig, sessionFile?: string): McpManager {
  const manager = new McpManager();

  const playwright: McpServerSpec = {
    name: 'playwright',
    transport: 'stdio',
    ...playwrightMcpCommand([
      ...(cfg.PW_HEADLESS ? ['--headless'] : []),
      '--browser',
      cfg.PW_BROWSER,
      ...fnoLaunchArgs(cfg),
      ...capsArgs(traceLaunchArgs(cfg)),
      // A saved sign-in is loaded into an isolated (in-memory) context; the file itself is never modified.
      ...(sessionFile ? ['--isolated', '--storage-state', sessionFile] : []),
    ]),
    // Tools a web page offers by itself are not used, and their descriptions would only add page text to each snapshot.
    env: { PLAYWRIGHT_MCP_WEBMCP: 'false' },
  };
  manager.register(playwright);

  const learn: McpServerSpec = {
    name: 'learn',
    transport: 'http',
    url: cfg.LEARN_MCP_URL,
  };
  manager.register(learn);

  const d365 = d365McpSpec(cfg);
  if (d365) manager.register(d365);

  return manager;
}
