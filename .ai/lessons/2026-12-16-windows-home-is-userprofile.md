---
title: On Windows os.homedir() reads USERPROFILE, file modes read 0o666 and a sh script is no git
date: 2026-12-16
tags: [testing, ci, windows]
source: .ai/runs/2026-12-16-issue-301-windows-runner-tests.md
---

# On Windows os.homedir() reads USERPROFILE, file modes read 0o666 and a sh script is no git

## Context

Issue 301: 25 `packages/runner` tests failed on `windows-latest`. The issue suspected a product
bug in the D05 user-level skip and `core.autocrlf` behind a "438 vs 448"; both guesses were wrong.

- **Home directory.** The scan tests stubbed `HOME`, but the runner passes `os.homedir()`, which
  reads `USERPROFILE` on Windows. The scan used the CI user's real home and skipped nothing.
- **"expected 438 to be 448"** was `statSync(dir).mode & 0o777`: Windows reports 0o666 for a
  directory created with mode 0o700. Read the failing line before trusting a hypothesis.
- **Fake executables.** A `sh` script named `git` cannot be started on Windows (no `.exe`, and
  the runner never spawns through a shell), so the lookup reports `git-not-installed`.
- **`..` after a link.** Windows resolves `link\..` lexically before it follows the link.
- **git output.** `git config --show-origin` C-quotes a path that contains backslashes
  (`file:"C:\\a\\b/config"`), and Git for Windows did not run a `core.fsmonitor` script.
- **`ln -s`** in Git Bash cannot create a link to a missing target; committing the link as a
  tree entry (`git update-index --cacheinfo 120000,<blob>,<path>`) needs no file-system link.

- **Gating a package exposes its slow tail.** A test that waited a fixed 50 ms for a 5 ms
  heartbeat (a SQLite write on nearly every tick) took 0.4 to 2.7 s on Windows elsewhere and
  timed out twice once the package was gated. Real-git tests blocked 18 to 26 s on a slow runner.

## Lesson

- A test that moves the home directory stubs `HOME` and `USERPROFILE`.
- Mode-bit assertions are POSIX-only; keep the rest of the test running on Windows.
- Fake-executable tests built on `sh` scripts are POSIX-only with a reason; prefer fixtures that
  need no executable (git tree entries, the index) when the subject is data, not a process.
- Build expected paths and `PATH` values with `resolve`, `join` and `delimiter`.
- Before gating a package on Windows, read its test durations across several Windows runs; wait
  for an observable event instead of a fixed delay, and give real-git tests the 30 s limit.

## How to apply

When a Windows failure comes with a cause guessed in an issue, read the assertion at the failing
line first. Check new tests that touch the home directory, modes, links or fake executables
against this list.
