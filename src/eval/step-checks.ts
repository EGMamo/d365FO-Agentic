import { normalizeStepStatus } from '../agent/step-verdicts.js';
import type { AppConfig } from '../config/index.js';
import { withoutProviderContent, type LlmCompleteRequest, type LlmCompleteResponse, type LlmProvider } from '../llm/types.js';
import type { StepStatus } from '../testing/types.js';
import type { Fixture } from './fixture.js';
import { rebuild, replayFixture } from './replay.js';

/**
 * One step of a recorded run, judged on its own. The model gets what the agent had read when it first reported the
 * step (the current prompt and tools over the recorded history) and gives the verdict. It does not navigate, so a
 * score shows how it judges and not how well the recording fits the path it takes.
 */
export interface StepCheck {
  /** `<fixture id>#step<index>` */
  id: string;
  step: number;
  expected: StepStatus;
  request: LlmCompleteRequest;
}

export interface StepAnswer {
  /** Missing when the model gave no verdict for the step. */
  status?: StepStatus;
  verified?: boolean;
  observed?: string;
}

type Reported = { index?: unknown; status?: unknown; verified?: unknown; observed?: unknown };

/** The verdict an answer reports for a step, in either of the two reporting tools. */
function reportOf(res: LlmCompleteResponse, step: number): Reported | undefined {
  const reports = res.toolCalls.flatMap((c): unknown[] => (c.name === 'report_step' ? [c.arguments] : c.name === 'report_steps' && Array.isArray(c.arguments.steps) ? c.arguments.steps : []));
  return (reports as Array<Reported | null>).find((r) => Number(r?.index) === step) ?? undefined;
}

/**
 * The steps whose right verdict a person confirmed: the ones the fixture lists, or every step of a case confirmed as
 * passed. The other steps of a failed or blocked case are not known to be right, so they are left out.
 */
export function confirmedSteps(f: Fixture): Array<[number, StepStatus]> {
  if (f.expected.steps) return f.expected.steps;
  return f.expected.outcome === 'passed' ? f.testCase.steps.map((s) => [s.index, 'passed']) : [];
}

const ask = (step: number) =>
  `The reading for step ${step} is done. Judge step ${step} now, only on what was read above: call report_step once, for step ${step}, and no other tool.`;

/** Replays the recorded answers, free, and keeps the request that led to each confirmed step's first report. */
export async function stepChecks(f: Fixture, llmConfig: Partial<AppConfig> = {}): Promise<{ checks: StepCheck[]; problems: string[] }> {
  const wanted = new Map(confirmedSteps(f));
  const answers = f.events.flatMap((e) => (e.type === 'model' ? [e] : []));
  const found = new Map<number, StepCheck>();
  let next = 0;
  const recorded: LlmProvider = {
    name: 'recording',
    async complete(req) {
      const answer = answers[next++];
      // A failed call keeps its place: the run carried on after it, and skipping it would shift every later answer.
      if (answer?.error) throw rebuild(answer.error);
      const res = answer?.response;
      if (!res) throw new Error('Replay: no recorded model answer is left.');
      for (const [step, expected] of wanted) {
        if (found.has(step) || !reportOf(res, step)) continue;
        const { signal: _signal, ...rest } = req;
        // Reasoning is signed for the text it was given with, which scrubbing changed.
        const messages = [...withoutProviderContent(structuredClone(req.messages)), { role: 'user' as const, content: ask(step) }];
        found.set(step, { id: `${f.id}#step${step}`, step, expected, request: { ...structuredClone(rest), messages } });
      }
      return structuredClone(res);
    },
  };
  const { error } = await replayFixture(f, { llm: recorded, llmConfig });
  const problems = [...wanted.keys()].filter((s) => !found.has(s)).map((s) => `${f.id}: step ${s} has no recorded report${error ? ` (${error})` : ''}`);
  return { checks: [...found.values()].sort((a, b) => a.step - b.step), problems };
}

export async function judgeStep(check: StepCheck, llm: LlmProvider): Promise<StepAnswer> {
  const r = reportOf(await llm.complete(check.request), check.step);
  const status = normalizeStepStatus(r?.status);
  if (!r || !status) return {};
  return { status, verified: r.verified === true, ...(typeof r.observed === 'string' ? { observed: r.observed } : {}) };
}
