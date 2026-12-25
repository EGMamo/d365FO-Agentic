import type { LlmTool } from '../llm/types.js';

const STEP_VERDICT_PROPERTIES = {
  index: { type: 'integer', description: '1-based step index' },
  status: { type: 'string', enum: ['passed', 'failed', 'skipped', 'blocked'] },
  observed: { type: 'string', description: 'What actually happened' },
  errorMessage: { type: 'string' },
  cause: {
    type: 'string',
    enum: ['not_found', 'no_access', 'sign_in', 'missing_data', 'other'],
    description:
      'Why a failed or blocked step could not be done. not_found: a page, menu item, path or record named in the test case does not exist. no_access: the user lacks permission. sign_in: sign-in needs MFA or was refused. missing_data: the test case leaves a value it needs unset (a TBC placeholder for existing data or setup). These stop pointless retries.',
  },
  verified: {
    type: 'boolean',
    description:
      'Required when status is "passed" and the step has an expected result. true only if you checked the expected result against a fresh page snapshot (copy the text or value that shows it into `observed` in double quotes, exactly as shown); false if you could not check it.',
  },
  independent: {
    type: 'boolean',
    description:
      'For a failed step after an earlier step was blocked: true only if this failure is a product defect of its own, not a consequence of the blocked step (a record that was never saved cannot be found). Without it, such a failure is recorded as blocked.',
  },
};

/** The tools the run itself answers: step bookkeeping, recorded values and the final verdict. */
export const LOCAL_TOOLS: LlmTool[] = [
  {
    name: 'begin_step',
    description: 'Mark the 1-based test step you are starting. Successful allowlisted Playwright calls that follow are recorded under this step for optional standalone replay.',
    inputSchema: { type: 'object', required: ['index'], properties: { index: { type: 'integer', description: '1-based step index' } } },
  },
  {
    name: 'capture_value',
    description: 'Read a non-secret value created by F&O (for example a new document number) from a data-dyn-controlname control. The app constructs and executes the Playwright read; never provide JavaScript. Use mode value for an input field or text for text content.',
    inputSchema: { type: 'object', required: ['name', 'control', 'mode'], properties: { name: { type: 'string', description: 'Variable identifier, e.g. salesOrderId' }, control: { type: 'string', description: 'Exact D365 data-dyn-controlname, e.g. SalesTable_SalesId' }, mode: { type: 'string', enum: ['value', 'text'] } } },
  },
  {
    name: 'report_step',
    description:
      'Record the verdict for a single test step. Call this immediately after observing the result of each step.',
    inputSchema: { type: 'object', required: ['index', 'status'], properties: STEP_VERDICT_PROPERTIES },
  },
  {
    name: 'report_steps',
    description:
      'Record the verdicts of several steps in one call, e.g. a run of steps that are blocked or skipped for the same reason. Each entry takes the same fields as report_step.',
    inputSchema: {
      type: 'object',
      required: ['steps'],
      properties: {
        steps: { type: 'array', items: { type: 'object', required: ['index', 'status'], properties: STEP_VERDICT_PROPERTIES } },
      },
    },
  },
  {
    name: 'record_value',
    description:
      'Save a value created or discovered during this case so later steps of this case and the report can use it. Never store secrets. Use `recall_values` to read them back.',
    inputSchema: {
      type: 'object',
      required: ['key', 'value'],
      properties: { key: { type: 'string' }, value: { type: 'string' } },
    },
  },
  {
    name: 'recall_values',
    description:
      'Return every value saved with record_value in this test case.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'finish_test',
    description: 'End the test case with an overall verdict and summary.',
    inputSchema: {
      type: 'object',
      required: ['outcome'],
      properties: {
        outcome: { type: 'string', enum: ['passed', 'failed', 'skipped', 'blocked'] },
        summary: { type: 'string' },
        errorMessage: { type: 'string' },

      },
    },
  },

];

export const PAGE_NOTE_TOOL_NAME = 'd365_page_note';
export const PAGE_NOTE_TOOL: LlmTool = {
  name: PAGE_NOTE_TOOL_NAME,
  description:
    'Save a short, reusable fact about the F&O form the browser is on now, e.g. "Vendor group is on the General FastTab; expand it first" or "Save shows a confirmation dialog". It is shown the next time any test opens this form. Generic facts only: never data values, names or secrets.',
  inputSchema: { type: 'object', required: ['note'], properties: { note: { type: 'string' } } },
};
