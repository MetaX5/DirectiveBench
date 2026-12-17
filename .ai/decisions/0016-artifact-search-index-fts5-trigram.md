# ADR-0016: Search artifact content through a derived FTS5 trigram index kept by triggers

- **Status:** Accepted
- **Date:** 2026-12-17
- **Deciders:** Project maintainer (SPEC-129 Q2 confirmed on 2026-12-17; this record and the
  first-scan cost below accepted on 2026-12-17)
- **Related:** [SPEC-129](../specs/implemented/2026-12-16-artifact-list-sorting-pagination-search.md) Q2,
  §Architecture, §Data Model, §Edge Cases; [ADR-0002](0002-sqlite-with-node-sqlite.md); issue #53;
  run log [2026-12-17-artifact-list-content-search](../runs/2026-12-17-artifact-list-content-search.md)

## Context

The Artifacts list must find an artifact by any text it holds, including its files (SPEC-101,
issue #53), at 10 000 artifacts within the list budget (NFR-101-01). Until now the search box
matched name and description in JavaScript. File content lives in `artifact_versions.files`, a
JSON array; a substring scan of it per request reads every stored file. Search must keep today's
behaviour: a case-insensitive substring, not word matching.

## Decision

1. A virtual table `artifact_search` (`fts5(name, slug, description, tags, content,
   tokenize='trigram')`, migration 0012) holds one row per artifact, `rowid` = the artifact's
   rowid. `tags` is the decoded tags joined by a line feed; `content` is the chosen version's
   (`source_version_id`) files joined by a line feed, with each JSON `\u0000` escape replaced by
   the escape `\ufffd` before decoding (FTS5 stops indexing a value at U+0000). An escaped
   backslash is set aside as `char(1)` first (JSON text never holds it raw), so the six characters
   `\u0000` in a file are indexed as written.
2. **Triggers** keep it in sync: after insert, after update of `name`, `slug`, `description`,
   `tags` or `source_version_id`, and after delete on `artifacts`; after insert and after update
   of `files` on `artifact_versions` (re-index the artifacts whose chosen version it is, through
   the new index `artifacts_source_version_idx`). No writer calls the index; a new writer cannot
   forget it.
3. The index is **derived data**: dropping it loses nothing. Rollback drops the five triggers
   first, then the table and the index (the order is documented in the migration and tested).
4. A query of 3 or more code points is one quoted FTS5 string (`"` + the query with `"` doubled +
   `"`), bound as a parameter, so FTS5 operators are literal text. Shorter queries cannot use
   trigrams; they match name, slug, description and tags in JavaScript, without content. A query
   with a control character is refused, so it never matches across two tags or two files.

## Alternatives considered

- **`LIKE '%q%'` over the JSON column**: a full scan of all stored text per request, and it
  matches JSON escapes and punctuation instead of the text.
- **FTS5 `unicode61` (word tokens)**: word-prefix matching changes the substring behaviour users
  have today ("view" would no longer find "review").
- **Writers update the index**: six writers today (scan apply, rule 2 and rule 3, source-field
  refresh, tag edits, bundled import), and any new one must remember it; triggers cannot be
  forgotten and run in the writer's transaction.
- **A search engine outside SQLite**: a new dependency and process, against ADR-0001's local-first
  single-file database.

## Consequences

- Disk use grows by roughly three times the text of chosen versions (the stored copy plus its
  trigram index).
- Every write of an indexed column costs one FTS row rewrite; a version write also costs one
  indexed lookup by `source_version_id`. A first scan of 10 000 new artifacts takes 7.5 s with
  the index against 4.0 s without it (run log); accepted by the maintainer on 2026-12-17. A
  rescan with unchanged content costs nothing extra, since the update triggers fire only on a
  real change.
- FTS5 with `trigram` needs SQLite 3.34+. Node 22.16.0's `node:sqlite` bundles 3.49.1; a test runs
  on the `oldest-node`, macOS and Windows CI jobs.
- Case folding of names and descriptions follows SQLite's Unicode tables for queries of 3+ code
  points, which differ from `toLowerCase` for a few characters (accepted in SPEC-129).
- The mapping relies on the artifacts' implicit rowid. SQLite documents that `VACUUM` may renumber
  rowids of a table without an `INTEGER PRIMARY KEY`; the app never runs `VACUUM`, and a manual
  one keeps them in current SQLite (checked on 3.51). If the index ever drifts, rebuilding it is
  the migration's backfill after a `DELETE FROM artifact_search`.
- The schema test excludes the virtual table and its shadow tables; Drizzle does not model them.

## Status

Proposed. Becomes Accepted when the maintainer reviews this record with the Phase 3 PR.
