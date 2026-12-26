/**
 * The settings a `.env` in the working folder may set. The folder can come from someone else, so a name that changes
 * how Node, the browser or another program starts (NODE_OPTIONS, PATH, PLAYWRIGHT_BROWSERS_PATH, D365FO_AGENT_HOME) is
 * not taken from it. A test keeps the list equal to the settings the configuration reads.
 */
export const SETTING_NAMES = [
  'LLM_PROVIDER', 'LLM_MODEL', 'LLM_MAX_TOKENS', 'LLM_TEMPERATURE', 'LLM_EFFORT', 'LLM_PRICE', 'LLM_PROMPT_CACHE',
  'LLM_API_FORMAT', 'ANTHROPIC_API_KEY', 'ANTHROPIC_BASE_URL', 'ANTHROPIC_AUTH_TOKEN', 'AZDO_ORG_URL', 'AZDO_PROJECT',
  'AZDO_TRUSTED_HOST', 'AZDO_PAT', 'AZDO_AUTH', 'AZDO_TENANT_ID', 'AZDO_TEST_PLAN_ID', 'AZDO_TEST_SUITE_ID',
  'D365_BASE_URL', 'D365_USERNAME', 'D365_PASSWORD', 'D365_COMPANY', 'D365_ENVIRONMENT_TYPE', 'D365_STORAGE_STATE',
  'D365_SESSION_MAX_AGE_HOURS', 'D365_ODATA_AUTH', 'AGENT_ODATA', 'AGENT_D365_MCP', 'D365_MCP_CLIENT_ID',
  'D365_MCP_URL', 'PW_HEADLESS', 'PW_TRACE', 'PW_VIDEO', 'PW_BROWSER', 'PW_AUTO_INSTALL', 'PW_ACTION_TIMEOUT_MS',
  'LEARN_MCP_URL', 'AGENT_DRY_RUN', 'AGENT_RECORD_TESTS', 'AGENT_REPLAY_FIRST', 'AGENT_REPLAY_DIR', 'AGENT_VERBOSE',
  'AGENT_MAX_STEPS', 'AGENT_TOOL_TIMEOUT_MS', 'AGENT_NAV_TIMEOUT_MS', 'AGENT_MAX_REPEATED_CALLS',
  'AGENT_TEST_TIMEOUT_MS', 'AGENT_MAX_TOKENS_PER_TEST', 'AGENT_MAX_CONSECUTIVE_ERRORS',
  'AGENT_MAX_UNREACHABLE_TARGETS', 'AGENT_STOP_ON_AUTH_FAILURE', 'AGENT_ALLOW_DESTRUCTIVE', 'AGENT_FNO_AUTO_WAIT',
  'AGENT_SLIM_SNAPSHOTS', 'AGENT_USAGE_METER', 'AGENT_LEARN_PAGES', 'AGENT_CONTEXT_KEEP_RECENT', 'AGENT_AUTO_BUDGET',
  'AGENT_PREFLIGHT', 'AGENT_IGNORE_USER_ROLE', 'AGENT_REASSIGN_APPROVALS', 'AGENT_FILL_FROM_ERP', 'AGENT_JUDGE_UNSET', 'AGENT_DISCARD_UNSAVED',
  'AGENT_ALLOW_PRODUCTION', 'AGENT_ALLOWED_HOSTS', 'AGENT_ALLOWED_TOOLS_EXTRA', 'AZDO_ATTACH_TRACES',
  'AZDO_HTTP_TIMEOUT_MS', 'AZDO_HTTP_MAX_RETRIES', 'AZDO_HTTP_RETRY_BASE_MS', 'KB_DIR', 'REPORT_DIR', 'PROFILE_ID',
] as const;

/** Read outside the configuration: the corporate proxy, the certificate store switch and the eval folder. */
const OTHER_NAMES = ['HTTPS_PROXY', 'HTTP_PROXY', 'NO_PROXY', 'https_proxy', 'http_proxy', 'no_proxy', 'D365FO_SYSTEM_CA', 'AGENT_EVAL_DIR'];

/** Settings by which the user vouches for something a `.env` names, so the same file cannot set them. */
export const REFUSED_IN_DOTENV: readonly string[] = ['AZDO_TRUSTED_HOST'];

const ACCEPTED = new Set<string>([...SETTING_NAMES, ...OTHER_NAMES].filter((name) => !REFUSED_IN_DOTENV.includes(name)));

/** What a working folder's `.env` may set, and the names in it that are ignored. */
export function acceptedFromDotenv(values: Record<string, string>): { accepted: Record<string, string>; ignored: string[] } {
  const entries = Object.entries(values);
  return {
    accepted: Object.fromEntries(entries.filter(([name]) => ACCEPTED.has(name))),
    ignored: entries.filter(([name]) => !ACCEPTED.has(name)).map(([name]) => name),
  };
}
