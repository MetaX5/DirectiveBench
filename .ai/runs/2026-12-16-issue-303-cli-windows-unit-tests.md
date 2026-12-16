---
title: Make the apps/cli unit tests pass on windows-latest and gate them (issue 303)
date: 2026-12-16
agent: Claude Code / claude-opus-5-5
trigger: issue #303, om-auto-fix-issue
status: completed
branch: fix/issue-303-cli-windows-unit-tests
specs: [SPEC-012]
---

# Run: apps/cli unit tests on Windows (issue 303)

## Objective

`apps/cli` failed 31 tests in the non-gated step of `Unit tests (Windows)`. Done when
`directivebench` runs in the gated step and the job is green, every Windows skip has a reason in
the test and is listed in the PR, and no product behaviour is skipped where it can run.

## Plan

1. Read the failures of the latest `main` run (run 49871470143, job 153682528504: 31 failures in
   `benchmark-export`, `doctor`, `setup`, `benchmark-init`, `cli` and `runtime` tests).
2. Fix each cause at its root: product code where the product is wrong, portable tests where the
   test guessed POSIX behaviour, a reasoned `skipIf(win32)` where the test needs POSIX.
3. Move `--filter=directivebench` into the gated step (only the CLI's line; `runner` stays with
   issue #301, handled by another agent).
4. Prove it on the PR's Windows job; keep 100% coverage on Linux/macOS.

## Decisions

- Taken as the bug chain of `om-auto-fix-issue` although the issue is labelled `feature`: it
  describes failing tests under an existing spec (SPEC-012 §8), no new capability.
- Fake `git`/`claude` stay POSIX shell scripts and the tests that run them are skipped on
  Windows, as `@directivebench/agent-adapters` did in PR #306 (issue #302): Node starts no
  `.cmd`/`.bat` without a shell on Windows, and a fake `.exe` would need a compiled binary.
- `initialize` closes the database it opened when migration or seeding fails (product fix): an
  open connection locks the file on Windows, so a failed `init` left the data directory
  unremovable while the process lived.

## Work performed

- `apps/cli/src/setup.ts`: close the handle on initialisation failure.
- Tests: `[\\/]` in path regexes; `realpathSync.native` for expected export paths (8.3 names);
  drive root instead of `/` in the doctor ancestor test; a file name NTFS accepts on Windows;
  simulated `ENOTDIR` (hooked `realpath`/`lstat`) instead of a path below a file; an `ino` change
  that survives NTFS's 64-bit file ids; `process.getuid` only stubbed where it exists; the owner
  part of the created-directory test split from the not-a-directory part.
- Windows skips with reasons: doctor tests that run a fake `git`/`claude`; the `chmod 000`
  `benchmark init` test; the owner (`uid`) part of the export's created-directory check.
- `.github/workflows/ci.yml`: `directivebench` in the gated Windows step.

## Verification

- `pnpm --filter directivebench test` (macOS, Node 24): 218 passed, 100% statements, branches,
  functions and lines.
- `pnpm format:check`, `pnpm lint`, `pnpm typecheck`, `pnpm build`, `pnpm verify:pack` (macOS):
  pass.
- `pnpm test` (macOS, local): every package passes except two `runner` tests in
  `hosted-repository-tls.test.ts` (local TLS/git environment; `runner` is untouched here and the
  same tests pass in the PR's Linux `Unit tests (100% coverage)` job).
- PR #317, [run 49901868949](https://github.com/MetaX5/DirectiveBench/actions/runs/49901868949):
  `Unit tests (Windows)` passed, its gated step now including `directivebench` (164 passed,
  54 skipped: 36 skipped before plus the 18 skips listed in the PR). Linux 100% coverage, oldest
  Node, build and pack, e2e, Storybook and CodeQL passed.
- Red first: the same job on `main` (run 49871470143) failed 31 `apps/cli` tests, among them the
  `EPERM` of the leaked database.
- Not verified: a real Windows machine.

## Problems and deviations

- `Lint, format, typecheck, audit` fails on `pnpm audit --prod`: a new moderate advisory for
  `semver` < 6.3.2 (GHSA-rfgr-cjwv-66j6) reached through `next > styled-jsx > @babel/core`. It
  fails every branch today and is unrelated to this change; it is left out of this PR (a
  dependency override belongs in its own change).
- The issue is labelled `feature`, the run took the bug chain (see Decisions).

## Lessons recorded

- Updated `.ai/lessons/2026-11-19-tests-must-run-on-windows-too.md` (issue 303 section) and its
  index line: open SQLite connections lock the file, NTFS ids make `ino + 1 === ino`, a path below
  a file gives `ENOENT`, Windows starts no fake shell script.

## Follow-ups

- #301 (`runner`) stays in the non-gated Windows step.
- The `semver` audit advisory (above) needs its own fix.
- The export compares `ino` as a JavaScript number; NTFS ids above 2^53 lose precision. Comparing
  with `lstat(..., { bigint: true })` would make the identity checks exact on Windows.
