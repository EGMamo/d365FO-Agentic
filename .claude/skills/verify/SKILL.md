---
name: verify
description: Check a change in this repo with its real commands, fastest first, and fix what fails. Use after editing the service, CLI, web pages, verdict rules or desktop app, and before saying the work is done, committing or preparing a pull request.
---

# Verify a change

Follow `AGENTS.md`. Run everything from the repository root unless a step says `desktop/`.

**Setup:** Node.js 22 or newer (`node -v`; on the OpenBot server it is in `/data/.local/bin`). Run `npm ci` if `node_modules` is missing or `package-lock.json` changed. There is no ESLint, Prettier, Vitest or Jest here.

## 1. Fast checks

```bash
npm run typecheck
npm run lint   # tsc with unused-code checks for src/, then the pages in web/
```

## 2. Tests for the changed area

Tests sit next to the code as `src/**/*.test.ts` but run from `dist/`, so build after every edit:

```bash
npm run build
node scripts/run-tests.mjs <part of the path>   # for example: ui/history
node --test dist/<path>/<name>.test.js
```

## 3. Full check

```bash
npm test       # build, then every test; needs ports on 127.0.0.1
npm run eval   # build, then replay the recorded verdicts; no model, browser or network
```

If ports are blocked, run `npm run test:offline` and say that the server, chat and model-client tests did not run.

Run these too when they apply:

| Changed | Command |
|---|---|
| `web/` or `src/ui/` | `npm run test:ui`; needs Chromium. Set `CHROMIUM_EXECUTABLE_PATH` to an installed one, or ask before `npx playwright install chromium` |
| Dependencies | `npm audit --omit=dev --audit-level=high` in the root and in `desktop/runtime`, and `npm audit --audit-level=high` in `desktop/`, as CI does |
| Application dependencies or the Playwright pin | in `desktop/`: `npm run lock:runtime`, and include the new manifest and lockfile |
| `desktop/`, or files it ships | after the root build, in `desktop/`: `npm ci`, `npm run stage` |
| Packaging | in `desktop/`: `npm run dist -- --dir`, then `npm run smoke`; needs a desktop session on macOS, Windows or Linux x64 |

**Playwright pin:** keep `playwright` and `@playwright/test` in `package.json` on the same exact version, matching `bundle.playwrightMcp` in `desktop/package.json`. Never bump one alone or edit `desktop/runtime/package.json` by hand.

## Limits

- Live runs, uploads, logins and `eval --with-model` touch a real F&O sandbox or Azure DevOps, or spend model credits. Run them only when the user asks. Otherwise report them as not run.
- `.env`, `.d365fo-session/` and `.eval-captures/` hold credentials or business data. Never print or commit them.

## Finish

- Fix every failure at its cause and rerun that check, then the full check. Never weaken, skip or delete a test, or change a fixture's expected verdict, to pass.
- Report each command you ran with its pass, fail and skip counts, and list what you could not run and why. Never call a failed or skipped check a pass.
- Without the user's approval, do not push, open or comment on pull requests or issues, deploy, change Azure, or install global tools.
