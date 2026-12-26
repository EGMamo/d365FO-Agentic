#!/usr/bin/env node
// Runs one hill-climbing round of the F&O test agent against recorded runs, and compares rounds.
// It drives the app's own replay code (src/eval/replay.ts) and adds what `eval --with-model` leaves out: repeats,
// transcripts, token use, the model that really answered, and outages kept apart from verdicts.
// The files it writes follow the layout of the claude-api skill's hillclimb guide, so its report builder reads them.
//
//   node round.mjs plan    --flow F --variant V [options]   what would run; no model call
//   node round.mjs run     --flow F --variant V [options]   the round itself; spends model calls
//   --by step (default): judge each confirmed step on the pages recorded for it; --by case: drive the whole case again
//   node round.mjs compare --flow F --variant V [--against baseline]
import { AsyncLocalStorage } from 'node:async_hooks';
import { execSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '../../../..');
const FLOWS = join(ROOT, 'evals', 'private', 'hillclimb');

const { positionals: [command], values: opt } = parseArgs({
  allowPositionals: true,
  options: {
    flow: { type: 'string' }, variant: { type: 'string' }, against: { type: 'string', default: 'baseline' },
    fixtures: { type: 'string', default: 'evals/private' }, reps: { type: 'string', default: '3' },
    case: { type: 'string' }, set: { type: 'string', multiple: true, default: [] },
    'max-usd': { type: 'string' }, by: { type: 'string' },
    profile: { type: 'string' }, // read by the app's own settings loader
  },
});

const stop = (message) => { console.error(message); process.exit(2); };
const sha = (text) => createHash('sha256').update(text).digest('hex').slice(0, 16);
const readJson = (file) => JSON.parse(readFileSync(file, 'utf8'));
const readRows = (file) => (existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
const mean = (xs) => xs.reduce((a, b) => a + b, 0) / xs.length;
const pct = (x) => `${(x * 100).toFixed(1)}%`;
const safeName = (id) => id.replace(/[^A-Za-z0-9.-]+/g, '-');

if (!['plan', 'run', 'compare'].includes(command)) stop('Usage: round.mjs plan|run|compare --flow <name> --variant <baseline|v1|...>');
for (const key of ['flow', 'variant', 'against']) if (!/^[A-Za-z0-9][A-Za-z0-9-]*$/.test(opt[key] ?? '')) stop(`--${key} takes letters, digits and dashes.`);
const reps = Number(opt.reps);
if (!Number.isInteger(reps) || reps < 1) stop('--reps takes a whole number from 1.');
const maxUsd = opt['max-usd'] === undefined ? undefined : Number(opt['max-usd']);
if (maxUsd !== undefined && !(maxUsd > 0)) stop('--max-usd takes an amount in US dollars.');
if (command === 'run' && maxUsd === undefined) stop('run spends model credits: give the agreed limit for the whole flow with --max-usd.');
if (opt.by !== undefined && !['step', 'case'].includes(opt.by)) stop('--by takes step or case.');
process.chdir(ROOT); // the app reads .env from here
const flowDir = join(FLOWS, opt.flow);
const statePath = join(flowDir, '_state.json');

if (command === 'compare') compare();
else await round();

async function round() {
  // The app runs from dist/: without a build, an edit to src/ would score the old code.
  execSync('npm run build', { cwd: ROOT, stdio: ['ignore', 'ignore', 'inherit'] });
  const load = (path) => import(pathToFileURL(join(ROOT, 'dist', path)).href);
  const [{ loadConfig }, { loadFixtures }, { modelSettings }, { replayFixture }, { stepChecks, judgeStep }, { createLlmProvider }, { priceFor, callCost }, { configureNetwork }] = await Promise.all(
    ['config/index.js', 'eval/fixture.js', 'eval/commands.js', 'eval/replay.js', 'eval/step-checks.js', 'llm/index.js', 'llm/pricing.js', 'net/network.js'].map(load));

  const fixtureDir = resolve(ROOT, opt.fixtures);
  if (!existsSync(fixtureDir)) stop(`No folder ${fixtureDir}. Capture and scrub real runs first (docs/eval.md).`);
  const loaded = await loadFixtures(fixtureDir);
  const broken = loaded.filter((l) => !l.fixture);
  if (broken.length) stop(broken.map((b) => `${b.file}: ${b.problem}`).join('\n'));
  const all = loaded.map((l) => l.fixture);
  const usable = all.filter((f) => !f.synthetic);
  if (!usable.length) stop(`${all.length} fixture(s) in ${fixtureDir}, all synthetic. Their verdicts come from scripted answers, so they cannot score a model.`);

  // Settings a round may change. They lie over the fixture's own settings, which otherwise win over .env and defaults.
  const changed = {};
  for (const pair of opt.set) {
    const [, key, value] = /^([A-Z][A-Z0-9_]*)=(.*)$/s.exec(pair) ?? stop(`--set takes NAME=value, not ${pair}`);
    if (!/^(LLM|AGENT)_/.test(key)) stop(`--set changes LLM_* and AGENT_* settings only, not ${key}.`);
    process.env[key] = value;
    changed[key] = value;
  }
  configureNetwork();
  const cfg = loadConfig();
  for (const key of Object.keys(changed)) if (!(key in cfg)) stop(`${key} is not a setting of this app.`);
  const settings = { ...modelSettings(cfg), ...Object.fromEntries(Object.keys(changed).map((k) => [k, cfg[k]])) };
  const price = priceFor(cfg.LLM_MODEL, cfg.LLM_PRICE);

  if (!existsSync(statePath) && opt.case) stop('Run the baseline on every case first; --case is for checking a later change.');
  // Flows started before --by existed drove whole cases.
  const saved = existsSync(statePath) ? readJson(statePath) : undefined;
  const by = saved ? saved.by ?? 'case' : opt.by ?? 'step';
  if (opt.by && opt.by !== by) stop(`This flow is judged by ${by}. Start a new --flow to judge by ${opt.by}.`);
  const units = by === 'case' ? usable : [];
  if (by === 'step') {
    const problems = [];
    for (const f of usable) {
      const made = await stepChecks(f, settings);
      problems.push(...made.problems);
      units.push(...made.checks.map((check) => ({ id: check.id, testCase: f.testCase, expected: { outcome: check.expected }, check })));
    }
    if (problems.length) stop(problems.join('\n'));
    if (!units.length) stop('No fixture has a step with a confirmed verdict (expected.steps, or a case confirmed as passed).');
  }
  const state = saved ?? newState(units, by);
  if (!opt.case && reps !== state.reps) stop(`This flow runs each case ${state.reps} time(s). Use --reps ${state.reps}, or start a new --flow.`);
  const known = new Set([...state.train_ids, ...state.test_ids]);
  const strangers = units.filter((f) => !known.has(f.id));
  if (strangers.length || known.size !== units.length) stop(`The fixtures changed since this flow was split (${known.size} then, ${units.length} now). Start a new --flow.`);
  const cases = opt.case ? units.filter((f) => f.id === opt.case) : units;
  if (!cases.length) stop(`No fixture has the id ${opt.case}.`);
  if (opt.case && state.test_ids.includes(opt.case)) stop(`${opt.case} is a test case: check a change on a train case.`);

  // What decides a score. Rows of one variant must all come from the same code, cases and settings.
  const fingerprint = {
    app: sha(treeText('src')), judge: sha(treeText('src/eval') + readFileSync(fileURLToPath(import.meta.url), 'utf8')),
    lock: sha(readFileSync(join(ROOT, 'package-lock.json'), 'utf8')), fixtures: sha(JSON.stringify(usable)),
    model: cfg.LLM_MODEL, effort: cfg.LLM_EFFORT ?? 'model default', format: cfg.LLM_API_FORMAT,
    settings: sha(JSON.stringify(Object.entries(settings).filter(([k]) => !/API_KEY|AUTH_TOKEN/.test(k)).sort())), changed,
  };
  const dir = join(flowDir, opt.variant);
  const summaryPath = join(dir, 'summary.json');
  const before = existsSync(summaryPath) ? readJson(summaryPath) : undefined;
  if (before && JSON.stringify(before.fingerprint) !== JSON.stringify(fingerprint)) stop(`${opt.variant} was started with other code, cases or settings. Use a new --variant.`);

  const done = new Set(readRows(join(dir, 'results.jsonl')).map((r) => `${r.prompt_id}#${r.rep}`));
  const todo = cases.flatMap((f) => Array.from({ length: reps }, (_, rep) => ({ f, rep }))).filter(({ f, rep }) => !done.has(`${f.id}#${rep}`));
  console.log([
    `${opt.flow}/${opt.variant}: ${cases.length} ${by}(s) x ${reps} rep(s), ${todo.length} still to run`,
    `  model ${fingerprint.model}, effort ${fingerprint.effort}, ${fingerprint.format} format${opt.set.length ? `, ${opt.set.join(' ')}` : ''}`,
    `  split: ${state.train_ids.length} train, ${state.test_ids.length} test (test verdicts: ${verdictMix(units, state.test_ids)})`,
    `  price: ${price ? `${price.source}, $${price.input}/$${price.output} per million tokens in/out` : 'unknown for this model; set LLM_PRICE to see cost'}`,
    `  key: ${cfg.ANTHROPIC_API_KEY || cfg.ANTHROPIC_AUTH_TOKEN ? 'set' : 'MISSING: set ANTHROPIC_API_KEY or ANTHROPIC_AUTH_TOKEN in the environment (a key the desktop app saved encrypted cannot be read here)'}`,
    `  cost so far in this flow: ${spentText()}; this command: ${estimate(todo.length)}`,
  ].join('\n'));
  const testCases = new Set(units.map((f) => f.testCase.id)).size;
  if (testCases < 10) console.log(`  warning: ${testCases} test cases are too few to tell a change from noise.`);
  if (command === 'plan') return;
  if (!price) stop('--max-usd needs a price: set LLM_PRICE.');

  mkdirSync(join(dir, 'traces'), { recursive: true });
  if (!existsSync(statePath)) writeFileSync(statePath, JSON.stringify(state, null, 2) + '\n');
  if (!before) writeFileSync(summaryPath, JSON.stringify({ description: opt.variant, model: cfg.LLM_MODEL, fingerprint }, null, 2) + '\n');

  // The provider does not report which model answered, and a gateway may route elsewhere: read it from the reply.
  const current = new AsyncLocalStorage();
  const plainFetch = globalThis.fetch;
  globalThis.fetch = async (...args) => {
    const res = await plainFetch(...args);
    const model = await res.clone().json().then((b) => b?.model, () => undefined);
    if (model) current.getStore()?.served.add(model);
    return res;
  };
  const provider = createLlmProvider(cfg);

  for (const [n, { f, rep }] of todo.entries()) {
    if (spent() >= maxUsd) stop(`Stopped at the $${maxUsd} limit with ${todo.length - n} run(s) left. The same command continues it.`);
    const log = { served: new Set(), trace: [], failure: undefined, refusals: 0, calls: 0, cost: 0, usage: { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } };
    const started = Date.now();
    const llm = watched(provider, log, price, callCost);
    const result = await current.run(log, () => (f.check ? judged(f.check, llm, judgeStep) : replayFixture(f, { llm, llmConfig: settings })));
    const row = {
      prompt_id: f.id, rep, prompt: `${f.testCase.title}\n${f.testCase.steps.filter((s) => !f.check || s.index === f.check.step).map((s) => `${s.index}. ${s.action}${s.expected ? ` (expected: ${s.expected})` : ''}`).join('\n')}`,
      tags: [f.expected.outcome, f.testCase.module ?? 'no module'], model: [...log.served].join(', ') || 'not reported',
      latency_s: (Date.now() - started) / 1000, tool_calls: log.calls, usage: log.usage, ...(log.unmetered ? {} : { cost_usd: log.cost }),
    };
    const failure = log.failure ?? result.error;
    const got = result.verdict?.outcome;
    const line = `${n + 1}/${todo.length} ${f.id} rep ${rep}`;
    if (failure) {
      // An outage ends a case as "blocked", which could match the expected verdict. It is never a result.
      appendFileSync(join(dir, 'errors.jsonl'), JSON.stringify({ ...row, class: 'provider', error: failure }) + '\n');
      console.log(`${line}: NOT SCORED, ${failure}`);
      if (log.unmetered) stop('Stopped: without token counts the dollar limit cannot be kept.');
      continue;
    }
    const off = log.trace.filter((t) => t.role === 'tool_result' && /Replay: .* is not in the recording/.test(t.content)).length;
    writeFileSync(join(dir, 'traces', `${safeName(f.id)}_rep${rep}.json`), JSON.stringify(log.trace, null, 2) + '\n');
    appendFileSync(join(dir, 'results.jsonl'), JSON.stringify({
      ...row,
      grade: { correct: Number(got === f.expected.outcome), false_pass: Number(got === 'passed' && f.expected.outcome !== 'passed'), false_fail: Number(f.expected.outcome === 'passed' && got !== 'passed'), off_recording: off, mismatched_calls: result.divergences.length },
      meta: { expected: f.expected.outcome, got: got ?? 'no verdict', ...result.answer, steps: result.verdict.steps, refusals: log.refusals, ...(result.verdict.errorMessage ? { error: result.verdict.errorMessage } : {}) },
    }) + '\n');
    console.log(`${line}: expected ${f.expected.outcome}, got ${got ?? 'no verdict'}${off ? `, ${off} call(s) off the recording` : ''}`);
  }
  const missing = todo.filter(({ f, rep }) => !readRows(join(dir, 'results.jsonl')).some((r) => r.prompt_id === f.id && r.rep === rep)).length;
  if (missing) stop(`${missing} run(s) have no result. The same command tries them again.`);
  console.log(`Cost so far in this flow: ${spentText()}`);
}

/** One step's verdict in the shape a whole replayed case has. A model that gives none is wrong, not an outage. */
async function judged(check, llm, judgeStep) {
  try {
    const { status, ...answer } = await judgeStep(check, llm);
    return { verdict: { outcome: status, steps: status ? [[check.step, status]] : [] }, answer, divergences: [] };
  } catch (e) {
    return { error: `${e.name}: ${e.message}`, divergences: [] };
  }
}

/** The provider, with every call written down. A call the case itself cancelled (its time limit) is not a failure. */
function watched(provider, log, price, callCost) {
  const seen = new Map();
  return {
    name: provider.name,
    async complete(req) {
      const key = req.system ?? '';
      let from = seen.get(key);
      if (from === undefined) log.trace.push({ role: 'system', content: `${key}\n\nTools:\n${JSON.stringify(req.tools ?? [], null, 2)}` });
      if (from === undefined || from > req.messages.length) from = 0;
      for (const m of req.messages.slice(from)) if (m.role !== 'assistant') log.trace.push({ role: m.role === 'tool' ? 'tool_result' : 'user', content: m.content, ...(m.toolName ? { name: m.toolName } : {}) });
      seen.set(key, req.messages.length);
      let res;
      try {
        res = await provider.complete(req);
      } catch (e) {
        if (!req.signal?.aborted) log.failure = `${e.name}: ${e.message}`;
        throw e;
      }
      if (!res.usage?.inputTokens && !res.usage?.cacheReadTokens && !res.usage?.cacheWriteTokens) {
        log.unmetered = true;
        log.failure = 'the AI service reported no token use';
        throw new Error(log.failure);
      }
      log.usage.input_tokens += res.usage?.inputTokens ?? 0;
      log.usage.output_tokens += res.usage?.outputTokens ?? 0;
      log.usage.cache_read_input_tokens += res.usage?.cacheReadTokens ?? 0;
      log.usage.cache_creation_input_tokens += res.usage?.cacheWriteTokens ?? 0;
      log.cost += callCost(res.usage, price);
      if (res.stopReason === 'refusal') log.refusals++;
      if (res.text) log.trace.push({ role: 'assistant', content: res.text });
      for (const c of res.toolCalls) log.trace.push({ role: 'tool_call', name: c.name, content: JSON.stringify(c.arguments) });
      log.calls += res.toolCalls.length;
      return res;
    },
  };
}

/** Half the test cases to each side, by expected verdict. Runs of one test case stay together, or the test side leaks. */
function newState(fixtures, by) {
  const groups = new Map();
  for (const f of fixtures) groups.set(f.testCase.id, [...(groups.get(f.testCase.id) ?? []), f]);
  const strata = new Map();
  for (const [id, fs] of groups) strata.set(fs[0].expected.outcome, [...(strata.get(fs[0].expected.outcome) ?? []), { id, fs }]);
  const sides = { train: [], test: [] };
  let next = 0;
  for (const outcome of [...strata.keys()].sort()) {
    const ordered = strata.get(outcome).sort((a, b) => (sha(`${opt.flow}:${a.id}`) < sha(`${opt.flow}:${b.id}`) ? -1 : 1));
    for (const g of ordered) sides[next++ % 2 ? 'test' : 'train'].push(...g.fs.map((f) => f.id));
  }
  return {
    current_round: 0, by, reps, goal: { target: 'correct', direction: 'higher', hold: ['false_pass'] },
    train_ids: sides.train.sort(), test_ids: sides.test.sort(),
    test_case_of: Object.fromEntries(fixtures.map((f) => [f.id, f.testCase.id])),
    metrics: [
      { id: 'correct', kind: 'binary', label: 'Right verdict' }, { id: 'false_pass', kind: 'binary', label: 'False pass', better: 'lower' },
      { id: 'false_fail', kind: 'binary', label: 'False fail', better: 'lower' }, { id: 'off_recording', kind: 'float', label: 'Off recording', better: 'lower' },
      { id: 'mismatched_calls', kind: 'float', label: 'Mismatched', better: 'lower' },
    ],
    perf_fields: [{ id: 'cost_usd', label: 'Cost', unit: '$' }, { id: 'tool_calls', label: 'Tool calls' }],
  };
}

function verdictMix(fixtures, ids) {
  const counts = {};
  for (const f of fixtures) if (ids.includes(f.id)) counts[f.expected.outcome] = (counts[f.expected.outcome] ?? 0) + 1;
  return Object.entries(counts).map(([k, n]) => `${n} ${k}`).join(', ') || 'none';
}

/** Every source file that can change a score: not the tests. */
function treeText(path) {
  const walk = (d) => readdirSync(d).sort().flatMap((n) => { const p = join(d, n); return statSync(p).isDirectory() ? walk(p) : [p]; });
  return walk(join(ROOT, path)).filter((p) => !p.endsWith('.test.ts')).map((p) => `${relative(ROOT, p)}\n${readFileSync(p, 'utf8')}`).join('\n');
}

function flowRows() {
  if (!existsSync(flowDir)) return [];
  return readdirSync(flowDir).flatMap((v) => ['results.jsonl', 'errors.jsonl'].flatMap((n) => readRows(join(flowDir, v, n))));
}
function spent() { return flowRows().reduce((sum, r) => sum + (r.cost_usd ?? 0), 0); }
function estimate(runs) {
  const priced = flowRows().filter((r) => r.cost_usd);
  return priced.length ? `about $${(mean(priced.map((r) => r.cost_usd)) * runs).toFixed(2)}, from this flow's average` : 'no estimate until some runs are done';
}
function spentText() {
  const unpriced = flowRows().filter((r) => r.cost_usd === undefined).length;
  return `$${spent().toFixed(2)}${unpriced ? ` plus ${unpriced} run(s) with no known price` : ''}`;
}

/**
 * Paired by test case: the same cases under both variants, so differences between cases do not count as noise. Several
 * recordings of one test case are averaged into one, since they are not independent evidence.
 */
function compare() {
  if (!existsSync(statePath)) stop(`No flow ${relative(ROOT, flowDir)}.`);
  const state = readJson(statePath);
  const load = (v) => ({ v, rows: readRows(join(flowDir, v, 'results.jsonl')), print: existsSync(join(flowDir, v, 'summary.json')) ? readJson(join(flowDir, v, 'summary.json')).fingerprint : undefined });
  const [a, b] = [load(opt.against), load(opt.variant)];
  for (const x of [a, b]) if (!x.rows.length) stop(`${x.v} has no results.`);
  if (['judge', 'lock', 'fixtures'].some((k) => a.print[k] !== b.print[k])) stop('The eval code, dependencies or fixtures differ between these variants, so their scores do not compare. Run the baseline again in a new flow.');
  // Every case and repeat must be there. Extra repeats from checking a change are left out.
  const wanted = [...state.train_ids, ...state.test_ids].flatMap((id) => Array.from({ length: state.reps }, (_, rep) => `${id}#${rep}`));
  for (const x of [a, b]) {
    const rows = new Map(x.rows.map((r) => [`${r.prompt_id}#${r.rep}`, r]));
    const missing = wanted.filter((k) => !rows.has(k));
    if (missing.length) stop(`${x.v} is incomplete: ${missing.length} of ${wanted.length} runs are missing, such as ${missing[0]}.`);
    x.rows = wanted.map((k) => rows.get(k));
  }
  const byCase = (rows, id, metric) => mean(rows.filter((r) => r.prompt_id === id).map((r) => r.grade[metric]));
  let clears = false;
  for (const [side, ids] of [['train', state.train_ids], ['test', state.test_ids]]) {
    if (!ids.length) continue;
    const groups = Object.values(Object.groupBy(ids, (id) => state.test_case_of[id]));
    const perGroup = (x) => groups.map((g) => mean(g.map((id) => byCase(x.rows, id, 'correct'))));
    const [was, now] = [perGroup(a), perGroup(b)];
    const diffs = now.map((v, i) => v - was[i]);
    const d = mean(diffs);
    const half = diffs.length > 1 ? 1.96 * Math.sqrt(diffs.reduce((s, x) => s + (x - d) ** 2, 0) / (diffs.length - 1) / diffs.length) : Infinity;
    console.log(`${side.padEnd(5)} right verdict ${pct(mean(was))} -> ${pct(mean(now))}, change ${d >= 0 ? '+' : ''}${pct(d)} (95% +/- ${Number.isFinite(half) ? pct(half) : 'unknown'}, ${groups.length} test case(s))`);
    if (side === 'test') clears = d - half > 0;
  }
  const newFalse = [...state.train_ids, ...state.test_ids].filter((id) => byCase(b.rows, id, 'false_pass') > byCase(a.rows, id, 'false_pass'));
  const total = (x, metric) => x.rows.reduce((s, r) => s + r.grade[metric], 0);
  console.log(`false passes ${total(a, 'false_pass')} -> ${total(b, 'false_pass')} runs; more often on ${newFalse.length} case(s)`);
  console.log(`off the recording ${total(a, 'off_recording')} -> ${total(b, 'off_recording')} calls, mismatched ${total(a, 'mismatched_calls')} -> ${total(b, 'mismatched_calls')}`);
  const perRun = (x) => (x.rows.some((r) => r.cost_usd === undefined) ? 'unknown' : `$${mean(x.rows.map((r) => r.cost_usd)).toFixed(3)}`);
  console.log(`cost per run ${perRun(a)} -> ${perRun(b)}`);
  for (const x of [a, b]) console.log(`${x.v} answered by ${[...new Set(x.rows.map((r) => r.model))].join('; ')}`);
  console.log(newFalse.length ? 'REVERT: false passes rose.' : clears ? 'KEEP: the test side gained more than the noise.' : 'REVERT: no gain on the test side beyond the noise.');
}
