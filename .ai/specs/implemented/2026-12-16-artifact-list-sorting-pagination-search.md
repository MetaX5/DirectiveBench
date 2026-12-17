---
id: SPEC-129
title: Artifacts list sorting, pagination, content search, more filters and filter chips (issue 53)
status: implemented
created: 2026-12-16
updated: 2026-12-17
category: feature
related: [SPEC-101, SPEC-124, SPEC-125, SPEC-126, SPEC-006, SPEC-014]
---

# SPEC-129 — Artifacts list sorting, pagination, content search, more filters and filter chips (issue 53)

## 📝 TLDR

Proposed (not built yet): today `/artifacts` renders every matching artifact on one page, sorted by
name, searches only name and description, filters only by repository, type and category, and
always lists missing artifacts. This spec delivers the rest of SPEC-101 FR-101-11 for people who
keep many repositories in DirectiveBench: sorting, 50-per-page pagination, search in slug, tags
and the chosen version's content, source-format, tag, evaluation-status and lifecycle filters,
removable filter chips, and missing artifacts hidden unless asked for. Every control lives in the
URL, so a filtered, sorted page is bookmarkable.

## 📝 Resolved assumptions (autonomous defaults)

| # | Question | Chosen answer | Rationale |
| --- | --- | --- | --- |
| Q1 | One spec or one per capability (sorting/pagination, content search, filters, chips)? | One spec, four independently shippable phases (§Phasing). | The four share one URL contract, one query path and one bulk-fingerprint rule (SPEC-124 §19); separate specs would each redefine them. Each phase still ships alone. |
| Q2 | How is content searched at 10 000 artifacts? | A derived SQLite FTS5 index with the `trigram` tokenizer (`artifact_search`, migration 0012, kept in sync by triggers on `artifacts`), case-insensitive substring match; queries shorter than 3 characters match name, slug, description and tags only, without the index. Recorded in a new ADR. ✅ Confirmed by the maintainer on 2026-12-17. | Substring semantics keep today's "contains" behaviour. FTS5 trigram (SQLite ≥ 3.34) worked locally in `node:sqlite` on Node 22.23.2 (SQLite 3.51.3) and 24.21.0 (3.53.4); Node 22.16.0 is checked by the `oldest-node` CI job in Phase 3 step 1 before anything else is built on it. It adds a schema object and stores the indexed text again plus its trigram index (several times the text of chosen versions on disk), which is the reason for the confirmation. The index is derived: dropping it loses nothing. |
| Q3 | Which content is searched? | The files of the artifact's chosen version (`artifacts.source_version_id`), text files only. | It is the version the list row, the type and format describe (SPEC-126 FR-126-07). Searching every version would return artifacts for text they no longer contain. |
| Q4 | Are missing artifacts hidden by default (SPEC-101 §11 "Show removed") or listed as today (SPEC-125 UD-1)? | Hidden by default; a "Show" select offers "Active" (default), "Missing" and "All", `?lifecycle=`. With `repository`, "Active" keeps today's meaning (an active occurrence there); "Missing" and "All" match any occurrence there, active or removed. ✅ Confirmed by the maintainer on 2026-12-17. | SPEC-101 §11 and the issue ask for it, SPEC-125 A9 deferred it to this issue. It changes what an existing bookmark shows, so a human confirms. A filtered URL that leaves only missing artifacts gets a hint that points at "Show: All". Without the repository rule, `repository` + "Missing" could never match. |
| Q5 | The compatibility filter of FR-101-11? | Not in this spec; it stays planned. | Compatibility is not computed anywhere ("Not validated" on every row); a filter over a constant would be decorative. |
| Q6 | Page size? | Fixed at 50 (`ARTIFACT_LIST_PAGE_SIZE`), not a URL parameter. | FR-101-11 names 50 as the default; a size control is new surface nobody asked for. |
| Q7 | Pagination style? | Numbered pages via `?page=` (offset), Previous/Next plus "Page N of M". | 10 000 rows is small for offset paging in SQLite; a bookmark of page 3 is what users expect. Keyset cursors are not bookmarkable in a readable way. |
| Q8 | Several values per filter (two tags, two formats)? | One value per filter, as today. | The current filters take one value; a repeated parameter is already "invalid, ignored". Multi-value filters can be added later without breaking URLs. |
| Q9 | What does the bulk category action cover? | Every matching artifact on every page (SPEC-124 D27, §19), never one page. | Already decided by SPEC-124. |
| Q10 | Sort keys? | Name, Type, Latest score, vs. baseline (delta) and Last evaluation: the sortable columns the table already has. No "Updated" sort. | FR-101-11 lists "updated at", but the table has no such column; sorting by an invisible value looks random. Adding a column is a separate width decision (issue 122). |

## 📝 Problem Statement

The SPEC-101 acceptance criterion "Search by a word occurring only in the artifact content returns
the artifact" is unmet, and the list cannot narrow to "what regressed" or "what is a Cursor rule"
(FR-101-11). It also renders every row: at a few thousand artifacts the page is long and slow, and
NFR-101-01 (< 300 ms list queries at 10 000 artifacts) has never been measured (issue 53, PR 50
follow-up). Missing artifacts stay mixed into the list (SPEC-125 A9 deferred the "Show removed"
filter to this issue). Applied filters are visible only inside the form controls, so a user who
arrives from a bookmark cannot see or drop one filter at a glance.

## 📝 Proposed Solution

Extend the existing GET form and `ArtifactListFilter` rather than adding a client-side table:

- **URL contract** (all optional, Zod-validated at the page boundary as today, an invalid or
  repeated value ignored and named in the notice):

  | Parameter | Values | Default |
  | --- | --- | --- |
  | `q` | 1–200 characters (unchanged limit), no control character (`\p{Cc}`: U+0000 to U+001F, U+007F to U+009F, as for tags) | none |
  | `repository`, `type`, `category` | unchanged | none |
  | `format` | one of `ARTIFACT_FORMATS` | none |
  | `tag` | a tag as stored (SPEC-101 §11 tag rules) | none |
  | `status` | one of the display statuses (`passed`, `failed`, `regression`, `unstable`, `error`, `not-tested`, `not-comparable`) of the latest run | none |
  | `lifecycle` | `active`, `missing`, `all` | `active` |
  | `sort` | `name`, `type`, `score`, `delta`, `evaluated` | `name` |
  | `dir` | `asc`, `desc` | `asc` for `name` and `type`, `desc` for the others |
  | `page` | integer ≥ 1 | `1` |

  Filters (`q` … `lifecycle`) are keys of `ArtifactListFilter`; `sort`, `dir` and `page` are a
  separate `ArtifactListView`, so the bulk category form keeps posting the filter only (SPEC-124
  §11.4) and a bulk action never depends on the page or the order.
- **Search** matches name, slug, description, tags and the chosen version's text content,
  case-insensitively, as a substring.
- **Sorting** always ends with name, then id, so the order is total and pages never overlap.
  Empty values (no run, no score, no delta) sort last in both directions.
- **Pagination**: 50 rows per page; a page past the last shows the last page with a notice
  ("Page 9 does not exist; showing page 4, the last."), never an empty table.
- **Chips**: under the form, one chip per applied filter ("Type: skill", "Tag: review",
  "Search: reviewer"), each with a Remove link to the same URL without that parameter and with
  `page` dropped. "Clear filters" stays.

Alternatives considered:

- *Client-side table with in-memory sorting*: rejected; it ships 10 000 rows to the browser and
  breaks the server-rendered, JS-optional pattern of the page.
- *`LIKE '%q%'` over the JSON `files` column*: rejected; a full scan of all content per keystroke
  submit, and SQLite's `lower()` folds ASCII only (the reason text search runs in JS today).
- *FTS5 `unicode61` word tokenizer*: rejected; word-prefix matching changes today's substring
  semantics ("view" would no longer find "reviewer").

## 📝 Architecture

- **`packages/database`** (primary): one internal `matchingListKeys(db, filter)` replaces the
  three places that compute "the list" today: `listArtifacts`, `collectListedIds` (behind
  `listArtifactIds` and `setCategoryForListedArtifacts`, `artifacts.ts` ~2072 and ~2219) and the
  JS `matchesText` filter. It reads the *list keys* of every artifact that matches the SQL
  filters: id, name, type, and the latest run's `status`, `verdict`, and the `summary` fields
  `candidateOutcome`, `candidate.meanScore` and `delta` via `json_extract`, from one
  `ROW_NUMBER() OVER (PARTITION BY artifact_id ORDER BY started_at DESC, id DESC)` query (no
  full `summary` JSON is loaded, unlike `latestRunsByArtifact` today). "Latest run" has one
  definition, `started_at` descending then run `id` descending: the keys carry the chosen run
  id, and hydration shows exactly that run (`latestRunsByArtifact` is replaced by a lookup of
  those ids), so the status filter, the score sort and the displayed row never disagree on tied
  timestamps. It derives each display status
  and applies the `status` filter in JavaScript. The derivation is `runDisplayStatus`
  (`apps/web/lib/run-status.ts`) on top of `displayStatus`/`DISPLAY_STATUSES`
  (`benchmark-engine/scoring`), which `database` must not import (AGENTS.md §5,
  `core ← database`). All three are pure, so they move to `@directivebench/core`;
  `benchmark-engine/scoring` and `apps/web/lib/run-status.ts` re-export them.
  - `listArtifacts(db, filter, view)` sorts the keys (§Proposed Solution), slices one page and
    hydrates only that page with the existing versions/categories/occurrences/assignments/
    duplicate queries. It returns `ArtifactListPage`.
  - `collectListedIds` keeps its keyset batching for memory but gets its ids from the same
    conditions (SQL conditions plus the FTS `IN` set) and applies the `status` and short-`q`
    filters per batch, so the bulk recomputation matches the page for every new filter key.
- **Read snapshot**: the client has only `withTransaction` (`BEGIN IMMEDIATE`, the write lock,
  `client.ts` ~170). Phase 1 adds `withReadTransaction(handle, fn)`: `BEGIN DEFERRED` on the same
  queue and scope machinery, so the page's list, total and bulk ids come from one WAL snapshot
  without taking SQLite's write lock. Scope of that guarantee: writers on **other connections**
  (the runner process) are not blocked; statements on the **same handle** (a server action of
  the same web process) wait until `fn` ends, as they do for `withTransaction` today. `fn` runs
  only the list reads (no I/O, no rendering), so that wait is bounded by the NFR-101-01 query
  time; Phase 1 step 7 measures it. A separate read connection was rejected: it doubles the open
  handles and the migration/close lifecycle for a wait of a few hundred milliseconds at most.
  Tests: a write committed by a second connection during `fn` is not seen inside it; a write on
  the same handle issued during `fn` runs after it and succeeds; nesting is rejected like
  `withTransaction`.
- **Search index** `artifact_search` (FTS5, `tokenize='trigram'`): one row per artifact
  (`rowid` = the artifact's `rowid`), columns `name`, `slug`, `description`, `tags`, `content`.
  Kept in sync **by SQL triggers** created in migration 0012, not by each writer: `AFTER INSERT`
  on `artifacts`, `AFTER UPDATE OF name, slug, description, tags, source_version_id` on
  `artifacts`, and `AFTER DELETE` on `artifacts` (no delete path exists today, the trigger keeps
  a future one or a cascade correct). Because `content` comes from `artifact_versions`, two more
  triggers cover that table: `AFTER INSERT` and `AFTER UPDATE OF files` on `artifact_versions`
  re-index every artifact whose `source_version_id` is `NEW.id` (a version inserted after its
  pointer was set, or a future writer that edits files; versions are immutable today, but the
  index must not depend on it). Version deletes happen only by cascade from `artifacts`, which
  the artifacts delete trigger covers. `tags` is the decoded tags joined by a line feed,
  `(SELECT group_concat(value, char(10)) FROM json_each(<the artifact's tags>))`, never the JSON
  text, so a search never matches `[`, `"`, `,` or an escape backslash that no tag contains.
  `content` is
  `(SELECT group_concat(json_extract(f.value, '$.content'), char(10)) FROM artifact_versions v,
  json_each(<v.files with each NUL escape replaced>) f WHERE v.id = <the artifact's
  source_version_id>)`. Stored file content may hold U+0000 (discovery sniffs only the first
  8 KiB, and imports accept it), FTS5 stops indexing a value at U+0000, and SQLite's `replace()`
  on text stops at it too (migration 0010). So the NUL is replaced in the JSON text, where it is
  the escape `\u0000`, before `json_extract` decodes it: each NUL is indexed as U+FFFD, the
  repository's NUL substitute, and the text after it and the later files stay searchable
  (prototyped on `node:sqlite` 24: `before<NUL>after` finds both words and the next file).
  Escaped backslashes are set aside first (`\\` becomes `char(1)` and back afterwards), so
  only a real NUL escape is replaced: a file holding the literal six characters `\u0000` (JSON
  `\\u0000`) is indexed as written (Codex review of PR #328). Writers today
  (`insertArtifact`, `importArtifactVersion`, `refreshSourceFields`, the tag edits) need no
  change, and a new writer cannot forget the index. Migration 0012 creates the table and the
  triggers and backfills existing rows. An ADR records the choice (FTS5 trigram, triggers,
  derived data).
- **`apps/web/lib/artifacts.ts`**: parsing of the new parameters, chip model
  (`filterChips(filter) → { label, removeHref }[]`), pagination model, notices. All pure and unit
  tested.
- **`apps/web/app/artifacts/page.tsx`**: renders the chips, sortable column headers (links), the
  pagination nav and the new selects; reads the page and the bulk ids in **one read transaction**
  (SPEC-124 §19).
- **New UI component** `Pagination` (`apps/web/components/ui/pagination.tsx`), listed as missing in
  the design system today: a `nav` with `aria-label="Pages"`, Previous/Next links and the
  "Page N of M" text, with stories and a design-system page (AGENTS.md §7). Chips reuse the Tags
  card pattern (a `secondary` Badge plus an `outline` `sm` Button-styled Remove link); no new
  variant.

Takeaway: one new schema object (a derived index), one moved pure function, one new UI component;
the web app still never writes outside `@directivebench/database`.

## 📝 Data Model

- **Migration 0012** `artifact_search`:
  `CREATE VIRTUAL TABLE artifact_search USING fts5(name, slug, description, tags, content,
  tokenize='trigram')`, the five triggers of §Architecture, then a backfill `INSERT … SELECT`
  from `artifacts` with the same `content` expression. Drizzle cannot model virtual tables or
  triggers: the migration is hand-written SQL and the table is read through `sql` templates in
  one module. The migration test runs on the oldest supported Node (lesson 2026-11-17).
- One new index on an existing table: `artifacts_source_version_idx` on
  `artifacts(source_version_id)`, declared in `schema.ts` and created by migration 0012. The
  `artifact_versions` triggers look artifacts up by that column on every version write; without
  the index each version insert would scan `artifacts`, quadratic over a large first scan.
- No other change to existing tables. Sorting happens in memory on the matching keys, so no sort index
  is added. Whether `benchmark_runs` needs an `(artifact_version_id, started_at)` index for the
  window query is decided by the Phase 1 step 6 measurement, not up front.
- Sensitive data: the index holds the same text the `files` column already holds; nothing new is
  stored.

## 📝 API Contracts

```ts
// packages/database
export interface ArtifactListFilter {
  q?: string; type?: ArtifactType; category?: string; repository?: string;
  format?: ArtifactFormat; tag?: string; status?: DisplayStatus;
  /** Absent means 'active'. */
  lifecycle?: 'active' | 'missing' | 'all';
}
export interface ArtifactListView {
  sort?: 'name' | 'type' | 'score' | 'delta' | 'evaluated';
  dir?: 'asc' | 'desc';
  page?: number; // 1-based; clamped to the last page
}
export const ARTIFACT_LIST_PAGE_SIZE = 50;
export interface ArtifactListPage {
  items: ArtifactListItem[];
  total: number;      // every match, all pages
  page: number;       // the page shown, after clamping
  pageCount: number;  // ≥ 1
  requestedPage: number;
}
export function listArtifacts(db: Database, filter?: ArtifactListFilter,
  view?: ArtifactListView): Promise<ArtifactListPage>;
// unchanged signatures; both now honour the new filter keys through matchingListKeys
export function listArtifactIds(db: Database, filter?: ArtifactListFilter): Promise<string[]>;
export function setCategoryForListedArtifacts(/* unchanged */): Promise<SetCategoryForListedArtifactsOutcome>;
// new, packages/database/src/client.ts
export function withReadTransaction<T>(handle: DatabaseHandle,
  fn: (db: Database) => Promise<T>): Promise<T>;
```

`listArtifacts`'s return type changes; its callers are the `/artifacts` page and tests only
(no CLI or package consumer), so no compatibility shim.

## 📝 UI/UX

- **Form row** (existing GET form): Search (placeholder becomes "Name, tag or content"),
  Repository, Type, Category, plus Format, Tag (Input), Evaluation status and Show (Active /
  Missing / All) selects, then Apply and Clear filters. `sort` and `dir` ride along as hidden
  inputs; `page` does not, so applying filters returns to page 1. At 320px the controls wrap, as
  today.
- **Chips**: a list (`ul`, `aria-label="Applied filters"`) under the form, shown only when a
  filter is applied. A chip reads "<Filter>: <value label>" (the same label the select shows,
  e.g. the repository name with its provider when names clash). Its Remove link is named
  "Remove filter <Filter>: <value label>". `lifecycle=active` is the default and gets no chip.
  A Remove link's URL ends in `#filters`, the chip list's `id` (with `tabIndex=-1`), so after the
  navigation the focus lands on the remaining chips; when none is left the fragment targets the
  form (`#artifact-filters`). Every outcome gets its fragment (lesson 2026-11-12).
- **Sortable headers**: the Name, Type, Latest score, vs. baseline and Last evaluation header
  cells (their current texts, `page.tsx` ~183) become links that set `sort` (and flip `dir` when already active), keep the filters and drop
  `page`. The active header has `aria-sort="ascending|descending"` and a visible arrow icon with
  text in the accessible name ("Name, sorted ascending"). Other columns are not sortable.
- **Pagination** under the table: "Showing 51-100 of 1,234 artifacts", Previous and Next links
  (absent, not disabled, on the first and last page), "Page 2 of 25". Hidden when there is one
  page. No en/em dash in copy: the range uses a hyphen ("51-100").
- **Notices**: invalid parameters as today; a clamped page; when `lifecycle=active` hides every
  match but missing artifacts match, the empty state says "No active artifacts match. N missing
  artifacts match: show all." with a link to `lifecycle=all`.
- **Bulk category row** keeps its text; its count is the total over all pages, and the
  confirmation says "all N artifacts that match the filters, on every page" when there is more
  than one page. Its "No filter is set, so this is every artifact in the registry" sentence
  (`bulk-category-form.tsx` ~206) becomes false under the default `lifecycle=active`: it reads
  "No filter is set, so this is every active artifact" and `lifecycle=all` without other filters
  keeps the registry sentence.
- **Empty registry**: `registryEmpty` (`page.tsx` ~76) today means "no filter and no rows". Under
  the default `lifecycle=active` a registry holding only missing artifacts would show "No
  artifacts yet"; the page instead checks `hasArtifacts` and shows the missing-artifacts hint.
- **Form id**: the filter form gets `id="artifact-filters"` and `tabIndex=-1` (fragment target).
- **Missing badge** stays on rows shown with `lifecycle=missing|all`.
- Accessibility and themes per AGENTS.md §7: contrast checked on chips, the active sort header
  and the pagination text in both themes; buttons and links with pointer cursors.

Prototype: none (mockups attached to the spec PR when the browser provider is available).

## 📝 Edge Cases & Failure Scenarios

- **q shorter than 3 characters**, counted in Unicode code points (`[...q].length`, never
  `q.length`, which counts UTF-16 units: `😀a` is 2 code points and 3 units), the one rule
  shared by the list and the bulk recomputation through `matchingListKeys`: the trigram index
  cannot match it; the query matches name,
  slug, description and tags in JavaScript as today (no content). The Search hint says
  "Content is searched from 3 characters." A test pins both sides of the boundary (a 2- and a
  3-character query over the same names, one non-ASCII, one with a supplementary character such
  as `😀a` and `😀ab`).
- **Control characters in `q`**: `q` is a search box value, so a control character can only come
  from a crafted URL or form post. The `q` schema rejects every control character (`\p{Cc}`:
  U+0000 to U+001F and U+007F to U+009F, the same class as the tag rule): the value
  is ignored and named in the notice ("Ignored invalid value in the URL: q."), in the URL, in the
  bulk form and in the database API (`listArtifacts` and `setCategoryForListedArtifacts` refuse
  it, like the client's `refuseNulText` does for every parameter). Two reasons: FTS5 ends a query
  string at U+0000, and the index separates tags and files with a line feed, so a query without
  control characters can never match across two tags or two files. Tests: `?q=a%00b`,
  `?q=a%0Ab` and a bulk post with either are ignored with the notice, never a page error.
- **FTS5 query syntax in `q`**: the whole query is passed as one FTS5 string, `"` + `q` with every
  `"` doubled + `"`, bound as a statement parameter, never concatenated into SQL; `*`, `AND`,
  `NEAR`, `:` and `-` are then literal text. Tests cover each.
- **Case folding**: FTS5 folds case with its Unicode tables, which differ from
  `String.prototype.toLowerCase` for a few characters (e.g. `ß`). Name and description matches of
  queries ≥ 3 characters therefore follow SQLite's folding; a test pins the Polish and German
  examples. Accepted.
- **Binary or oversized files**: discovery stores only text (FR-102-17), so every stored file is
  indexed; the index holds what `files` holds.
- **Index drift**: the triggers fire for every write of an indexed column, so no writer can
  forget the index. A database test runs each existing writer (scan apply, rule 2 move, rule 3
  link, source-field refresh, tag add and remove, bundled import) and compares `artifact_search`
  with the backfill expression; a test updates an unindexed column and checks the trigger did not
  rewrite the row.
- **FTS5 missing** in a `node:sqlite` build: migration 0012 fails with the SQLite error; the CLI
  reports the failed migration as for any other migration. CI runs it on Node 22.16 and 24 on
  Linux, macOS and Windows.
- **A run in progress** has no display status yet: it counts as `not-tested` (as
  `runDisplayStatus` does today).
- **`status` with `lifecycle=missing`**: both apply; nothing special.
- **Page past the last** after filters narrowed: clamped with the notice.
- **Concurrent scan** between counting and rendering: both reads run in one
  `withReadTransaction` (`BEGIN DEFERRED`, WAL snapshot), so the page, the total and the bulk
  fingerprint describe one snapshot, and the runner's writes are not blocked meanwhile.
- **Sorting by score or delta** where runs used different suites: the value is each artifact's own
  latest run, never an average across suites (SPEC-101 acceptance criterion).

## 📝 Risks & Impact Review

- **Default change (Q4)**: missing artifacts disappear from the default view and from bookmarks
  without `lifecycle`. Mitigated by the empty-state hint and the Show select; reversible by
  changing the default.
- **Schema object (Q2)**: migration 0012 is forward-only like the others. Rollback is one
  transaction that drops the five triggers **first** and then `artifact_search`, losing nothing;
  dropping only the table would leave triggers that make every artifact write fail. The rollback
  SQL ships beside the migration (as SPEC-124 did for 0005) and a test runs it, then a scan, then
  a tag edit. Disk use grows by roughly three times the stored
  text of chosen versions.
- **Moving `displayStatus` and `runDisplayStatus` to `core`** touches `benchmark-engine` and web
  imports; re-exports keep both old paths working.
- **Triggers** run inside every artifact and version write; their cost is one indexed lookup by
  `source_version_id` plus one FTS row rewrite per changed artifact. Phase 3 step 4 measures a
  first scan of a repository with 10 000 artifacts with and without migration 0012 and records
  both in the run log.
- **Cohesion**: Phase 3 (schema object, triggers, ADR) is a different risk class from the rest; it
  ships on its own PR after Phases 1 and 2, and can be split into its own spec if the ADR review
  asks for it.
- **`listArtifacts` return type** changes; internal callers only.

## 📋 Phasing

1. **Phase 1, sorting and pagination**: `ArtifactListView`, one matching-keys query for the list
   and the bulk action, `withReadTransaction`, sortable headers, `Pagination` component, NFR
   measurement.
2. **Phase 2, more filters and lifecycle**: `format`, `tag`, `status`, `lifecycle` (default
   `active`), notices and the empty-state hint.
3. **Phase 3, search**: ADR, migration 0012 with triggers, `q` over the index (≥ 3 characters),
   slug and tags for short queries.
4. **Phase 4, chips**: chip model and list, Remove links and focus.

Each phase ships alone and leaves the list working.

## 📋 Implementation Plan

### Phase 1: sorting and pagination
1. Move `displayStatus`, `DISPLAY_STATUSES` and `runDisplayStatus` to `@directivebench/core`;
   re-export from `benchmark-engine/scoring` and `apps/web/lib/run-status.ts`. Tests move with
   them.
2. `withReadTransaction` in `packages/database/src/client.ts` (`BEGIN DEFERRED`, shared queue,
   nesting rejected). Tests: snapshot isolation against a write on a second connection, a
   same-handle write waiting and then succeeding, rollback on error, nesting refused.
3. `matchingListKeys` (window query with `json_extract`), used by `listArtifacts`,
   `collectListedIds` and so by `listArtifactIds` and `setCategoryForListedArtifacts`. Sort with
   the total order of §Proposed Solution, slice, hydrate one page; return `ArtifactListPage`.
   Database tests: every sort key both ways, empty values last, ties by name then id, page
   clamping, page count with 0, 50 and 51 matches, bulk recomputation equal to the listed ids,
   and two runs with one `started_at` and different outcomes (filter, sort and row agree).
4. Parse `sort`, `dir`, `page` in `apps/web/lib/artifacts.ts` (invalid → ignored with notice);
   header link and pagination models. Unit tests.
5. `Pagination` component with stories (both themes, axe) and a design-system page.
6. Page: sortable headers, pagination nav, list and bulk ids in one `withReadTransaction`.
   Playwright: sort by name desc, page 2 with 51 seeded artifacts, reload keeps both, bulk count
   and assignment cover both pages.
7. NFR-101-01: seed 10 000 artifacts (versions, occurrences, categories, runs) through repository
   functions; measure `listArtifacts` for the default view, a sort by score and the last page;
   record the median of 10 runs in the run log, and add the `benchmark_runs` index only if the
   budget is missed. Not a CI timing assertion; the seed helper lives in the database test
   utilities.

### Phase 2: more filters and lifecycle
1. `format`, `tag` (`EXISTS (SELECT 1 FROM json_each(artifacts.tags) WHERE value = ?)`) and
   `lifecycle` (with the repository rule of Q4) in `listConditions`; `status` on the keys.
   Database tests per filter, combined, and a bulk recomputation with each new key.
2. `ARTIFACT_LIST_PARAMS`, `parseArtifactListParams` and `parseArtifactListForm` take the new
   keys (so the bulk form posts them); select options (formats from `ARTIFACT_FORMATS`,
   statuses with `DISPLAY_STATUS_LABELS`); empty-state hint and bulk sentence models. Unit tests.
3. Page controls, `registryEmpty` through `hasArtifacts`. Playwright: each filter narrows and
   survives reload; a missing artifact is hidden by default and shown under Missing and All;
   the hint link works; a registry with only missing artifacts shows the hint, not "No artifacts
   yet". Update `missing-occurrences.spec.ts` expectations that assumed missing rows are listed
   by default.

### Phase 3: search (own PR)
1. CI probe first: a migration test that creates an FTS5 trigram table, green on the
   `oldest-node` job (22.16.0) and on Windows and macOS. Stop and re-plan if it is red.
2. ADR for the search index. Migration 0012 (table, triggers, backfill) with its migration test;
   trigger tests per writer (§Edge Cases "Index drift"), a version inserted after its pointer, an `UPDATE OF files` on the chosen version, and the rollback script followed by a scan and a tag edit.
3. `q` via `artifact_search MATCH ?` with the quoting rule for ≥ 3 characters, JS fallback over
   name, slug, description and tags below, in `matchingListKeys` and `collectListedIds`. Tests:
   a word only in a supporting file, a file with a NUL after 8 KiB followed by text and by a
   second file (both found), a file holding the literal text `\u0000`, a slug, a tag, tags holding `"`, `\`, `,` and `[` matched
   literally with no match across two tags, Polish and German folding, the 2/3-character
   boundary, `"`, `*`, `AND`, `NEAR`, `-`.
4. Re-run the Phase 1 measurement with a search and record it; measure a first scan of 10 000
   artifacts with and without migration 0012 (trigger cost) and record both.
5. Page placeholder and hint. Playwright: a content-only word finds the demo skill (SPEC-101
   acceptance criterion).

### Phase 4: chips
1. `filterChips(filter, labels)` and remove hrefs (drop the parameter and `page`, keep sort and
   dir, add the fragment). Unit tests for every filter key, default lifecycle without chip,
   clashing repository names.
2. Chip list on the page with focus handling. Playwright: removing one chip keeps the others and
   the sort; keyboard only; 320px; both themes contrast.

Each phase: `pnpm lint && pnpm typecheck && pnpm test` (100 % coverage), `pnpm test:e2e`,
`pnpm test:storybook`, browser QA agent and Codex review (AGENTS.md §2.14). Phases 1, 2 and 4 can
share one PR; Phase 3 gets its own.

## Out of scope

- Compatibility filter (Q5), "Possible duplicates" filter (SPEC-126 §19), multi-value filters
  (Q8), page-size control (Q6), saved views, CLI list command changes.

## Implementation status

- **Phases 1, 2 and 4 implemented (verified on 2026-12-17, PR #325):**
  - Database: `ArtifactListView`, `ARTIFACT_LIST_PAGE_SIZE` (50), `ArtifactListPage`, the
    `format`, `tag`, `status` and `lifecycle` filters (default `active`), one `matchingListKeys`
    for the page and the bulk ids, the latest run chosen once by `started_at`, then id, and
    `withReadTransaction`. Verified by `packages/database/test/artifact-list-view.test.ts` and
    `client.test.ts`, at 100 % coverage; NFR at 10,000 artifacts in
    `artifact-list-scale.test.ts` (default 63 ms, sort by score 64 ms, last page 62 ms against a
    300 ms budget).
  - Web: sortable headers with `aria-sort`, the `Pagination` primitive, the new filter controls,
    notices, the empty-state hint for missing artifacts, filter chips with Remove links and focus
    handling, and bulk notes that cover every page. Verified by
    `apps/web/test/artifact-list-view.test.ts`, `categories.test.ts`, `artifacts.test.ts` and
    `apps/web/e2e/artifact-list.spec.ts` (full e2e 229 passed), Storybook (366 passed), a browser
    QA agent (seven findings, all fixed with tests) and Codex review (approve).
  - Not verified: a screen reader, Firefox and Safari.
- **Phase 3 implemented (verified on 2026-12-17, PR #328):**
  - Database: migration 0012 (an FTS5 `trigram` table over name, slug, description, tags and the
    chosen version's files, kept by triggers that fire only on a real change, with a backfill),
    `artifacts_source_version_idx`, and `q` matched through the index for 3+ characters and over
    name, slug, description and tags in JavaScript for shorter queries, in the list and the bulk
    ids alike. ADR-0016 (accepted). Verified by `fts5-trigram.test.ts` (also on the Node 22.16.0,
    macOS and Windows CI jobs), `artifact-search.test.ts` and the migration test in
    `client.test.ts`, at 100 % coverage; at 10,000 artifacts a search takes 57 to 113 ms (budget
    300 ms), and a first scan 7.5 s against 4.0 s without the index (accepted).
  - Web: the `q` control-character refusal, the search hint and placeholder. Verified by
    `apps/web/test/artifacts.test.ts` and the Playwright search test (full e2e 230 passed), a
    browser QA pass and Codex review (approve after one fixed finding).
  - Not verified: a screen reader, Firefox and Safari.
