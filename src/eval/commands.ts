import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import type { AppConfig } from '../config/index.js';
import { SECRET_NAME } from '../config/dotenv-check.js';
import { SECRET_KEYS } from '../d365fo/login.js';
import type { StepStatus } from '../testing/types.js';
import { isOutcome, type Capture } from './fixture.js';
import { parseTerms, scrubCapture, type ScrubReport } from './scrub.js';

export const DEFAULT_FIXTURE_DIR = 'evals/fixtures';

export function fixtureDir(env: NodeJS.ProcessEnv = process.env): string {
  return env.AGENT_EVAL_DIR?.trim() || DEFAULT_FIXTURE_DIR;
}

export interface ScrubFileOptions {
  expect: string;
  out?: string;
  termsFile?: string;
  keep?: string[];
  id?: string;
  note?: string;
  /** The current settings, for secret values to look for. */
  cfg?: Partial<AppConfig>;
}

/** Every configured value that is a credential, to make sure none ended up in a page or a model answer. */
export function secretValues(cfg: Partial<AppConfig> = {}): string[] {
  const values = new Set<string>();
  for (const [key, value] of Object.entries(cfg)) {
    if (typeof value !== 'string' || !value.trim()) continue;
    if (SECRET_NAME.test(key) || (SECRET_KEYS as readonly string[]).includes(key)) values.add(value.trim());
  }
  return [...values];
}

/**
 * Scrubs one capture into a fixture file. Refuses (writing nothing) when a known name is still in the result.
 * Returns the path written and what was replaced.
 */
export async function scrubFile(input: string, opts: ScrubFileOptions): Promise<{ file: string; report: ScrubReport }> {
  const expect = opts.expect.trim().toLowerCase();
  if (!isOutcome(expect)) throw new Error('--expect takes passed, failed, skipped or blocked: the verdict you know is right for this run.');
  const capture = JSON.parse(await readFile(input, 'utf8')) as Capture;
  if (capture.kind !== 'capture') throw new Error(`${input} is not a capture made with \`run --capture\`.`);
  const terms = opts.termsFile ? parseTerms(await readFile(opts.termsFile, 'utf8')) : [];
  const { fixture, report } = scrubCapture(capture, {
    expect: expect as StepStatus, note: opts.note, id: opts.id, terms, keep: opts.keep, secrets: secretValues(opts.cfg),
  });
  if (report.leaks.length) {
    throw new Error(`Not written: after scrubbing, the fixture still contains a ${report.leaks.join(', ')}. Add the word to --keep if it is safe, or report the case.`);
  }
  const dir = resolve(opts.out ?? fixtureDir());
  await mkdir(dir, { recursive: true });
  const file = join(dir, `${fixture.id.replace(/[^A-Za-z0-9.-]+/g, '-').replace(/^-+|-+$/g, '') || 'fixture'}.json`);
  await writeFile(file, JSON.stringify(fixture, null, 2) + '\n', 'utf8');
  return { file, report };
}

export function describeScrub(r: ScrubReport): string[] {
  const lines = r.replaced.map((x) => `  ${x.label}: ${x.count}`);
  if (r.imagesRemoved) lines.push(`  images removed: ${r.imagesRemoved}`);
  return lines.length ? lines : ['  nothing needed replacing'];
}

/** The settings that choose and shape the model, for `eval --with-model`. */
export function modelSettings(cfg: AppConfig): Partial<AppConfig> {
  return Object.fromEntries(Object.entries(cfg).filter(([k]) => k.startsWith('LLM_') || k.startsWith('ANTHROPIC_') || k.startsWith('OPENAI'))) as Partial<AppConfig>;
}
