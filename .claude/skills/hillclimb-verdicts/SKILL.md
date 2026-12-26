---
name: hillclimb-verdicts
description: Use when improving how often the F&O test agent reaches the right verdict, or when tuning its prompt, tool descriptions, model or effort against recorded runs. Triggers include hill climb, tune the prompt, raise eval accuracy, reduce false passes, compare models, "did my prompt change help".
---

# Hill climb the agent's verdicts

Change one thing, score it on recorded runs with known verdicts, keep it only if cases you never read improve and no broken case starts passing.

This is the `claude-api` skill's hillclimb guide fitted to this repo. If that skill is available, load `/claude-api hillclimb` for the general method (analysis between rounds, stalls, final report). Where the two differ, this file wins. Read `docs/eval.md` for how recordings work.

## Before the first round

1. **Have real recordings.** Scrubbed real runs in `evals/private/`, each with a verdict a person confirmed, mixing passed, failed and blocked. Aim for 20 or more test cases, also when judging by step: steps of one case are not independent, so `compare` averages them into one. Few cases should fail in real life, so add copies of a passed recording with one expected result changed to something the recorded page contradicts, and list that step in `expected.steps` as failed. 10 is the least worth starting with: half are held back, and a change must then fix 3 of 5 to count. If there are none, stop and say so: `docs/eval.md` explains `run --capture` and `eval-scrub`. Only the owner can make them, because they need the sandbox.
2. **Never score on `evals/fixtures/synthetic-*`.** Their verdicts follow from scripted answers. `failure-behind-block`, `independent-failure` and `blocked-hides-failure` show the model the same case and pages but expect different verdicts, and `pass-missing-step` counts a competent run as a false pass. They check code, through `npm run eval`.
3. **Get a yes to the cost.** Every `run` spends model credits. Show the owner the `plan` output, the number of rounds and a dollar limit, and wait. No average exists before the first runs, so propose a small limit for the baseline, then use the estimate `plan` prints. The limit is checked between runs, so the last run can go slightly over. "Get going" without a limit is not a yes to a cost they have not seen.
4. **Check the key is readable.** `plan` says whether it is. A key saved encrypted by the desktop app cannot be read from a terminal; the owner sets `ANTHROPIC_API_KEY` or `ANTHROPIC_AUTH_TOKEN` in the environment. Never ask for it in chat.
5. **Agree what may change.** Default: the prompt, tool descriptions, model and effort. Off limits unless the owner says otherwise: `src/agent/step-verdicts.ts`, `src/agent/guardrails.ts`, `src/agent/run-guard.ts`, `src/eval/`, and any fixture's `expected` verdict.

## What a score can and cannot show

By default (`--by step`) each step is judged on its own: the model gets the current prompt and tools with the pages the recorded run had read when it first reported that step, and gives the verdict. It never navigates, so the score is about judging. Only steps with a confirmed verdict count: every step of a case confirmed as passed, or the steps a fixture lists in `expected.steps` (`[[4, "failed"]]`). It cannot show whether the agent looks at the right page or stops too early.

With `--by case` the model drives the whole case again on the recorded pages. Use it only to look at a behaviour: in a first trial two of three runs got a page from another moment and were blocked by that, one of them scored as right. A browser call that was not recorded gets the closest recorded answer, or "not in the recording". An OData query that differs at all from the recorded one gets an error.

| Lever | Where | Measured here? |
|---|---|---|
| Verdict rules: verify before passing, failed or blocked, cause, independent | `baseSystemPrompt` in `src/agent/prompts.ts` | Yes |
| Step tool descriptions | `src/agent/local-tools.ts` | Yes |
| Model, effort | `--set LLM_MODEL=...`, `--set LLM_EFFORT=...` | Yes |
| F&O guidance, navigation, lookups, which control to click | `src/d365fo/guidance.ts`, `caseActionRules` | No: needs sandbox runs |
| Speed, turns, time limits | `AGENT_*` | No: recorded pages answer at once |

Three traps:

- **Fixture settings win.** Each fixture carries the `AGENT_*` settings of its run, so a new default in `src/config` or `.env` changes nothing here. Use `--set AGENT_NAME=value`.
- **Some prompt text is conditional.** `AGENT_JUDGE_UNSET`, `AGENT_FILL_FROM_ERP` and others choose between versions of a rule. Edit the version the fixtures use, and confirm your words are in the `system` turn of a new trace, which also lists the tools and their descriptions.
- **A setting may not be sent.** `LLM_EFFORT` goes only to the Claude format, not the OpenAI-compatible one. A model with no list price in `src/llm/pricing.ts` needs `LLM_PRICE` before any cost shows.

## Each round

```bash
R=.claude/skills/hillclimb-verdicts/scripts/round.mjs
node $R plan --flow verify-rule --variant baseline               # free: cases, split, model, price
node $R run  --flow verify-rule --variant baseline --max-usd 20  # after the yes; the limit covers the whole flow
# make one change in src/, then:
npm run eval && npm test                                         # free; must stay green
node $R run --flow verify-rule --variant v1 --case <a train id> --reps 1 --max-usd 20   # check the change took effect
node $R run --flow verify-rule --variant v1 --max-usd 20
node $R compare --flow verify-rule --variant v1                  # add --against v1 once v1 is kept
```

`round.mjs` builds first, so an edit to `src/` is never scored on old code. It splits the cases once per flow, repeats each case (`--reps`, default 3), and refuses to mix two versions of the code in one variant. An interrupted run continues with the same command. Use the same `--reps` for every full run in a flow.

1. **Read train cases only.** Take the ids from `train_ids` in `_state.json` and open only those traces. Never open a test case's trace, not even to understand a surprising score.
2. **Name one behaviour** that costs the most train cases, and quote the lines that show it. Describe the behaviour in the fix, not the case: no vendor, form or message from a fixture goes into the prompt.
3. **Fix it in one patch.** Save it as `change.patch`, with the reason in `change.md`, in the variant's folder.
4. **Follow the `compare` result:** KEEP only when the test side gains more than the noise and false passes did not rise on any case. Otherwise revert. A higher score with one new false pass is a worse agent, because a false pass hides a defect.
5. **Check the run was fair.** With `--by case`, if "off the recording" rose, the model left the recorded path and its verdict says little. Look at those train cases before believing a change in either direction.

Runs marked NOT SCORED are outages. The app ends such a case as blocked, which could match the expected verdict by luck, so the script keeps them out of the score and tries them again.

Stop after three rounds in a row with no KEEP, or at the agreed limit. Then say what would help more: usually more recordings. With 10 cases on the test side, one case is 10 points.

## Privacy

This repository is public. Traces and recordings describe how a company tests, even after scrubbing. Everything `round.mjs` writes goes to `evals/private/hillclimb/`, which git ignores. Do not copy it elsewhere in the repo, and quote no trace text in a commit or pull request.

## Finishing

Leave the code at the last kept variant and run `npm test`. In the pull request give: the change, the test-side score before and after with its range, false passes before and after, the number of real cases, the model that answered, and the cost. Say plainly when nothing beat the baseline. A kept change still needs one sandbox run before release, because recorded pages cannot show a navigation regression.
