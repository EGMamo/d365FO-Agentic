/**
 * What the request may contain for a given Claude model name. Names come from Settings, so they can be a direct
 * Claude ID (`claude-opus-5-5`), a dated one (`claude-opus-4-5-20251101`), a cloud form
 * (`us.anthropic.claude-sonnet-4-6`, `claude-opus-4-5@20251101`) or a gateway alias that names no Claude model at
 * all. An unrecognised name gets the most cautious answer: send only what someone configured.
 */

export type Effort = 'low' | 'medium' | 'high' | 'xhigh' | 'max';
export const EFFORTS: readonly Effort[] = ['low', 'medium', 'high', 'xhigh', 'max'];

/** The temperature these runs used before; kept for models that still accept one. */
export const LEGACY_TEMPERATURE = 0.1;

interface ClaudeModel {
  family: 'opus' | 'sonnet' | 'haiku' | 'fable' | 'mythos';
  /** 4.5 for claude-opus-4-5, 5 for claude-opus-5. */
  version: number;
}

export function parseClaudeModel(model: string | undefined): ClaudeModel | undefined {
  // A minor version has one or two digits; a date suffix (20251101) is not a minor version.
  const m = /claude-(opus|sonnet|haiku|fable|mythos)-(\d{1,2})(?:-(\d{1,2})(?!\d))?/i.exec(model ?? '');
  if (!m) return undefined;
  return { family: m[1].toLowerCase() as ClaudeModel['family'], version: Number(m[2]) + (m[3] ? Number(m[3]) / 10 : 0) };
}

/** Claude 4.7 and later, Fable and Mythos reject `temperature`, `top_p` and `top_k` with a 400. */
export function rejectsSampling(model: string | undefined): boolean {
  const c = parseClaudeModel(model);
  if (!c) return false;
  return c.family === 'fable' || c.family === 'mythos' || c.version >= 4.7;
}

/** Earlier Claude models that accept a temperature (Opus 4.5 and 4.6, Sonnet 4.6, Haiku 4.5). */
function acceptsSampling(model: string | undefined): boolean {
  return Boolean(parseClaudeModel(model)) && !rejectsSampling(model);
}

/**
 * The temperature to send, or undefined to send none. A configured value goes to every model that accepts one; with
 * none configured, earlier Claude models keep the low temperature these runs always used, and an unrecognised
 * gateway model gets none, because the gateway may route it to a model that rejects it.
 */
export function temperatureFor(model: string | undefined, configured: number | undefined): number | undefined {
  if (rejectsSampling(model)) return undefined;
  if (configured !== undefined) return configured;
  return acceptsSampling(model) ? LEGACY_TEMPERATURE : undefined;
}

/** `output_config.effort`: Opus 4.5 and later, Sonnet 4.6 and later, Haiku 5 and later, Fable and Mythos. */
export function supportsEffort(model: string | undefined): boolean {
  const c = parseClaudeModel(model);
  if (!c) return false;
  if (c.family === 'fable' || c.family === 'mythos') return true;
  if (c.family === 'opus') return c.version >= 4.5;
  if (c.family === 'sonnet') return c.version >= 4.6;
  return c.version >= 5;
}

/**
 * The effort to send to this model, or undefined to send none. Not every model takes every level: `xhigh` arrived
 * with Opus 4.7 and Sonnet 5, and `max` with Opus 4.6 and Sonnet 4.6. A level the model lacks is lowered to `high`,
 * the top level every effort-capable model takes, rather than letting the request fail.
 */
export function effortFor(model: string | undefined, effort: Effort | undefined): Effort | undefined {
  if (!effort || !supportsEffort(model)) return undefined;
  const c = parseClaudeModel(model)!;
  const open = c.family === 'fable' || c.family === 'mythos' || c.family === 'haiku';
  const takesMax = open || c.version >= 4.6;
  const takesXhigh = open || (c.family === 'opus' ? c.version >= 4.7 : c.version >= 5);
  if (effort === 'max' && !takesMax) return 'high';
  if (effort === 'xhigh' && !takesXhigh) return 'high';
  return effort;
}

/** Models that answer a forced tool choice (`any`, or a named tool) with a 400. */
export function rejectsForcedToolChoice(model: string | undefined): boolean {
  const c = parseClaudeModel(model);
  if (!c) return false;
  if (c.family === 'fable' || c.family === 'mythos') return c.version >= 5.1;
  if (c.family === 'opus' || c.family === 'sonnet') return c.version >= 5.5;
  return false;
}

/** Models Anthropic has announced will stop answering, with the date. */
const RETIRING: Array<{ family: ClaudeModel['family']; version: number; date: string }> = [
  { family: 'opus', version: 4.5, date: '2027-01-22' },
];

/** The date a deprecated model stops answering, or undefined. */
export function retirementDate(model: string | undefined): string | undefined {
  const c = parseClaudeModel(model);
  if (!c) return undefined;
  return RETIRING.find((r) => r.family === c.family && r.version === c.version)?.date;
}

/** One sentence warning that the model is retiring or retired, or undefined. */
export function retirementWarning(model: string | undefined, now = new Date()): string | undefined {
  const date = retirementDate(model);
  if (!date) return undefined;
  const past = now.getTime() >= Date.parse(`${date}T00:00:00Z`);
  return `Model ${model} ${past ? 'was retired on' : 'retires on'} ${date}${past ? '' : ' and will then stop answering'}. Choose a current model such as claude-opus-5-5.`;
}
