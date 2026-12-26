import type { AppConfig } from '../config/index.js';
import { checkNavigation } from '../d365fo/environment.js';
import { outsideCompany } from './company-scope.js';

/**
 * Code-level tool policy. The model is only shown tools on this allowlist and any
 * call to another tool is refused at dispatch, so a prompt-injected page or a
 * hallucinated tool name cannot reach the rest of what an MCP server exposes
 * (the Playwright server alone ships cookie/storage dumps, arbitrary JS and file access).
 *
 * Anything else has to be opted into with AGENT_ALLOWED_TOOLS_EXTRA, using the
 * `<server>__<tool>` names the model sees; a trailing `*` matches a prefix.
 */
const DEFAULT_ALLOWED_TOOLS: Record<string, readonly string[]> = {
  // browser_drag, browser_resize, browser_close and browser_verify_list_visible are left out: none was called in 1,498
  // live turns, and every offered tool's schema is resent on each model call. AGENT_ALLOWED_TOOLS_EXTRA brings one back.
  playwright: [
    'browser_navigate',
    'browser_navigate_back',
    'browser_snapshot',
    'browser_take_screenshot',
    'browser_click',
    'browser_hover',
    'browser_type',
    'browser_fill_form',
    'browser_press_key',
    'browser_select_option',
    'browser_wait_for',
    'browser_tabs',
    'browser_handle_dialog',
    'browser_console_messages',
    'browser_find',
    'browser_verify_element_visible',
    'browser_verify_text_visible',
    'browser_verify_value',
  ],
  learn: ['microsoft_docs_search', 'microsoft_docs_fetch', 'microsoft_code_sample_search'],
  // Dynamics 365 ERP MCP: the read-only data tools only. Creating, changing and deleting data, the form tools and the
  // action tools are not offered; the agent works the application through the browser.
  d365: ['data_find_entity_type', 'data_get_entity_metadata', 'data_find_entities', 'data_find_entities_sql'],
  // Read-only queries of Microsoft's public release plans (FastTrack Release Planner MCP sample).
};

/**
 * Arguments of browser tools the agent never needs: a file name the browser server would write the result to (or read
 * from), and the protocol's own fields. Results always come back in the answer instead.
 */
const REFUSED_BROWSER_ARGS = ['filename', '_meta'] as const;

/** A tool's input schema as the model is shown it, without the arguments `checkCall` refuses. */
export function modelInputSchema(server: string, schema: Record<string, unknown>): Record<string, unknown> {
  const refused: readonly string[] = REFUSED_BROWSER_ARGS;
  const props = schema.properties as Record<string, unknown> | undefined;
  if (server !== 'playwright' || !props || !refused.some((name) => name in props)) return schema;
  return {
    ...schema,
    properties: Object.fromEntries(Object.entries(props).filter(([name]) => !refused.includes(name))),
    ...(Array.isArray(schema.required) ? { required: schema.required.filter((name) => !refused.includes(name as string)) } : {}),
  };
}

type GuardrailConfig = Pick<AppConfig, 'D365_BASE_URL' | 'D365_COMPANY'> &
  Partial<Pick<AppConfig, 'AGENT_ALLOWED_TOOLS_EXTRA' | 'AGENT_ALLOWED_HOSTS'>>;

export class Guardrails {
  private readonly extra: string[];

  constructor(
    private readonly cfg: GuardrailConfig,
    private readonly servers: readonly string[],
  ) {
    this.extra = cfg.AGENT_ALLOWED_TOOLS_EXTRA ?? [];
  }

  isToolAllowed(server: string, tool: string): boolean {
    if (DEFAULT_ALLOWED_TOOLS[server]?.includes(tool)) return true;
    const name = `${server}__${tool}`;
    return this.extra.some((p) => (p.endsWith('*') ? name.startsWith(p.slice(0, -1)) : name === p));
  }

  /** Splits discovered MCP tools into those the model may see and those that are hidden. */
  splitTools<T extends { server: string; name: string }>(tools: T[]): { allowed: T[]; blocked: T[] } {
    const allowed: T[] = [];
    const blocked: T[] = [];
    for (const t of tools) (this.isToolAllowed(t.server, t.name) ? allowed : blocked).push(t);
    return { allowed, blocked };
  }

  /** Returns why an MCP tool call must be refused, or undefined when it may proceed. */
  checkCall(server: string, tool: string, args: Record<string, unknown>, legalEntity?: string): string | undefined {
    if (!this.servers.includes(server)) return `MCP server '${server}' is not enabled for this run`;
    if (!this.isToolAllowed(server, tool)) return `tool '${server}__${tool}' is not on the agent's tool allowlist`;
    if (server === 'playwright') {
      const refused = REFUSED_BROWSER_ARGS.find((name) => name in args);
      if (refused) return `the argument '${refused}' is not accepted; call the tool without it and the result comes back in the answer`;
    }
    if (server === 'playwright' && typeof args.url === 'string') {
      return checkNavigation(this.cfg, args.url, legalEntity ?? this.cfg.D365_COMPANY);
    }
    if (server === 'd365') return outsideCompany(args, legalEntity ?? this.cfg.D365_COMPANY);
    return undefined;
  }
}
