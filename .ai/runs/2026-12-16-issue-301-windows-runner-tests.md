---
title: Make packages/runner pass on windows-latest and gate it (issue 301)
date: 2026-12-16
agent: Claude Code / claude-opus-5-5 (om-auto-fix-issue)
trigger: issue #301, om-auto-fix-issue 301
status: in-progress
branch: fix/issue-301-windows-runner-tests
specs: [SPEC-012]
---

# Run: Make packages/runner pass on windows-latest and gate it (issue 301)

## Objective

Issue #301: the 25 `@directivebench/runner` failures in `Unit tests (Windows)` go away, the
package moves into the gated step, every POSIX-only test skips on `win32` with a reason, and the
D05 user-level skip is shown to work on Windows.

## Plan

Bug chain of `om-auto-fix-issue` (verify, root cause, fix, PR, review). The issue carries the
`feature` label, but its content is failing tests with known causes, as the sibling issue #302
(PR #306) was; SPEC-012 §8 already describes the target, so no new spec.

1. Read the failures of the latest `main` run (job 153682528504, main@b4a9fdc): still 25 in 5
   files.
2. Fix each by cause in the test files; skip only what is POSIX by design.
3. Move `@directivebench/runner` into the gated step of `.github/workflows/ci.yml` (only the
   runner's filter; `apps/cli` is issue #303, worked on in parallel).
4. Verify on the PR's Windows job.

## Decisions

- **No product change.** Every failure was a test assumption. D05 already works on Windows: the
  runner passes `os.homedir()`, which reads `USERPROFILE` there; the tests stubbed only `HOME`.
- **Fake `git` scripts stay POSIX-only.** Windows cannot start a `sh` script as `git` (needs an
  `.exe`; the runner never spawns through a shell). The code they test (answer parsing, timeout,
  cancellation) is platform-independent and covered on Linux and macOS at 100%.
- **Mode assertions in two hosted tests run only on POSIX** (`hasPosixModes`) instead of
  skipping the whole test, so the rest of those scans still runs on Windows.
- **The symlink fixture is committed as a tree entry** (`update-index --cacheinfo 120000,…`)
  instead of `ln -s`, so it runs on Windows too.

## Work performed

Root cause per failure (from the Windows log):

| File | Failures | Cause | Change |
|---|---|---|---|
| `repository-scan.test.ts` | 8 | `HOME` stubbed, `os.homedir()` reads `USERPROFILE` (5); `chmod 000` (2); `/nonexistent-home` literal (1) | `stubHome` stubs both; chmod tests `posixOnly` (portable half split out); `resolve`/`join` expectations |
| `repository-registration.test.ts` | 10 | `sh` fake git (6); `chmod 000` (1); `location '/'` (1); `link/..` resolved lexically on Windows (1); Git for Windows did not run the `core.fsmonitor` script (1) | `fakeGitPosixOnly` (pre-cancel half split out); skip chmod and `..`; `resolve('/')`; fsmonitor assertion POSIX-only |
| `hosted-repository.test.ts` | 4 | `mode & 0o777` is 0o666 on Windows (2, not autocrlf as the issue guessed); git C-quotes the Windows `file:` origin (1); `ln -s` (1) | `hasPosixModes`; unquote the origin; symlink as a tree entry |
| `runner-registration.test.ts` | 2 | `sh` hanging git | `posixOnly` |
| `hosted-git.test.ts` | 1 | `:`-joined `PATH`, POSIX `GIT_CEILING_DIRECTORIES`/`GIT_DIR` | `delimiter`, `resolve` |

Plus SPEC-012 §8 (runner gated) and a lesson.

## Verification

Local (macOS, Node 24, worktree):

| Command | Result |
|---|---|
| `pnpm format:check && pnpm lint && pnpm typecheck` | pass |
| `pnpm test --continue` | 100% coverage in every package; core 352 (+2 skipped), database 392, agent-adapters 405 (+3), benchmark-engine 542, web 686, cli 216; runner 322 passed, 2 failed: the two `hosted-repository-tls` tests, which fail the same way on unchanged `main` (local LibreSSL git) |
| `pnpm build && pnpm verify:pack` | pass |
| Red first | the 25 failures of Windows job 153682528504 on main@b4a9fdc |

Windows CI: see the PR.

## Problems and deviations

- Locally (macOS) the two `hosted-repository-tls.test.ts` tests fail before and after the change:
  the system git uses LibreSSL 3.3.6 (`tlsv1 alert decode error`). CI's git is unaffected.

## Lessons recorded

- [2026-12-16-windows-home-is-userprofile](../lessons/2026-12-16-windows-home-is-userprofile.md)

## Follow-ups

- Hosted cache privacy on Windows: `chmod 0700` is a no-op there; the cache relies on the
  profile's ACL. Not part of #301.
