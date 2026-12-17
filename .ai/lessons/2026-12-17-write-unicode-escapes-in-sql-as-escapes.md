---
title: Write Unicode escapes in SQL and docs as escapes, and check files for the raw character
date: 2026-12-17
tags: [sql, migrations, tooling, json]
source: .ai/runs/2026-12-17-artifact-list-content-search.md
---

# Write Unicode escapes in SQL and docs as escapes, and check files for the raw character

## Context

Migration 0012 replaces the JSON escape `\u0000` in `artifact_versions.files` with the escape
`\ufffd` before `json_extract`. Written through a shell heredoc by the agent's tooling, the six
characters `\ufffd` arrived in the file as the single character U+FFFD. SQL comments, the ADR
and the run log got the same substitution. For a file holding a literal backslash before
`u0000` (JSON `\\u0000`) the replacement then produced a backslash followed by U+FFFD, an
invalid JSON escape, and the artifact write failed with "malformed JSON". Only a test with a
literal `\u0000` file showed it; lint, typecheck and the other tests passed.

## Lesson

A `\uXXXX` sequence that must reach a file as six ASCII characters (SQL string literals,
Markdown about escapes, JSON fixtures) can be decoded on the way by the editing tool. In SQL a
decoded escape still runs and fails only on particular data.

## How to apply

- Write such text through a script that builds it from parts (`BS + "u" + "fffd"` in Python) or
  with `printf`, not as a literal in a heredoc or an edit.
- After writing, check: `grep -c $'\xef\xbf\xbd' <file>` must print 0 unless the file is meant to
  hold U+FFFD.
- Give SQL that rewrites JSON escapes a test with the escape's literal text in the content, not
  only the decoded character.
