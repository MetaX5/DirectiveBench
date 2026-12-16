---
title: Record the maintainer's SPEC-127 decisions (D10, ADR-0016) and bring PR 298 to merge-ready
date: 2026-12-16
agent: Claude Code / claude-opus-5-5
trigger: operator request; om-auto-continue-pr 298 after the maintainer accepted Q1 to Q8 on PR #298 (2026-11-20)
status: partial
branch: docs/issue-124-repository-workflow-benchmarks
specs: [SPEC-127]
---

# Run: record the maintainer's SPEC-127 decisions and bring PR 298 to merge-ready

## Objective

The maintainer accepted every default of SPEC-127's Open Questions (Q1 to Q8, including Q5) on
PR #298 and asked for the spec's next steps: record the Q5 ADR, record D10, and file the §22
backlog with `om-backlog`. Done when the spec shows Q1 to Q8 as confirmed (status stays `draft`),
the ADR and D10 exist and are indexed, the backlog is filed and linked from §22, the branch is
current with `main`, and CI is green. The PR is not merged by this run.

## Plan

1. Claim PR #298, work in a worktree under `.ai/tmp/`, merge `origin/main`.
2. Spec: mark Q1 to Q8 confirmed, link D10 and ADR-0016, mark Phase 0 done.
3. Add ADR-0016 and its index row; add D10 as a decision file and a product-brief row.
4. Investigate the red "Unit tests (100% coverage)" Linux check from its log.
5. Push, file the §22 backlog with `om-backlog` (deduplicated), link the issues in §22, push, wait
   for CI.

## Decisions

- ADR-0016 starts as `Proposed`, as the ADR README requires and as ADR-0015 did for a
  maintainer-decided record; the maintainer moves it to `Accepted`. Next free number checked on
  `main`, every remote branch and the open PRs.
- D10 is recorded like D09: a file in `.ai/specs/research/decisions/` and a row in the product
  brief's Decisions table.
- E05-T02 (decide Q1 to Q8, record the ADR) is completed by this PR, so it is not filed as an
  open issue; the stories that depended on it depend on nothing new.

## Work performed

1. Claimed PR #298; merged `origin/main` and resolved the conflict in `.ai/specs/README.md`
   (SPEC-127 and SPEC-128 both added to the dates line and the index).
2. Spec SPEC-127: Q1 to Q8 confirmed (2026-11-20, D10), ADR-0016 linked, Phase 0 marked done,
   `updated` set; status stays `draft`.
3. Added ADR-0016 and its index row; D10 file and product-brief row.

## Verification

- CI log of run 45639415473: "Unit tests (100% coverage)" on Linux failed in
  `apps/web/test/actions.test.ts` only: `reports every blocker, including an environment this
  build cannot run` hit Vitest's default 5000 ms timeout, and `rejects an artifact without
  versions` then saw one call of a mock (the timed-out test's call landing in the next test).
  The macOS unit-test job passed on the same head, and this PR changes no code, so the failure
  is a load-dependent flake in code outside this PR; CI is re-run by the push.
- CI run 49901491121 on head c91e2fc: every job passed (Linux, macOS and Windows unit tests,
  oldest Node, build and package, integration, Storybook, CodeQL) except "Lint, format,
  typecheck, audit", which stopped at `pnpm audit --prod`: GHSA-rfgr-cjwv-66j6 (moderate, ReDoS
  in `semver` <6.3.2, reached through `next>styled-jsx>@babel/core`), published after `main`'s
  last green run. Reproduced locally with `corepack pnpm audit --prod` (1 moderate). It fails
  for any branch of `main` and is not caused by this docs-only change; the Linux unit-test
  flake did not recur.
- Docs-only change: Prettier ignores `.ai` and `*.md`; relative links in the new and changed
  files were checked with a script.

4. `om-backlog` for §22: dedupe searched the tracker by id (`E05-`) and by eight phrasings
   (workflow benchmark, instruction set, simulated tools, stage timeline, benchmark snapshot,
   skill chain, schema v2, the profile name): only #124 (E05-T01, the spec issue) and #14 (E05)
   match; E05-S01 to E05-S07 are new. Tree drafted; nothing filed (see below).

## Problems and deviations

- §22 backlog not filed. `om-backlog` is interactive only: step 4 and `SDLC.md` (the product
  owner confirms the backlog tree before it is filed) need the user's own confirmation of the
  whole tree, which a delegated run cannot give. Also, epic #14 carries
  `Backlog source: .ai/specs/product-brief.md`; the skill's identity rules forbid writing this
  source's stories into another source's epic checklist without the user resolving the mapping
  (options: adopt #14 for SPEC-127's stories, or open a new SPEC-127 epic that references #14).
  The spec's §22 records the state.

- CI stays red on the audit step until `main` takes a patched `semver` (>= 6.3.2), for example
  through Dependabot or a `pnpm.overrides` entry on its own `fix(deps)` branch. Changing
  dependencies here would mix an unrelated change into a design PR, so this run did not.
- The Linux unit-test flake (`apps/web/test/actions.test.ts`, default 5000 ms timeout and a
  leaked mock call into the next test) is not tracked; #297 covers only runner tests.

## Lessons recorded

None.

## Follow-ups

- Maintainer: review ADR-0016 (Proposed) and approve SPEC-127 when ready.
- Product owner: confirm the §22 tree and its parent epic, then run `om-backlog .ai/specs/2026-11-19-repository-workflow-benchmarks.md` interactively.
