---
title: SPEC-129 Phase 3, content search on the Artifacts list (FTS5 trigram)
date: 2026-12-17
agent: Claude Code / claude-opus-5-5
trigger: user request ("tak, oba"), om-auto-implement-spec for SPEC-129 Phase 3, issue #53
status: in-progress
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

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: probe

- [ ] 1.1 CI probe for FTS5 trigram on Node 22.16, Windows and macOS

### Phase 2: index

- [ ] 2.1 ADR for the search index
- [ ] 2.2 Migration 0012 with triggers, rollback and tests

### Phase 3: query

- [ ] 3.1 Search through the index in matchingListKeys, short-query fallback, control characters refused
- [ ] 3.2 Measurements with a search and first-scan trigger cost

### Phase 4: page

- [ ] 4.1 Search hint and Playwright tests

## Decisions

## Work performed

## Verification

Local probe before the plan: Node 22.16.0 (official tarball, checksum verified, kept under
`.ai/tmp`) bundles SQLite 3.49.1; `create virtual table … using fts5(a, tokenize='trigram')`
and a quoted `MATCH` for a non-ASCII substring both work.

## Problems and deviations

## Lessons recorded

## Follow-ups
