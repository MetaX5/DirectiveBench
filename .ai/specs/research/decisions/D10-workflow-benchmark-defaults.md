# D10: Workflow benchmarks follow SPEC-127's defaults Q1 to Q8

- Date, owner: 2026-11-20, Mateusz Minkiewicz (maintainer)
- Context and the options weighed: issue #124 (E05-T01) asked for a design for benchmarking a
  whole repository workflow (D02 chains, slice S3). The draft
  [SPEC-127](../../2026-11-19-repository-workflow-benchmarks.md) resolved eight open questions with
  autonomous defaults and asked the maintainer to confirm or change each; Q5 (simulated outside
  tools) was marked as needing human confirmation because it widens the agent's tools beyond
  `edit-only`. The alternatives are listed per question in the spec's "Resolved assumptions"
  table (for example one session for the whole workflow, whole-set comparisons, live approvals,
  additive v1 fields, or splitting the spec).
- Decision and why: all eight defaults are confirmed as proposed. Q1: one new session per stage
  in one shared workspace, no resume. Q2: exactly one varying member per instruction set. Q3: the
  repository is always a fixture; a separate `benchmark snapshot` command writes one. Q4: scripted
  gate decisions at stage boundaries. Q5: generated stubs with a nonce-checked call ledger under
  the new `edit-and-simulated-tools` profile, never combined with `edit-and-shell`, offered for
  Claude Code only after the live check AC-12 passes
  ([ADR-0016](../../../decisions/0016-simulated-outside-tools-under-a-restricted-shell-profile.md)).
  Q6: one spec, delivered in phases. Q7: `schemaVersion: 2` with a pure v1 to v2 migration. Q8:
  D08's order is unchanged; S3 starts only when the maintainer schedules it. The defaults keep
  verdicts attributable to one artifact, runs repeatable and comparable, and relax no S1 rule.
- Consequences, and what would make us revisit it: the backlog of SPEC-127 §22 is filed; nothing
  is scheduled before S1 is done (D08). SPEC-127 stays a draft until the maintainer approves it.
  Revisit Q5 if AC-12 fails or a `claude` release changes Bash rule matching; revisit Q6 if a
  phase grows too large to ship on its own.
- Status: active
- Origin: the agent's defaults in SPEC-127, accepted by the maintainer on PR #298 on 2026-11-20.
