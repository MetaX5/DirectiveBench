---
id: SPEC-012
title: Testing Strategy
status: draft
created: 2026-10-14
updated: 2026-12-16
category: foundation
related: [SPEC-003, SPEC-004, SPEC-006, SPEC-009, SPEC-013, SPEC-107, SPEC-110, SPEC-111, SPEC-112, ADR-0005, ADR-0006]
---

# SPEC-012 — Testing Strategy

## 1. Principles

1. **No paid API calls and no network** in default test runs, locally or in CI.
2. **Deterministic by default.** The Mock Agent (`mock`, [ADR-0006](../decisions/0006-agent-adapters-vs-model-providers.md)) is the only agent used in automated end-to-end tests. Time, random IDs and temp paths are injectable where assertions depend on them.
3. **Real execution where it is cheap.** Engine tests run real assertions (`node --test` inside fixture workspaces), not mocks of them.
4. **Isolated state.** Every test that touches disk uses a fresh temp directory (data dir, workspaces) and cleans it up; tests never read the user's real data directory.
5. **Acceptance criteria drive tests.** Spec acceptance criteria map to tests where practical; a spec is `implemented` only when those checks pass ([spec index](README.md#lifecycle-and-statuses)).

## 2. Test pyramid

```mermaid
flowchart TB
    E2E["E2E smoke (Playwright)<br/>few, seeded data dir"]
    PKG["Packaging verification<br/>npm pack → install → start"]
    INT["Integration (Vitest)<br/>DB migrations, engine + mock benchmark, runner + DB"]
    UNIT["Unit (Vitest)<br/>parsers, schemas, scoring, redaction, config"]
    E2E --- PKG --- INT --- UNIT
```

| Level | Tool | Scope | Speed target |
| --- | --- | --- | --- |
| Unit | Vitest | Pure functions per package | Whole suite < 30 s |
| Integration | Vitest | Package boundaries with real SQLite and real subprocesses | < 2 min |
| Packaging | Node script | The published tarball works from a clean install | < 5 min |
| E2E smoke | Playwright | Critical UI paths against a running server | < 3 min |

## 3. Per-package coverage

**Coverage requirement:** unit and package tests keep **100% line, branch, function and statement
coverage** of all logic — `packages/*/src`, `apps/cli/src`, `apps/web/lib` and `apps/web/proxy.ts`.
Vitest's v8 coverage with `thresholds: { 100: true }` is configured once in `vitest.shared.ts`
and used by every package's `vitest.config.ts`, so `pnpm test` fails below 100%. React pages and
components (`apps/web/app`, `apps/web/components`) are covered by Playwright (§4) instead.
`/* v8 ignore */` is allowed only for code that cannot run on the CI platform and must state a
reason (`AGENTS.md` §2 rule 7).

| Package | Unit | Integration |
| --- | --- | --- |
| `core` | Artifact path classification, frontmatter/format parsers (SKILL.md, `.mdc`, Copilot instructions, generic markdown), config schema and atomic save, data-dir resolution per OS, hashing, secret redaction | — |
| `database` | Repository function contracts, ID generation | **Migration tests:** apply all migrations to a temp SQLite file; assert schema, constraints (unique `(artifact_id, content_hash)`), WAL mode; re-running is a no-op; seed idempotency |
| `agent-adapters` | Mock playbook selection (`contextIncludes` case-insensitive), instruction-context loading, detection descriptor parsing of `--version` output | Detection with a fake binary on a temp `PATH` |
| `benchmark-engine` | Definition schema v1 (valid/invalid), assertion evaluators, scoring and verdict precedence ([SPEC-111](2026-10-14-benchmark-scoring.md)), comparability key, path-escape and symlink rejection in fixture snapshotting | **Mock benchmark end-to-end:** load `examples/benchmarks/mock-input-validation`, snapshot fixtures, run RED and GREEN with the Mock Agent, execute real verification (`node --test`), assert baseline fails, candidate passes, verdict `improved`, and result labelled as mock |
| `runner` | Concurrency limiter, state transitions | Against temp SQLite: atomic acquire (two runners, one job), heartbeat updates, stale `running` → `interrupted` on start, cancellation via `cancel_requested_at` → `cancelled`, job persisted results |
| `web` | Server Action input validation, Host allowlist logic in `proxy.ts` | — (covered by E2E) |
| `cli` | Option/env/config precedence, exit-code mapping | `init` and `demo` against a temp data dir |

Scoring and verdict logic additionally get table-driven tests covering every precedence branch (error, not-comparable, unstable, regressed, improved, unchanged).

## 4. Browser integration tests (Playwright)

- Setup: create a temp data dir, run `directivebench demo --data-dir <tmp>` to seed it, start `serve --no-open --port <free> --data-dir <tmp>` (the built CLI, as an end user would). Tests run in one worker because they share that instance.
- `apps/web/e2e/home.spec.ts` — the home page: dashboard counts equal database counts, recent runs with the mock label, navigation order and `aria-current`, every nav target and planned page, not-found page, theme toggle.
- `apps/web/e2e/management.spec.ts` — the management paths: artifacts list/filters → detail; results list → detail (RED vs GREEN, verdict reasons, "Mock agent — not an AI evaluation"); benchmarks → Run → Executions → `completed` → run detail; server-side approval re-check (FR-114-02); cancelling a pending and a running job; categories; agents; settings.
- Jobs that must stay pending or running for cancellation tests are seeded directly in the temp database (a temporary trigger keeps the runner from claiming the pending one); the runner's own handling of a cancel request is covered by the runner tests.
- The foreign-`Host` rejection is checked by `verify:pack` (§5).
- One browser (Chromium) in CI; others optional locally. Agent-driven exploratory checks (e.g. with `agent-browser`) are local QA, not CI gates.

## 5. Packaging verification

`pnpm verify:pack` ([SPEC-009 §11](2026-10-14-cli-architecture.md#11-packaging-verification)):

1. `pnpm build` (run beforehand; the script expects the build output).
2. `pnpm pack` in `apps/cli` (rewrites `workspace:` dependencies); assert the tarball contains `package.json`, `LICENSE`, `README.md`, `dist/cli.js`, `dist/web/.next/BUILD_ID`, `dist/web/next.config.mjs`, `dist/migrations/meta/_journal.json` and the bundled mock example, and no `.env` files, Next.js build cache or source maps; the manifest is MIT-licensed and has no `workspace:` dependencies.
3. Install the tarball with npm into an empty temp project (no workspace links).
4. Run `directivebench --help` and `--version` (version equals `package.json`).
5. Run `demo` with a temp data dir; assert verdict `improved` and the mock label.
6. Start `serve --no-open` with that data dir and a free port, wait for `GET /api/health` → `{"database":"ready"}`, assert `/results` lists the demo run and its detail page shows verdict `improved`, and that a foreign `Host` header is rejected with 403.
7. Send `SIGTERM` and assert exit code `0`.
8. Remove the temporary directory on every exit, also after a failure (it holds an npm install of
   about 350 MB, and the temporary directory can be RAM; AGENTS.md §3). `pnpm verify:pack --keep`
   keeps it for debugging.

## 6. Contract tests for future adapters and providers

Real agent adapters ([SPEC-203](2026-10-14-integration-claude-code.md)–[SPEC-205](2026-10-14-integration-cursor.md)) and model providers ([SPEC-206](2026-10-14-integration-anthropic-api.md)–[SPEC-211](2026-10-14-integration-custom-model-providers.md)) must ship:

- **Contract tests** run against **recorded fixtures** (captured CLI stdout/stderr/exit codes or HTTP request/response pairs, secrets scrubbed) that verify parsing, error mapping, timeouts and cancellation.
- A shared adapter conformance suite that every `AgentAdapter` (including `mock`) passes: capability declaration, install convention, abort handling, output truncation and redaction.
- Fixtures record the tool/API version they were captured with; refreshing them is a deliberate, reviewed change.

## 7. Opt-in live tests

- Gated by an explicit environment variable (e.g. `DIRECTIVEBENCH_LIVE_TESTS=1`) **and** the provider's own credentials being present; otherwise skipped with a visible reason.
- Never run in default CI. May run in a manually triggered workflow with repository secrets and a cost cap.
- Assert only structural properties (completes, produces parseable output), never specific model wording.

## 8. CI (GitHub Actions)

Workflow `.github/workflows/ci.yml`, triggered on every pull request and on pushes to `main`. Platforms: Node 24 on `ubuntu-latest` for every job but `oldest-node`, and the unit tests also on `macos-latest` (issue #120; not a required check for now: the maintainer decided on 2026-10-29 to watch it first). The `oldest-node` job runs the `engines.node` minimum, Node 22.16.0, and is meant to be a required check (issue #263). `windows-latest` (best effort, NFR-118-04) runs the unit tests without the coverage threshold in `unit-windows` (issue #160; not a required check for now): `core`, `database`, `benchmark-engine`, `web`, `agent-adapters` (issue #302) and `runner` (issue #301) are gated, and `apps/cli` runs in a step that reports but does not fail the job until issue #303 makes it pass. Shared setup (Node, pnpm, `pnpm install --frozen-lockfile`) is the composite action `.github/actions/setup`. Jobs run in parallel; every job except `unit-macos` and `unit-windows` is meant to be a required status check for merging (configured in the repository's branch protection settings, not in the workflow):

| Job | Steps |
| --- | --- |
| `lint` | `pnpm audit --prod`, `pnpm format:check`, `pnpm lint`, `pnpm typecheck` |
| `unit` | `pnpm test` with the 100% coverage threshold (§3); coverage reports uploaded as an artifact |
| `unit-macos` | `pnpm test --continue` on `macos-latest` with the same 100% threshold; `--continue` reports every package's failures |
| `unit-windows` | On `windows-latest`, one package at a time, without the coverage threshold (POSIX-only branches such as signals, file modes and FIFOs cannot run there; Linux and macOS enforce 100%): `core`, `database`, `benchmark-engine`, `web`, `agent-adapters` and `runner` gated; `apps/cli` reported with `continue-on-error` (issue #303). A test that is POSIX-only by design uses `it.skipIf(process.platform === 'win32')` with a comment giving the reason |
| `build` | `pnpm build`, `pnpm verify:pack` (§5) |
| `oldest-node` | On Node 22.16.0 (the `engines.node` minimum; `node:sqlite` bundles SQLite 3.49.1): prints the Node and SQLite versions and fails when `engines.node` in the root or CLI `package.json` is not `>=` that version; runs the `packages/*` tests (every migration from an empty and from an earlier database, repositories, runner, engine, adapters, core) and the `apps/cli` and `apps/web` unit tests without the coverage threshold, which `unit` and `unit-macos` enforce on Node 24; then `pnpm build` and `pnpm verify:pack`. Two test-only adjustments make the web tests run there (issue #266): `apps/web/vitest.config.ts` passes `--experimental-strip-types` to the test workers when Node does not strip types by default (before 22.18), so the real-thread highlight tests can start the unbuilt worker entry; and `expectLinearTime` (`test-support/linear-time.ts`) bounds synchronous code by `MAX_LINEAR_RATIO_WITHOUT_THREAD_CLOCK` (12) instead of `MAX_LINEAR_RATIO` (3.5) when Node has no `process.threadCpuUsage` (before 23.9), because the process-wide clock it falls back to also bills V8's helper threads. That bound still fails quadratic code; N^1.5 growth is caught on Node 24 only |
| `e2e` | `pnpm build`, install Playwright Chromium, `pnpm test:e2e` against a temporary instance with a SQLite data dir (§4); traces uploaded on failure |

No secrets are configured for the default workflow.

## 9. Implementation status

- **Implemented (verified on 2026-10-15, Node 24.21, Linux — 468 tests, all passing, 100% line/branch/function/statement coverage in every package):** Vitest suites per package with the §3 coverage threshold (`vitest.shared.ts`) — `core` 95, `database` 59 (one test file per repository plus `client.test.ts`; databases from `test/support/test-database.ts`), `agent-adapters` 34 (incl. detection with fake executables on a temp `PATH`), `benchmark-engine` 109 (incl. env allowlist, process-group kill, output truncation, symlink/FIFO/traversal rejection, every assertion type, orchestrator error and cancellation paths), `runner` 31 (incl. concurrency > 1, two runners on one database claiming every job exactly once, heartbeat failure, stop during start), `cli` 74 (incl. `serve` supervision with injected spawn/fetch/process, `init`, `demo`, `doctor`), `web` 66 (server actions against a real temp database, `proxy.ts` Host allowlist, `lib/` helpers); `pnpm build && pnpm verify:pack` (§5, all steps passed).
- **Implemented (verified by `pnpm test:e2e`, 17/17 passing against the built CLI on 2026-10-15, three consecutive runs):** the browser integration tests of §4.
- **Implemented — CI (§8):** four parallel jobs (`lint`, `unit`, `build`, `e2e`) with the shared setup action. The previous single-job workflow ran green on PR #1 on 2026-10-14; the four-job workflow is verified locally job by job (commands above) and has not run on GitHub yet. Making the jobs required checks is a repository setting.
- **Implemented — macOS unit job (issue #120, verified by the `Unit tests (100% coverage, macOS)` job on PR #159):** the full suite with the 100% threshold on `macos-latest`. Not a required check for now (maintainer decision, 2026-10-29); making it one is a branch-protection setting. It made five tests portable: `setsid` replaced by Perl's `POSIX::setsid()`, kill-escalation tests timed out only after the fake is ready, a non-UTF-8 file name committed through the git index, the linear-time check of `resultsByVersion` moved to `expectLinearTime`, and a guard against `kill(0)`.
- **Implemented: oldest supported Node job (issue #263, verified on 2026-11-17 on PR #267):** `oldest-node` printed `Node v22.16.0, node:sqlite SQLite 3.49.1` and passed (core 351, agent-adapters 374, database 377, benchmark-engine 518, runner 312 tests; `pnpm build`; every `pnpm verify:pack` step) in [run 44127456059](https://github.com/MetaX5/DirectiveBench/actions/runs/44127456059/job/134195228801). Red first: with the pre-fix migration `0009` SQL from PR #259 restored in a temporary commit it failed with `no such column: artifacts.type` (367 of 377 database tests) in [run 44127046218](https://github.com/MetaX5/DirectiveBench/actions/runs/44127046218/job/134193574720). Making it a required check is a repository setting.
- **Implemented: `apps/cli` unit tests in `oldest-node` (issue #265, verified on 2026-11-19 on PR #274):** the job printed `Node v22.16.0, node:sqlite SQLite 3.49.1` and passed with core 353, agent-adapters 374, database 385, benchmark-engine 518, runner 313 and cli 210 tests, then `pnpm build` and `pnpm verify:pack`, in [run 44501562714](https://github.com/MetaX5/DirectiveBench/actions/runs/44501562714/job/135482399642).
- **Implemented: `apps/web` unit tests in `oldest-node` (issue #266, verified on 2026-11-19 on PR #292):** the job printed `Node v22.16.0, node:sqlite SQLite 3.49.1` and passed with core 353, agent-adapters 398 (+2 skipped), database 387, benchmark-engine 526, runner 320, cli 211 and web 656 tests, then `pnpm build` and `pnpm verify:pack`, in [run 44553242728](https://github.com/MetaX5/DirectiveBench/actions/runs/44553242728/job/135662290844).
- **Implemented: temp-directory leak guard (§1 principle 4, issue #199, verified on 2026-11-10, Node 24.21, macOS):** every package's `vitest.config.ts` lists `tempDirGuard` (`test-support/temp-dir-guard.ts`, exported from `vitest.shared.ts`) as its `globalSetup`. It points `TMPDIR`/`TMP`/`TEMP` at a private directory for the run and fails the run when tests leave anything in it, apart from the runner's empty default workspace root `directivebench/workspaces`. `pnpm test --force` with an empty dedicated `TMPDIR` leaves only Node's own `node-compile-cache` there (before: 10 `directivebench-*` directories from the runner tests and 4 `db-cli-export-out-*` from the CLI export tests).
- **Implemented: Windows unit job, first packages (issue #160, PR #296):** `unit-windows` as in §8. The first probe ([run 44630522356](https://github.com/MetaX5/DirectiveBench/actions/runs/44630522356)) failed 203 tests in six packages; after the fixes ([run 44632322366](https://github.com/MetaX5/DirectiveBench/actions/runs/44632322366)) `core` (342 passed, 12 skipped), `benchmark-engine` (463, 79 skipped) and `web` (665) passed, `database` (392) passed in the first probe and timed out two tests at 5 s beside another suite in the second, so the job runs one package at a time; `runner` went from 127 to 25 failures. Fixed causes: the git lookup found no git on Windows for an environment without `PATHEXT` (product fix, `runner`); CR LF checkouts changed the example's comparability key (`.gitattributes` now keeps every checkout LF); linear-time samples read Windows' 15.6 ms CPU clock ticks (samples now last at least 10 ticks); tests used POSIX path literals and the JavaScript `realpathSync` (8.3 names). POSIX-only by design and skipped on Windows: two FIFO tests and six `chmod 000` tests in `core`. Not a required check for now.
- **Implemented: `agent-adapters` in the gated Windows step (issue #302, verified on 2026-11-26 on PR #306):** `Unit tests (Windows)` passed with agent-adapters 285 passed and 123 skipped (POSIX-only by design, each with a reason) in [run 45837275637](https://github.com/MetaX5/DirectiveBench/actions/runs/45837275637/job/139969566626); the same PR fixed the Windows gaps in the import scan and the `.claude` install that the earlier failures exposed.
- **Implemented: `runner` in the gated Windows step (issue #301, verified on 2026-12-17 on PR #318):** `Unit tests (Windows)` passed twice on `f6def6d` with runner 244 passed and 81 skipped (POSIX-only by design, each with a reason) in run [49915778480](https://github.com/MetaX5/DirectiveBench/actions/runs/49915778480) (jobs 153840925089 and 153857495813). The 25 earlier failures were test assumptions (`USERPROFILE`, mode bits, `sh` fake git, `ln -s`, path literals); the D05 user-level skip works on Windows unchanged. Gating also exposed a slow cancellation test and real-git tests over 5 s on slow runners, and a hosted cache deletion that hit `EPERM` on Windows (now retried, SPEC-105 §13).
- **Not implemented:** PostgreSQL backend tests with testcontainers (planned with the optional PostgreSQL backend), adapter conformance suite, recorded-fixture contract tests, live test gating, the `apps/cli` tests on Windows (issue #303), Node 22 CI matrix.
