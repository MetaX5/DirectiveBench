---
title: Artifacts list sorting, pagination, more filters and chips (SPEC-129 Phases 1, 2 and 4)
date: 2026-12-17
agent: Claude Code / claude-opus-5-5
trigger: user request (implement spec PR 316 for issue 53)
status: in-progress
branch: feat/artifact-list-sorting-pagination-filters
specs: [SPEC-129, SPEC-101, SPEC-124, SPEC-125]
---

# Run: Artifacts list sorting, pagination, more filters and chips

Source doc: .ai/specs/2026-12-16-artifact-list-sorting-pagination-search.md (on spec PR 316, not yet on main)

## Objective

Implement SPEC-129 Phases 1, 2 and 4 on `/artifacts`: sorting by the sortable columns,
50-per-page pagination, `format`/`tag`/`status`/`lifecycle` filters (missing artifacts hidden by
default, confirmed by the maintainer on 2026-12-17), and removable filter chips. Every control lives
in the URL. The bulk category action keeps covering every match on every page.

Acceptance: the spec's Phase 1, 2 and 4 steps and their listed tests; 100 % unit coverage; the
Playwright scenarios of those steps; Storybook for the new `Pagination` component.

## Non-goals

- Phase 3 (content search, FTS5 migration 0012, ADR, control-character rule for `q`): its own PR.
  `q` keeps today's behaviour (name and description, in JavaScript) here.
- Compatibility filter, multi-value filters, page-size control, saved views, CLI changes.

## Plan

### Phase 1: sorting and pagination
1.1 Move `displayStatus`, `DISPLAY_STATUSES` and `runDisplayStatus` to `@directivebench/core`, re-export from the old paths.
1.2 `withReadTransaction` in the database client (BEGIN DEFERRED, shared queue, nesting refused).
1.3 `matchingListKeys` window query; `listArtifacts(db, filter, view)` returns `ArtifactListPage`; `collectListedIds` uses the same keys.
1.4 Parse `sort`, `dir`, `page`; header-link and pagination models in `apps/web/lib/artifacts.ts`.
1.5 `Pagination` UI component with stories and a design-system page.
1.6 Page: sortable headers, pagination nav, one read transaction; Playwright.
1.7 NFR-101-01 measurement at 10 000 artifacts, recorded here.

### Phase 2: more filters and lifecycle
2.1 `format`, `tag`, `lifecycle` conditions and the `status` key filter in the database.
2.2 Web parsing of the new keys, select options, empty-state hint and bulk sentence models.
2.3 Page controls, `registryEmpty` through `hasArtifacts`; Playwright, update missing-occurrence specs.

### Phase 4: chips
4.1 `filterChips` model and remove hrefs.
4.2 Chip list on the page with focus handling; Playwright.

## Risks

- Default change (missing artifacts hidden) alters existing e2e expectations and bookmarks; covered by the empty-state hint.
- Moving pure status functions to `core` touches imports in `benchmark-engine` and web; re-exports keep old paths.
- `listArtifacts` return type changes; callers are the page and tests only.

## Progress

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: sorting and pagination

- [ ] 1.1 Move display status functions to core
- [ ] 1.2 withReadTransaction
- [ ] 1.3 matchingListKeys and paged listArtifacts
- [ ] 1.4 Parse sort, dir and page; header and pagination models
- [ ] 1.5 Pagination component
- [ ] 1.6 Page sorting and pagination with Playwright
- [ ] 1.7 NFR-101-01 measurement

### Phase 2: more filters and lifecycle

- [ ] 2.1 Database filters format, tag, status and lifecycle
- [ ] 2.2 Web parsing and models for the new filters
- [ ] 2.3 Page controls and Playwright for the new filters

### Phase 4: chips

- [ ] 4.1 filterChips model
- [ ] 4.2 Chip list on the page with Playwright

## Decisions

## Work performed

## Verification

## Problems and deviations

## Lessons recorded

## Follow-ups

- Phase 3 (search) on its own PR.
