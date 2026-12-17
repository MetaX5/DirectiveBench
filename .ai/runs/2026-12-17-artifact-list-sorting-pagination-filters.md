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

PR: #325

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: sorting and pagination

- [x] 1.1 Move display status functions to core — fb1bb8e, 7c46349
- [x] 1.2 withReadTransaction — 5a3ecdb
- [x] 1.3 matchingListKeys and paged listArtifacts — c46f388
- [x] 1.4 Parse sort, dir and page; header and pagination models — 13e1cf4
- [x] 1.5 Pagination component — 71a78f7
- [x] 1.6 Page sorting and pagination with Playwright — de6b6a1
- [x] 1.7 NFR-101-01 measurement — cc674c9

### Phase 2: more filters and lifecycle

- [x] 2.1 Database filters format, tag, status and lifecycle — b4ef72b
- [x] 2.2 Web parsing and models for the new filters — 1fec91a, fd73c1f
- [x] 2.3 Page controls and Playwright for the new filters — de6b6a1

### Phase 4: chips

- [x] 4.1 filterChips model — fd73c1f
- [x] 4.2 Chip list on the page with Playwright — de6b6a1

## Decisions

- The bulk fingerprint keeps the order name, then id, whatever the page's sort: the bulk action
  covers every page, so it never depends on the view (SPEC-124 §19).
- `lifecycle=active` in the URL parses to no filter, so the default gets no chip and does not count
  as a filter for "Clear filters" or the bulk "No filter is set" sentence.
- The bulk confirmation names its scope per lifecycle: "every active artifact" (default), "every
  missing artifact" (Show: Missing alone) and "every artifact in the registry" (Show: All alone).
- A tag from the URL is read as stored (trimmed, lower-cased) through the existing `tagSchema`.
- Focus after a chip's Remove link: a small client component focuses the fragment target
  (`#filters`, or `#artifact-filters` once no chip is left), because Next.js only scrolls to a
  fragment. It acts only while focus is on `<body>`.
- No `benchmark_runs` index: the NFR budget is met without it (below).

## Work performed

See Progress for the commits. `listArtifacts(db, filter, view)` now returns `ArtifactListPage`;
one `matchingListKeys` feeds the list and the bulk id collection; the latest run per artifact is
chosen by a window query (`started_at`, then id) and the row shows that same run. The Pagination
primitive (stories, docs page, catalogue) was built by a subagent with a fixed file list.

## Verification

| Command | Result |
| --- | --- |
| `pnpm format:check && pnpm lint && pnpm typecheck && pnpm test && pnpm build && pnpm verify:pack` | pass; unit tests web 696, database 410, core 363, runner 322, benchmark-engine 541, agent-adapters 405 (+3 skipped), cli 216; 100 % coverage gate held |
| `pnpm test:e2e` (full) | 225 passed, 1 failed (chip test race, fixed and rerun: 6/6) |
| `pnpm test:storybook` | 72 files, 366 tests passed |
| `vitest --config vitest.storybook.config.ts` (web) | 366 passed after the core subpath fix |
| NFR-101-01, `artifact-list-scale.test.ts`, 10,000 artifacts with versions, occurrences, categories and 6,667 runs, median of 10 | default view 63 ms, sort by score 64 ms, last page 62 ms (budget 300 ms) |

After the browser QA fixes (see Problems): web unit tests 698 passed with 100 % coverage, lint,
typecheck and format pass, `pnpm build` pass, full `pnpm test:e2e` 229 passed. CI's
"Oldest supported Node (22.16.0)" job passed on 97c598b.

Browser QA agent (agent-browser, built app via `test-env-up.sh`, demo data plus a 106-artifact
fixture with tags and missing artifacts): sorting, paging, every filter, chips, back/forward,
bulk on every page, keyboard order, contrast in both themes, 320px and the console all passed;
seven findings, all fixed below. Not covered by QA: a screen reader, Firefox/Safari, score sorting
with several evaluated artifacts, the Regression/Unstable/Error status filters with matching data.

Not verified: Node 22.16 (`oldest-node` CI job) locally; the window function needs SQLite 3.25,
well below what Node 22.16 bundles.

## Problems and deviations

- Re-exporting `runDisplayStatus` from the core index broke 16 Storybook files (`node:buffer`
  in the browser) while typecheck, lint and unit tests passed; fixed with a
  `@directivebench/core/display-status` subpath export (7c46349).
- Hiding missing artifacts by default changed seven existing e2e specs that list rows without an
  active occurrence (raw-seeded rows, the missing-occurrence flows); they now ask for Show: All
  or Missing. A chip's Remove link name contains the search text, so one spec's non-exact link
  lookup became ambiguous and now uses `exact: true`.
- The form submits empty fields too (`?q=&type=…`), as before this change.
- Codex round 1 (needs-attention, medium): after a chip's client-side Remove navigation the
  uncontrolled selects kept their old value, and submitting the form re-applied the removed
  filter. Fixed by keying the form on the applied list; the chip e2e test now checks the select
  and submits the form (red first: without the key the select still showed "skill"). The same
  test raced its next click against the navigation; it now waits for each chip removal.

- Browser QA findings, all fixed with tests:
  1. (medium) Keyboard Next/Previous dropped focus to `<body>` when the link used was gone on the
     new page: pagination links end in `#artifact-list`, a focusable wrapper around the list that
     `FocusFragment` focuses (e2e keyboard test).
  2. The Tag field had no `maxLength`; it now takes the tag limit (64), like the artifact form.
     A comma in it is still refused with the URL wording, since the GET form puts it in the URL.
  3. The bulk note said "that match the filters" right after "No filter is set"; unfiltered
     lists now read "This is all N artifacts, on every page.", and Show: All (which has a chip)
     reads "No other filter is set".
  4. `?q=nomatch&page=3` said "showing page 1, the last"; an empty list now says only "Page 3
     does not exist."
  5. A page number over nine digits was refused as invalid; any positive integer is now read
     (capped at `Number.MAX_SAFE_INTEGER`) and shows the last page with its notice.
  6. "Clear filters" dropped the sort while chip Remove links kept it; it now keeps the order.
  7. Sort header links used the browser's default focus ring; they now use the design system's
     2px `outline-ring`.

## Lessons recorded

- Updated [2026-11-05 client components must not import core](../lessons/2026-11-05-client-components-must-not-import-core.md):
  a browser-reachable `lib/` re-export of a core value breaks Storybook; give it a subpath export.

## Follow-ups

- Phase 3 (search) on its own PR.
