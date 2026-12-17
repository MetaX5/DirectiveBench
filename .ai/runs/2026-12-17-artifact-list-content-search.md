---
title: SPEC-129 Phase 3, content search on the Artifacts list (FTS5 trigram)
date: 2026-12-17
agent: Claude Code / claude-opus-5-5
trigger: user request ("tak, oba"), om-auto-implement-spec for SPEC-129 Phase 3, issue #53
status: completed
branch: feat/artifact-list-content-search
specs: [SPEC-129, SPEC-101, SPEC-124]
---

# Run: SPEC-129 Phase 3, content search

Source doc: .ai/specs/2026-12-16-artifact-list-sorting-pagination-search.md

## Objective

Implement SPEC-129 Phase 3: `q` on `/artifacts` searches name, slug, description, tags and the
chosen version's file content through a derived FTS5 `trigram` index (`artifact_search`,
migration 0012, kept in sync by triggers). Queries shorter than 3 code points match name, slug,
description and tags in JavaScript. The list and the bulk recomputation share the rule through
`matchingListKeys`. Closes #53 (Phases 1, 2 and 4 shipped in #325).

## Non-goals

- SPEC-129's Implementation status section (separate docs PR).
- Ranking by relevance, highlighting, search on other pages.

## Plan

### Phase 1: probe
1. CI probe: a database test that creates an FTS5 trigram table and matches through it, green on
   the `oldest-node` (22.16.0), Windows and macOS jobs. Stop and re-plan if red.

### Phase 2: index
1. ADR for the search index (FTS5 trigram, triggers, derived data).
2. Migration 0012: `artifact_search`, the five triggers, `artifacts_source_version_idx`, the
   backfill; rollback SQL beside it; migration test, writer drift tests, rollback test.

### Phase 3: query
1. `q` through `artifact_search MATCH ?` (quoted) from 3 code points, JS fallback below, in
   `matchingListKeys` (list and bulk); control characters refused in the web schema and the
   database API. Tests per §Edge Cases.
2. Measurements: list with a search at 10 000 artifacts; first scan of 10 000 artifacts with and
   without migration 0012.

### Phase 4: page
1. Search placeholder and hint "Content is searched from 3 characters."; Playwright: a
   content-only word finds the demo skill, the 2/3-character boundary.

## Progress

PR: #328

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: probe

- [x] 1.1 CI probe for FTS5 trigram on Node 22.16, Windows and macOS — 7682a5b

### Phase 2: index

- [x] 2.1 ADR for the search index — 348dbbb
- [x] 2.2 Migration 0012 with triggers, rollback and tests — 610df74, 1983478, 6349abf

### Phase 3: query

- [x] 3.1 Search through the index in matchingListKeys, short-query fallback, control characters refused — 80311dd
- [x] 3.2 Measurements with a search and first-scan trigger cost — 1983478

### Phase 4: page

- [x] 4.1 Search hint and Playwright tests — 0b5ce53

## Decisions

- **Control characters**: the database and the web schema refuse `\p{Cc}` (U+0000 to U+001F and
  U+007F to U+009F), as tags already do. That is slightly wider than the spec's U+0000 to U+001F
  and U+007F. The check runs on the raw `q`, before trimming.
- **Update triggers fire only on a real change** (`WHEN OLD.x IS NOT NEW.x …`). A rescan writes
  the source fields of every artifact it sees, mostly unchanged, and would otherwise rewrite every
  index row on every scan.
- **A literal `\u0000` in a file is indexed as written** (Codex round 1). An escaped backslash is
  set aside as `char(1)` before the NUL escape is replaced. The spec accepted indexing it as
  U+FFFD; this removes that side effect. Flagged for a spec wording update.
- The rollback SQL ships as a comment in the migration's header. The repository's migrations are
  forward-only, and earlier rollbacks are rehearsed in `client.test.ts`; the test runs this one,
  then writes to `artifacts`, then applies the migration again.
- The index keys on the artifacts' implicit rowid, as the spec says. `VACUUM` kept those rowids in
  a check on SQLite 3.51 (1,000 rows with deletions); ADR-0016 records the risk.

## Work performed

See Progress. New: `migrations/0012_artifact_search.sql` (index, FTS5 table, five triggers,
backfill, rollback in the header), `artifacts_source_version_idx` in `schema.ts`, `listSearch`
in `matchingListKeys`, ADR-0016, the web `q` refusal, the hint and the placeholder. Tests:
`fts5-trigram.test.ts`, `artifact-search.test.ts`, the migration test in `client.test.ts`, the
measurements in `artifact-list-scale.test.ts` (the large registry now stores about 2 KB per
version) and the Playwright search test.

## Verification

| Command | Result |
| --- | --- |
| `pnpm format:check && pnpm lint && pnpm typecheck && pnpm test && pnpm build && pnpm verify:pack` (at 1983478) | pass; database 423 tests, 100 % coverage |
| database tests, lint and format after the Codex fix (6349abf) | pass, 423 tests, 100 % coverage |
| `pnpm test:e2e` (full) | 230 passed |
| probe test on Node 22.16.0 locally (`fts5-trigram.test.ts`, official tarball, SQLite 3.49.1) | pass |
| Codex adversarial round 1 | needs-attention (medium): a literal `\u0000` in a file was indexed as U+FFFD; fixed in 6349abf with regression tests |
| Codex adversarial round 2 | approve, no material findings |

Measurements at 10,000 artifacts (about 2 KB per chosen version), median of 10, not enforced:

- `listArtifacts`: default 72 ms, sort by score 75 ms, last page 71 ms (budget 300 ms).
- With `q`: content with one match 57 ms; content matching every artifact 113 ms; a 2-character
  query (JavaScript) 73 ms.
- First scan of 10,000 new artifacts: 7.5 s with migration 0012, 4.0 s with its triggers and table
  dropped, so the index roughly doubles a first scan. An unchanged rescan re-indexes nothing
  (tested with `total_changes()`).

Browser QA (agent-browser on the built app from `test-env-up.sh`, demo data). Checked:

- the placeholder and the `aria-describedby` hint;
- content-only words (`allow-list`, `parseInt("42abc")`) and case folding;
- FTS5 syntax as text (a single quote character, three of them, `a*`, `AND NEAR`, `[allow`), em
  dashes and emoji;
- a control character (`%00`, `%0A`, `%C2%85`) and a 201-character query: ignored with the
  notice, no error;
- a page past the last, search combined with another filter, and the bulk count under a search;
- 320px (no overflow), hint colour in both themes (L 42 on L 100, L 66 on L 8) and a clean
  console.

No findings.

Not verified: Storybook (no story or component changed), a screen reader, Firefox and Safari.
The CI probe on Windows, macOS and 22.16 is in the PR checks.

Local probe before the plan: Node 22.16.0 (official tarball, checksum verified, kept under
`.ai/tmp`) bundles SQLite 3.49.1; `create virtual table … using fts5(a, tokenize='trigram')`
and a quoted `MATCH` for a non-ASCII substring both work.

## Problems and deviations

- The editing tool turned the six characters `\ufffd` in a heredoc into a literal U+FFFD in the
  migration and the ADR. In the SQL that left a backslash before U+FFFD after a literal backslash,
  an invalid JSON escape, so an artifact write failed with "malformed JSON". The drift test with a
  literal `\u0000` file caught it, and the files were rewritten through Python with explicit
  escapes.

## Lessons recorded

- [2026-12-17 write Unicode escapes in SQL as escapes](../lessons/2026-12-17-write-unicode-escapes-in-sql-as-escapes.md)

## Follow-ups

- SPEC-129 wording: §Architecture still calls indexing a literal `\u0000` as U+FFFD an accepted
  side effect; it is now indexed as written. The control-character range is `\p{Cc}`.
- SPEC-129 Implementation status for Phase 3 (separate docs PR).
