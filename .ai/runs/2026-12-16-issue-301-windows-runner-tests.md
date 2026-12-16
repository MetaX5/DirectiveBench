---
title: Make packages/runner pass on windows-latest and gate it (issue 301)
date: 2026-12-16
agent: Claude Code / claude-opus-5-5 (om-auto-fix-issue)
trigger: issue #301, om-auto-fix-issue 301
status: completed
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

- **No product change for the 25 failures of the issue.** Every one was a test assumption. D05 already works on Windows: the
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

Second commit, after the PR's Windows job (see Verification):

- `runner-lifecycle.test.ts` "treats any engine error after a cancellation request as a
  cancellation": timed out at 5 s in both Windows attempts on this PR. On other branches it took
  414 ms to 2.7 s on Windows (jobs 153790844980, 153796982166, 153642774703, 153639191260,
  153806256597, 153687677483), so the tail was already close; it only surfaced because the runner
  is now gated. The test requested the cancellation, then slept a fixed 50 ms with a 5 ms
  heartbeat, which writes to SQLite on nearly every timer tick of the whole run. It now waits for
  the runner's `cancel-observed` log entry, with a 50 ms heartbeat. Red check: with
  `|| controller.signal.aborted` removed from `runner.ts` the test fails (`failed` instead of
  `cancelled`).
- `hosted-repository-cache-errors.test.ts`, `hosted-repository-limits.test.ts`: real-git tests
  that blocked 18 to 26 s in synchronous fixture git on a slow Windows runner (re-run job
  153806284591; the runner package took 196 s there against 77 to 94 s elsewhere), then failed
  cleanup with EPERM. They get the 30 s real-git timeout `hosted-repository.test.ts` and
  `hosted-branch.test.ts` already use (issue #232).

Third commit, after the second commit's Windows job (run 49908944949, job 153816470564): the
lifecycle test and the real-git files passed; one new failure, "fails a branch that no longer
exists and deletes the cache", got `git-failed` "could not use its cache (EPERM)" instead of
`branch-not-found`. That test passed in the 10 earlier Windows runs read (1.7 to 4.3 s). Cause
(inferred, not reproduced): deleting the cache right after git exits hit a file Windows still
held open. **Product fix:** every hosted cache deletion uses `CACHE_REMOVAL` (`hosted-cache.ts`:
`rm` with `maxRetries: 5`, `retryDelay: 50`, 750 ms at most), which Node retries on `EPERM`,
`EBUSY` and `ENOTEMPTY`. SPEC-105 §13 records it. Regression test in
`hosted-repository-cache-errors.test.ts` (red check: fails with the old options).

## Verification

Local (macOS, Node 24, worktree):

| Command | Result |
|---|---|
| `pnpm format:check && pnpm lint && pnpm typecheck` | pass |
| `pnpm test --continue` | 100% coverage in every package; core 352 (+2 skipped), database 392, agent-adapters 405 (+3), benchmark-engine 542, web 686, cli 216; runner 322 passed, 2 failed: the two `hosted-repository-tls` tests, which fail the same way on unchanged `main` (local LibreSSL git) |
| `pnpm build && pnpm verify:pack` | pass |
| Red first | the 25 failures of Windows job 153682528504 on main@b4a9fdc |

Windows CI on the first commit `eb62969` (run 49902763683):

| Attempt | Result |
|---|---|
| 1, job 153794124685 | gated step: core 342 (+12 skipped), adapters 285 (+123), database 392, engine 463 (+79), web 686 passed; runner 242 passed, 81 skipped, **1 failed**: the lifecycle timeout above. All 25 failures of #301 pass |
| 2, job 153806284591 (re-run) | slow runner: runner 235 passed, 8 failed (the lifecycle test again, 7 real-git timeouts and EPERM cleanup after them) |

Windows CI on `f6def6d` (run 49915778480): ✅ twice (jobs 153840925089 and 153857495813), gated
step core 342 (+12), adapters 285 (+123), database 392, engine 463 (+79), web 686, **runner 244
passed, 81 skipped**. Every other job passes except `Lint, format, typecheck, audit`: `pnpm audit
--prod` (semver GHSA-rfgr-cjwv-66j6), failing the same way on `main`, fixed by PR #319.

**Not verified:** a real Windows machine; the fake-git tests and the chmod tests on Windows
(skipped there); that 750 ms of retries always covers the Windows file hold (one failure seen,
none in two runs after the fix).

## Problems and deviations

- The worktree under `.ai/tmp/om-auto-fix-issue/` was deleted by another process mid-run; it was
  recreated at `.ai/tmp/issue-301/wt` from the pushed branch (nothing lost).
- My first look at older Windows runs read empty logs and suggested the lifecycle test never
  failed; the real logs showed durations of 0.4 to 2.7 s, so the claim was withdrawn.
- Locally (macOS) the two `hosted-repository-tls.test.ts` tests fail before and after the change:
  the system git uses LibreSSL 3.3.6 (`tlsv1 alert decode error`). CI's git is unaffected.

## Lessons recorded

- [2026-12-16-windows-home-is-userprofile](../lessons/2026-12-16-windows-home-is-userprofile.md)

## Follow-ups

- Merge `main` into the branch once PR #319 (audit) lands, then re-review.

- Hosted cache privacy on Windows: `chmod 0700` is a no-op there; the cache relies on the
  profile's ACL. Not part of #301.
