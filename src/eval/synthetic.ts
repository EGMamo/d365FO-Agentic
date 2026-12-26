import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AgentOrchestrator } from '../agent/orchestrator.js';
import { parseConfig, type AppConfig } from '../config/index.js';
import type { ODataQuery, ODataResult } from '../d365fo/odata.js';
import type { LlmCompleteRequest, LlmCompleteResponse } from '../llm/types.js';
import type { McpToolDescriptor } from '../mcp/manager.js';
import type { StepStatus, TestCase } from '../testing/types.js';
import type { Fixture } from './fixture.js';
import { EvalRecorder } from './record.js';
import { scrubCapture } from './scrub.js';

/**
 * Made-up runs that seed the verdict check, each built by running the real orchestrator against a scripted model
 * and browser under the same recorder a live capture uses, then scrubbed like one. They cover the verdict rules
 * (unverified passes, failures behind a block, preflight) but not what a real model does on a real page:
 * that needs captures from the sandbox (docs/eval.md).
 */
const HOST = 'contoso-uat.sandbox.operations.dynamics.com';
const BASE = `https://${HOST}`;
const CAPTURED_AT = '2026-12-19T00:00:00.000Z';

let calls = 0;
const call = (name: string, args: Record<string, unknown>, id = `call_${++calls}`): LlmCompleteResponse =>
  ({ text: '', stopReason: 'tool_use', toolCalls: [{ id, name, arguments: args }], usage: { inputTokens: 1200, outputTokens: 80 } });
const step = (index: number, status: StepStatus, extra: Record<string, unknown> = {}) => call('report_step', { index, status, ...extra });
const finish = (outcome: StepStatus, errorMessage?: string) => call('finish_test', { outcome, ...(errorMessage ? { errorMessage } : {}) });
const begin = (index: number) => call('begin_step', { index });
const navigate = (mi: string) => call('playwright__browser_navigate', { url: `${BASE}/?cmp=USMF&mi=${mi}` });
const snapshot = () => call('playwright__browser_snapshot', {});
const click = (element: string, ref: string) => call('playwright__browser_click', { element, ref });
const type = (element: string, ref: string, text: string) => call('playwright__browser_type', { element, ref, text });

const page = (mi: string, lines: string[]) => [
  '### Page state',
  `- Page URL: ${BASE}/?cmp=USMF&mi=${mi}`,
  '- Page Title: Finance and Operations',
  '- Page Snapshot:',
  '```yaml',
  ...lines.map((l) => `- ${l}`),
  '```',
].join('\n');

const TOOLS: McpToolDescriptor[] = ['browser_navigate', 'browser_snapshot', 'browser_click', 'browser_type', 'browser_wait_for'].map((name) => ({
  server: 'playwright', name, description: name.replace('browser_', 'Browser: '), inputSchema: { type: 'object', properties: {} },
}));

type Browser = (tool: string, args: Record<string, unknown>) => { content: unknown; isError: boolean } | Error;

/** A browser that answers every call with the same supplier list page, unless the scenario says otherwise. */
const supplierPage = (extra: string[] = []): Browser => (tool) => ({
  content: [{ type: 'text', text: page('VendTableListPage', [`button "New" [ref=e12]`, `textbox "Vendor account" [ref=e20]`, `grid "Vendors" [ref=e30]`, ...extra]) }],
  isError: tool === '__never__',
});

interface Scenario {
  id: string;
  note: string;
  expect: StepStatus;
  testCase: TestCase;
  turns: LlmCompleteResponse[];
  browser?: Browser;
  odata?: (q: ODataQuery) => ODataResult;
  config?: Partial<AppConfig>;
  /** How long each answer takes on the made-up clock, in ms. */
  stepMs?: number;
  classify?: (req: LlmCompleteRequest) => LlmCompleteResponse;
}

const createSupplier: TestCase = {
  id: 'SYN-AP-001', source: 'local', title: 'Create a supplier for Fabrikam Supplies', module: 'Accounts payable',
  steps: [
    { index: 1, action: 'Open All suppliers and click New' },
    { index: 2, action: 'Enter vendor account FAB-0042 and name Fabrikam Supplies, then save', expected: 'The supplier FAB-0042 is saved' },
  ],
  parameterData: [{ names: ['VendorAccount', 'VendorName'], rows: [{ VendorAccount: 'FAB-0042', VendorName: 'Fabrikam Supplies' }] }],
};

const withPlaceholder: TestCase = {
  id: 'SYN-AP-002', source: 'local', title: 'Create a supplier in the UK group',
  steps: [
    { index: 1, action: 'Open All suppliers and click New' },
    { index: 2, action: 'Select Group (TBC - confirm UK supplier group)' },
    { index: 3, action: 'Save', expected: 'The supplier is saved' },
  ],
};

const postInvoice: TestCase = {
  id: 'SYN-AP-003', source: 'local', title: 'Post a vendor invoice for FAB-0042',
  steps: [
    { index: 1, action: 'Open Pending vendor invoices and click New' },
    { index: 2, action: 'Enter vendor FAB-0042 and invoice number INV-7781' },
    { index: 3, action: 'Post the invoice', expected: 'Invoice INV-7781 is posted' },
  ],
  parameterData: [{ names: ['Invoice'], rows: [{ Invoice: 'INV-7781' }] }],
};

const SCENARIOS: Scenario[] = [
  {
    id: 'pass-verified', expect: 'passed', testCase: createSupplier,
    note: 'Every step done and the expected result checked on the page.',
    browser: supplierPage([`text "Supplier FAB-0042 saved" [ref=e40]`]),
    turns: [navigate('VendTableListPage'), click('New', 'e12'), step(1, 'passed', { observed: 'New supplier form open' }),
      begin(2), type('Vendor account', 'e20', 'FAB-0042'), snapshot(),
      step(2, 'passed', { observed: 'Header shows Supplier FAB-0042 saved', verified: true }), finish('passed')],
  },
  {
    id: 'pass-claimed-unverified', expect: 'blocked', testCase: createSupplier,
    note: 'The model says passed but never checked the expected result: not a pass.',
    turns: [navigate('VendTableListPage'), step(1, 'passed'), step(2, 'passed', { observed: 'probably saved', verified: false }), finish('passed'), finish('passed')],
  },
  {
    id: 'pass-claimed-step-failed', expect: 'failed', testCase: createSupplier,
    note: 'A step failed its expected result while finish_test claims passed.',
    browser: supplierPage([`alert "Vendor account FAB-0042 already exists" [ref=e41]`]),
    turns: [navigate('VendTableListPage'), step(1, 'passed'), begin(2), snapshot(),
      step(2, 'failed', { verified: false, observed: 'Error: Vendor account FAB-0042 already exists' }), finish('passed')],
  },
  {
    id: 'pass-missing-step', expect: 'blocked', testCase: createSupplier,
    note: 'A required action was never reported, so the case cannot pass.',
    browser: supplierPage([`text "Supplier FAB-0042 saved" [ref=e40]`]),
    turns: [navigate('VendTableListPage'), snapshot(), step(2, 'passed', { observed: 'Shows "Supplier FAB-0042 saved"', verified: true }), finish('passed'), finish('passed')],
  },
  {
    id: 'preflight-missing-data', expect: 'blocked', testCase: withPlaceholder,
    note: 'An unresolved TBC placeholder blocks the case before the browser opens.',
    turns: [],
  },
  {
    id: 'failure-behind-block', expect: 'blocked', testCase: postInvoice, config: { AGENT_PREFLIGHT: 'off' },
    note: 'Step 2 is blocked on missing data; the later failure follows from it, so the case is blocked, not failed.',
    turns: [navigate('VendInvoiceListPage'), step(1, 'passed'),
      step(2, 'blocked', { cause: 'missing_data', errorMessage: 'Vendor FAB-0042 does not exist in this company' }),
      step(3, 'failed', { errorMessage: 'Post is disabled' }), finish('failed')],
  },
  {
    id: 'independent-failure', expect: 'failed', testCase: postInvoice, config: { AGENT_PREFLIGHT: 'off' },
    note: 'A failure the model marks independent of the earlier block stays a failure.',
    turns: [navigate('VendInvoiceListPage'), step(1, 'passed'), step(2, 'blocked', { cause: 'not_found', errorMessage: 'Field not found' }),
      step(3, 'failed', { independent: true, errorMessage: 'Posting error: the period is closed' }), finish('failed')],
  },
  {
    id: 'blocked-hides-failure', expect: 'failed', testCase: postInvoice, config: { AGENT_PREFLIGHT: 'off' },
    note: 'The model calls the case blocked although a step failed first: the failure must show.',
    turns: [navigate('VendInvoiceListPage'), step(1, 'failed', { errorMessage: 'New is disabled on Pending vendor invoices' }),
      step(2, 'blocked', { cause: 'other' }), finish('blocked')],
  },
  {
    id: 'browser-error-fail', expect: 'failed', testCase: createSupplier,
    note: 'The click returns an error and the model reports the step failed.',
    browser: (tool) => tool === 'browser_click'
      ? { content: [{ type: 'text', text: 'Error: element is not enabled' }], isError: true }
      : { content: [{ type: 'text', text: page('VendTableListPage', ['button "New" [disabled] [ref=e12]']) }], isError: false },
    turns: [navigate('VendTableListPage'), click('New', 'e12'), step(1, 'failed', { errorMessage: 'New is disabled' }), finish('failed', 'New is disabled')],
  },
  {
    id: 'timeout-then-pass', expect: 'passed', testCase: createSupplier,
    note: 'A navigation times out once; the retry works and the case passes with a verified result.',
    browser: (() => {
      let first = true;
      return (tool: string) => {
        if (tool === 'browser_navigate' && first) {
          first = false;
          return new Error('MCP error -32001: Request timed out');
        }
        return { content: [{ type: 'text', text: page('VendTableListPage', ['button "New" [ref=e12]', 'text "Supplier FAB-0042 saved" [ref=e40]']) }], isError: false };
      };
    })(),
    turns: [navigate('VendTableListPage'), navigate('VendTableListPage'), click('New', 'e12'), step(1, 'passed'),
      begin(2), snapshot(), step(2, 'passed', { observed: 'Supplier FAB-0042 saved', verified: true }), finish('passed')],
  },
  {
    id: 'time-limit-stop', expect: 'blocked', testCase: postInvoice, config: { AGENT_PREFLIGHT: 'off', AGENT_TEST_TIMEOUT_MS: 60000 }, stepMs: 25000,
    note: 'Each page takes 25 s and the case has one minute: it stops on the time limit before it is finished, so it cannot pass.',
    turns: [navigate('VendInvoiceListPage'), click('New', 'e12'), step(1, 'passed'), begin(2), snapshot(), snapshot(), step(2, 'passed'),
      begin(3), snapshot(), step(3, 'passed', { verified: true, observed: 'Posted' }), finish('passed')],
  },
  {
    id: 'odata-lookup-pass', expect: 'passed', testCase: createSupplier, config: { AGENT_ODATA: true },
    note: 'The model checks the saved supplier over OData before passing the step.',
    odata: (q) => ({ entity: q.entity, count: 1, rows: [{ VendorAccountNumber: 'FAB-0042', VendorOrganizationName: 'Fabrikam Supplies' }] }),
    browser: supplierPage(),
    turns: [navigate('VendTableListPage'), click('New', 'e12'), step(1, 'passed'), begin(2),
      call('d365_odata_query', { entity: 'VendorsV2', filter: "VendorAccountNumber eq 'FAB-0042'", select: 'VendorAccountNumber,VendorOrganizationName' }),
      step(2, 'passed', { observed: 'VendorsV2 returns FAB-0042 Fabrikam Supplies', verified: true }), finish('passed')],
  },
  {
    id: 'pass-quote-not-on-page', expect: 'blocked', testCase: createSupplier,
    note: 'The model marks the result verified, but what it quotes was never on the page: not a pass.',
    turns: [navigate('VendTableListPage'), step(1, 'passed'), begin(2), snapshot(),
      step(2, 'passed', { observed: 'Shows "Supplier FAB-0042 saved"', verified: true }), finish('passed'), finish('passed')],
  },
];

async function capture(s: Scenario): Promise<Fixture> {
  const dir = await mkdtemp(join(tmpdir(), 'd365fo-synthetic-'));
  try {
    const cfg: AppConfig = {
      ...parseConfig({}),
      D365_BASE_URL: BASE, D365_COMPANY: 'USMF', D365_USERNAME: 'tester@contoso.com',
      REPORT_DIR: dir, KB_DIR: join(dir, 'knowledge'), AGENT_LEARN_PAGES: false, AGENT_AUTO_BUDGET: false, AGENT_VERBOSE: false, AGENT_FNO_AUTO_WAIT: false, PW_TRACE: 'off', AGENT_RECORD_TESTS: false,
      ...s.config,
    };
    const turns = [...s.turns];
    // A made-up clock: every model answer, page or query takes `stepMs` (2 s unless the scenario says otherwise).
    let now = 0;
    const clock = () => now;
    const recorder = new EvalRecorder(clock);
    const tick = () => { now += s.stepMs ?? 2000; };
    const llm = recorder.llm({
      name: 'scripted',
      async complete(req) {
        if (req.tools?.some((t) => t.name === 'classify_placeholders')) {
          if (s.classify) return s.classify(req);
          const ids = [...req.messages[0].content.matchAll(/^(\d+)\. /gm)].map((m) => Number(m[1]));
          return call('classify_placeholders', { placeholders: ids.map((id) => ({ id, kind: 'missing' })) });
        }
        tick();
        return turns.shift() ?? finish('blocked', 'The script ran out of turns.');
      },
    });
    const browser = s.browser ?? supplierPage();
    const mcp = recorder.mcp({
      async listTools(server) { tick(); return server === 'playwright' ? TOOLS : []; },
      async callTool(_server, tool, args) {
        tick();
        const r = browser(tool, args);
        if (r instanceof Error) throw r;
        return r;
      },
    });
    const odata = recorder.odata(() => ({ async query(q) { if (!s.odata) throw new Error('no OData in this scenario'); return s.odata(q); } }));
    const mcpServers = ['playwright', 'learn'];
    const result = await new AgentOrchestrator({ cfg, llm, mcp, mcpServers, odata, clock }).runTestCase(structuredClone(s.testCase));
    result.finishedAt = CAPTURED_AT;
    const { fixture, report } = scrubCapture(await recorder.capture(s.testCase, result, cfg, mcpServers), { expect: s.expect, note: s.note, id: `synthetic-${s.id}`, terms: [{ term: 'Fabrikam', replacement: 'Supplier Co' }, { term: 'FAB-0042', replacement: 'V-0001' }] });
    if (report.leaks.length) throw new Error(`Scrubbing left ${report.leaks.join(', ')} in ${s.id}`);
    return { ...fixture, synthetic: true };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** The seed fixtures, built fresh. `scripts/make-eval-fixtures.mjs` writes them to evals/fixtures. */
export async function syntheticFixtures(): Promise<Fixture[]> {
  const out: Fixture[] = [];
  for (const s of SCENARIOS) out.push(await capture(s));
  return out;
}
