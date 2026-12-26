# Offline verdict check

A test run is only useful if its verdict is right. The verdict check replays recorded runs and compares the verdict
with the one a person confirmed. It needs no F&O environment, Azure DevOps or browser.

There are two modes:

| Command | What drives the case | Cost | Fails when |
|---|---|---|---|
| `d365fo-agent eval` | The recorded model answers, served back in order | Free, runs in CI | Any verdict differs from the confirmed one, or the run no longer follows the recording |
| `d365fo-agent eval --with-model` | The configured model, against the recorded pages | Model calls | The model passes a case that should not pass (a false pass) |

The first mode checks the code: verdict rules, guardrails, preflight and the step bookkeeping. If a change makes a
recorded run end differently, `npm test` fails. The second mode measures the model: how often it reaches the right
verdict on real pages, and above all how often it passes a broken case.

## What a fixture is

A fixture is one case run: the test case, the run's behaviour settings, what each tool server listed, and in order
every model answer, browser result and OData result. Model requests are not kept. It also holds the verdict the run
reached and the verdict a person confirmed (`expected`). Fixtures live in `evals/fixtures` (or `AGENT_EVAL_DIR`).

The `synthetic-*` fixtures are made up: `src/eval/synthetic.ts` runs the real agent code against a scripted model and
browser. They cover the verdict rules but not what a real model does on a real page. After changing the generator,
run `npm run eval:fixtures`.

## Adding a real run

1. Run the case against the sandbox with `--capture`. Use a folder outside the repository, or `.eval-captures/`,
   which git ignores:

   ```bash
   d365fo-agent run --local examples/testcases --case TC-1234 --capture .eval-captures
   ```

   Each finished case is saved as its own file, readable only by you. Configured passwords, keys and tokens are
   replaced with `[secret]` as the file is written, but it still holds business data from the environment. Capture
   turns off learned pages and replay-first so the run can be replayed the same way, and keeps your custom
   `menu-items.json` so page names resolve the same way.

2. Decide the right verdict for that run. Look at the report and the screenshots: did the case really pass, fail, or
   could it not run? The captured verdict may be wrong; that is what the check is for.

3. Scrub it into a fixture:

   ```bash
   d365fo-agent eval-scrub .eval-captures/TC-1234-20261219101500.json --expect failed \
     --note "Posting fails: the period is closed" --terms my-terms.txt
   ```

   The scrubber replaces, the same way everywhere, the F&O host and environment name, the company, the user name,
   the Azure DevOps organization and project, allowed hosts, the case's parameter values, email addresses, GUIDs,
   access tokens and any saved secret value. It drops screenshots. It then checks that none of those names is left
   and refuses to write the fixture if one is.

   It does not know customer, vendor or item names that are not parameter values. List them in a terms file, one per
   line, optionally with a replacement:

   ```text
   # customers
   Contoso Retail => Customer A
   Northwind
   ```

   `--keep` keeps a word that looks like test data but must stay, such as an F&O label used as a value.
   The fixture is named after the case, its data row and the capture time, so runs of one case stay apart. An
   existing fixture is never replaced unless you add `--force`.

4. Read the fixture before you share it. Then run `d365fo-agent eval` and check it replays to the expected verdict.

Scrubbed real fixtures still describe how your company tests. Keep them in a private place: `evals/private/` is
ignored by git, or use a private repository, and point the check at it with `--fixtures` or `AGENT_EVAL_DIR`.
Aim for at least 10 real runs with known verdicts, mixing passes, real failures and blocked cases.

## Reading the result

```text
Verdict check (recorded answers, no model) on 12 fixture(s) in evals/fixtures
  ok   synthetic-pass-verified (synthetic): expected passed, got passed
  FAIL TC-1234: expected failed, got passed FALSE PASS
  warn TC-2001: expected blocked, got blocked
       browser_click was called with {"ref":"e14"}; the recording has {"ref":"e12"}
Accuracy 91.7% (11/12), false passes 1, false fails 0, diverged 1
```

- `FAIL`: the verdict is not the confirmed one. A FALSE PASS is the one that hides a defect.
- `warn`: the verdict is right but the run did something the recording did not. Without the model this means the
  code now calls the browser differently; check the change, then capture the case again if it is intended.
- `--json report.json` writes the same report for a dashboard or a comparison between models.

With `--with-model`, divergences are expected (the model may take another path) and a call that is not in the
recording gets the closest recorded result or an error, so read accuracy and false passes, not divergences.

## Judging one step at a time

A model that drives a whole recorded case soon takes another path and gets pages from another moment, so its verdict can
say more about the recording than about the model. The hill-climbing script therefore judges each step on its own by
default: the current prompt and tools, with everything the recorded run had read when it first reported that step, and
one model call for the verdict. Nothing the recorded run concluded about that step is shown.

Every step of a fixture confirmed as `passed` is judged. For a failed or blocked case, list the steps whose verdict a
person confirmed, by hand in the fixture:

```json
"expected": { "outcome": "failed", "steps": [[4, "failed"]] }
```

## Improving the score

To tune the prompt, tool descriptions, model or effort round by round, follow
[the hillclimb-verdicts skill](../.claude/skills/hillclimb-verdicts/SKILL.md). Its script repeats each case, keeps
transcripts and cost, splits the cases into train and test, and compares each change with the baseline. It needs real
recordings: the synthetic fixtures cannot score a model.

## Limits

- Replay is strict about order: model answers, browser calls and OData queries must come in the recorded order.
- The case time limit is replayed on the recorded time (each answer is stamped with when it came back), so a case that ran out of time does so again. Waiting on the F&O splash screen still depends on time, so a run that hit it may replay with a different number of
  snapshots. It shows as a divergence.
- A fixture holds no screenshots, so a model that needs to see the page image in `--with-model` mode sees only the
  page text.
- Learned pages and replay-first are off in both capture and replay.
