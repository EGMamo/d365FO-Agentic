export interface FieldSpec {
  key: string;
  label: string;
  group: string;
  help?: string;
  options?: string[];
  secret?: boolean;
  placeholder?: string;
  advanced?: boolean;
  type?: 'url' | 'number';
}
export const GROUP_INFO: Record<string, string> = {
  'Dynamics 365 F&O': 'Choose the sandbox and how to sign in.',
  'AI model': 'One model connection for chat and all test runs: Claude, a local server, or an OpenAI-compatible gateway.',
  'Azure DevOps': 'Optional: read test plans and upload results.',
};
export const PROVIDER_LABELS = { anthropic: 'Claude (Anthropic)' };
export const FIELD_CATALOG: FieldSpec[] = [
  {
    group: 'Dynamics 365 F&O',
    key: 'D365_BASE_URL',
    label: 'F&O address',
    type: 'url',
    placeholder: 'https://contoso.sandbox.operations.dynamics.com',
  },
  { group: 'Dynamics 365 F&O', key: 'D365_USERNAME', label: 'Username' },
  { group: 'Dynamics 365 F&O', key: 'D365_PASSWORD', label: 'Password', secret: true },
  {
    group: 'Dynamics 365 F&O',
    key: 'D365_STORAGE_STATE',
    label: 'Saved session file',
    help: 'For MFA, use the session saved by session-login. Replaces password sign-in.',
  },
  { group: 'Dynamics 365 F&O', key: 'D365_COMPANY', label: 'Legal entity', placeholder: 'USMF' },
  {
    group: 'Dynamics 365 F&O',
    key: 'D365_ENVIRONMENT_TYPE',
    label: 'Environment type',
    options: ['', 'sandbox', 'dev', 'production'],
    advanced: true,
    help: 'Needed when the address is not a standard Microsoft sandbox address (a custom or internal host, or a Power Platform sandbox). Production protection remains enabled.',
  },
  {
    group: 'Dynamics 365 F&O',
    key: 'D365_ODATA_AUTH',
    label: 'Data access sign-in',
    options: ['', 'browser', 'password', 'azure-cli'],
    advanced: true,
    help: 'How the agent reads F&O data (OData, read only). Empty follows how the tests sign in: browser (sign in once with "Sign in for data access"), password (no MFA) or the Azure CLI account.',
  },
  {
    group: 'Dynamics 365 F&O',
    key: 'AGENT_PREFLIGHT',
    label: 'Unfilled TBC values',
    options: ['', 'block', 'partial', 'off'],
    advanced: true,
    help: 'What to do with a case whose steps still have TBC placeholders or @parameters with no value. block (default): end it as blocked before it runs, listing what is missing. partial: run only the steps that do not need them. off: ignore them, run the whole case and let the agent decide.',
  },
  {
    group: 'Dynamics 365 F&O',
    key: 'AGENT_IGNORE_USER_ROLE',
    label: 'Cases that need a user role',
    options: ['', 'true', 'false'],
    advanced: true,
    help: 'true (default): run them as the signed-in user instead of blocking them, and note it in the result. false: block a case that names a role or another user to act as.',
  },
  {
    group: 'Dynamics 365 F&O',
    key: 'AGENT_FILL_FROM_ERP',
    label: 'Fill unset data from F&O',
    options: ['', 'true', 'false'],
    advanced: true,
    help: 'true (default): when a case leaves existing data unset (an active vendor, an item, a warehouse), the agent finds one in F&O (read only) and suggests saving it to the test case parameters. false: such cases are blocked as before. Needs data access (OData).',
  },
  {
    group: 'Dynamics 365 F&O',
    key: 'D365_MCP_CLIENT_ID',
    label: 'Data access app (client ID)',
    advanced: true,
    help: 'Optional. The Application (client) ID of your own Entra app for the data-access sign-in (OData and the F&O MCP server). Empty uses Microsoft\'s public Azure CLI client, which an F&O admin must allow under Allowed MCP clients. Your app must be a public client with the redirect URI http://localhost (Mobile and desktop), have the F&O API permission, and be listed and allowed in Allowed MCP clients. A profile with a username and password uses that password for data access too, which needs "Allow public client flows" on the app; set Data access sign-in to browser to use the sign-in from "Sign in for data access". Sign in again after changing the id. The Azure CLI sign-in cannot use this.',
  },
  {
    group: 'Dynamics 365 F&O',
    key: 'AGENT_D365_MCP',
    label: 'Dynamics 365 ERP MCP server',
    options: ['', 'true', 'false'],
    advanced: true,
    help: 'true (default): the agent reads F&O data through the Dynamics 365 ERP MCP server (<F&O address>/mcp, read only) to find and check records. It uses the data-access sign-in, and that sign-in\'s client (04b07795-8ddb-461a-bbee-02f9e1bf7b46, or your own app set under Data access app) must be listed and allowed under Allowed MCP clients in F&O. If it is not reachable the agent carries on with OData and the browser.',
  },
  {
    group: 'Dynamics 365 F&O',
    key: 'AGENT_JUDGE_UNSET',
    label: 'Let the agent decide unset values',
    options: ['', 'true', 'false'],
    advanced: true,
    help: 'true (default, for test environments): a TBC or @parameter the case leaves unset is found in F&O or made up by the agent, and an unset expected result is judged from what F&O shows, instead of blocking. Only a value that an earlier case creates, or a secret, still blocks. false: stricter, as set by "Unfilled TBC values".',
  },
  {
    group: 'Dynamics 365 F&O',
    key: 'AGENT_RECORD_TESTS',
    label: 'Record standalone Playwright tests',
    options: ['', 'true', 'false'],
    advanced: true,
    help: 'true (default): save code emitted by successful allowlisted browser calls. Failed or incomplete recordings are fixme; interrupted and dry runs are not saved.',
  },
  {
    group: 'Dynamics 365 F&O',
    key: 'AGENT_REPLAY_FIRST',
    label: 'Start from the recording',
    options: ['', 'false', 'true'],
    advanced: true,
    help: 'true: a case with a passing recording is replayed in the agent\'s browser with no model; the agent takes over only at the first step the recording cannot do or check. false (default): the agent runs every step.',
  },
  {
    group: 'Dynamics 365 F&O',
    key: 'AGENT_USAGE_METER',
    label: 'Show the agent its budget use',
    options: ['', 'true', 'false'],
    advanced: true,
    help: 'true (default): after each turn the agent sees one line with the turns, tokens, estimated cost and time it has used against the case\'s budget, so it can pace itself. false: turn it off, for example if a small gateway model reacts badly to it.',
  },
  {
    group: 'Dynamics 365 F&O',
    key: 'AGENT_REPLAY_DIR',
    label: 'Replay project folder',
    advanced: true,
    help: 'Optional. Defaults to <report folder>/replay for this profile. Existing generated config and helper edits are preserved.',
  },
  {
    group: 'AI model',
    key: 'LLM_API_FORMAT',
    label: 'Provider',
    options: ['', 'openai'],
    help: 'Claude uses the Anthropic Messages API. Local or OpenAI-compatible uses /v1/chat/completions: Ollama, LM Studio, LiteLLM or a company gateway.',
  },
  {
    group: 'AI model',
    key: 'ANTHROPIC_BASE_URL',
    label: 'API URL',
    type: 'url',
    placeholder: 'http://127.0.0.1:11434/v1',
    help: 'Leave empty for Anthropic. For a local server or company gateway, paste its address; model names are discovered from it.',
  },
  { group: 'AI model', key: 'LLM_MODEL', label: 'Model', placeholder: 'claude-opus-5-5' },
  {
    group: 'AI model',
    key: 'ANTHROPIC_API_KEY',
    label: 'API key or token',
    secret: true,
    help: 'The Claude key, or any value a local server accepts (for example local).',
  },
  { group: 'AI model', key: 'ANTHROPIC_AUTH_TOKEN', label: 'Gateway bearer token', secret: true, advanced: true },
  {
    group: 'AI model',
    key: 'LLM_PRICE',
    label: 'Price per million tokens (USD)',
    placeholder: '4,20',
    advanced: true,
    help: 'For the cost shown in Results: input,output, optionally followed by cache read and cache write, in US dollars per million tokens. Leave empty to use Anthropic list prices for Claude models. Set it for a company gateway or a negotiated rate.',
  },
  {
    group: 'Azure DevOps',
    key: 'AZDO_ORG_URL',
    label: 'Organization URL',
    type: 'url',
    placeholder: 'https://dev.azure.com/contoso',
  },
  { group: 'Azure DevOps', key: 'AZDO_PROJECT', label: 'Project' },
  {
    group: 'Azure DevOps',
    key: 'AZDO_PAT',
    label: 'Personal access token',
    secret: true,
    advanced: true,
    help: 'Optional alternative to Microsoft-account sign-in.',
  },
  {
    group: 'Azure DevOps',
    key: 'AZDO_AUTH',
    label: 'Sign-in method',
    options: ['', 'azure-cli', 'pat'],
    advanced: true,
  },
  { group: 'Azure DevOps', key: 'AZDO_TENANT_ID', label: 'Microsoft tenant', advanced: true },
  {
    group: 'Azure DevOps',
    key: 'AZDO_TRUSTED_HOST',
    label: 'Own server host',
    placeholder: 'tfs.contoso.com',
    advanced: true,
    help: 'Only for your own Azure DevOps Server, with a personal access token. Without it, the token is sent only to dev.azure.com and visualstudio.com.',
  },
];
