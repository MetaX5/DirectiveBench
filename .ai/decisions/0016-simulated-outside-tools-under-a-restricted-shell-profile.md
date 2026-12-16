# ADR-0016: Simulate outside tools with generated stubs under a restricted-shell profile

- **Status:** Proposed
- **Date:** 2026-12-16
- **Deciders:** Project maintainer (Q5 of SPEC-127 accepted on PR #298, 2026-11-20; pending review
  of this record)
- **Related:** [SPEC-127](../specs/2026-11-19-repository-workflow-benchmarks.md) FR-127-17 to
  FR-127-20, AC-7, AC-12 and Q5; [SPEC-203](../specs/2026-10-14-integration-claude-code.md) §7
  (permission profiles); [SPEC-118](../specs/2026-10-22-benchmark-own-skills-s1.md) FR-118-08 and
  FR-118-33; [ADR-0007](0007-local-runner-execution-and-isolation.md);
  [D10](../specs/research/decisions/D10-workflow-benchmark-defaults.md); issue #124

## Context

A repository workflow (SPEC-127) often ends in effects on outside services: a skill files a
ticket, comments on an issue or opens a pull request through a command-line tool. A benchmark
must be able to observe whether and how such a step happened, and a prohibited step must be
checkable (`simulated-call` with `max: 0`), without any real write to the service and without the
user's credentials being reachable.

S1 runs Claude Code stages under `edit-only` (no shell) or, for approved suites, `edit-and-shell`
(an unconfined shell). Neither fits: `edit-only` cannot call a command at all, so unchanged skills
fail at their usual tool calls, and `edit-and-shell` can reach the real service with the user's
credentials (subscription mode keeps the real `HOME`; an OS keychain is reachable on
`local-process`, ADR-0007).

The only shell restriction available without a container is Claude Code's own allow-rule matching
(`--allowedTools "Bash(<name> *)"` under `dontAsk`). Whether it refuses every escape (compound
commands, pipes, redirection, substitution, here-documents, newlines, globs, absolute paths) is
unverified, and SPEC-118's live check already refuted a similar allow-rule assumption for `Skill`
(FR-118-08). The prior that the matching is tight enough is low.

## Decision

1. **Stubs, not services.** A workflow may declare simulated tools by command name with scripted
   answers. DirectiveBench generates one stub executable per name and stage in a run-local
   directory outside the workspace. A stub answers from the script, never executes its arguments,
   never opens a network connection, and appends one line per call to a run-local call ledger.
   Stub source is DirectiveBench code, never suite content.
2. **Nonce-checked ledger.** Each stage's stubs carry a fresh random nonce (never in the
   environment or the prompt). The engine accepts only ledger lines that carry that stage's
   nonce, in sequence; anything else is `ledger-tampered`, an infrastructure error that stops the
   run.
3. **A new profile, `edit-and-simulated-tools`.** Stages that may call simulated tools run under
   `edit-only` plus `Bash` limited to `Bash(<name>)` and `Bash(<name> *)` for each declared tool,
   with `PATH` starting at the stub directory and no other shell rule. It needs an
   execution-approved suite version, like `edit-and-shell`.
4. **Never mixed with a real shell.** A workflow that declares simulated tools may not use
   `edit-and-shell` in any stage (`simulated-tools-with-real-shell`, refused at validation). Real
   local commands run only as approved `setup` commands or `command` assertions.
5. **Claude Code only after the live check.** The profile is offered with the `claude-code`
   adapter only after the opt-in live check AC-12 shows that every listed escape is refused under
   these rules. Until then simulated tools run only with the deterministic mock agent.

## Alternatives considered

- **Use `edit-and-shell` with stubs first on `PATH`.** Rejected: an unconfined shell can call the
  real binary by absolute path or reach credentials; the ledger would record only what the agent
  chose to route through the stub.
- **No simulated tools; grade only files.** Rejected: workflows whose value lies in a gated
  outside effect (ask before filing, never push on deny) could not be benchmarked at all.
- **A DirectiveBench MCP server as the simulated surface.** Deferred (SPEC-127 §19): skills would
  have to call MCP tools instead of their usual commands, so the benchmark would not run them
  unchanged.
- **Container or network isolation (`docker`).** Deferred (SPEC-127 §19): stronger, but adds a
  runtime dependency that local-first S1 users do not have.

## Benefits

- Unchanged skills can call their usual command names; outside effects become observable and
  checkable without real writes.
- The new surface is opt-in, approval-gated and never combined with a real shell.
- The gate on AC-12 keeps an unverified Claude Code behaviour from becoming a safety claim.

## Drawbacks

- It widens the agent's tool surface beyond `edit-only`, and its guarantee rests on Claude Code's
  rule matching, which DirectiveBench does not control and which may change between `claude`
  releases.
- The ledger is only as trustworthy as that restriction; the nonce detects forged lines from
  outside the stub, not a shell escape that never touches the ledger.
- If AC-12 fails, simulated tools stay mock-only until a stronger isolation exists.

## Consequences

- SPEC-203 §7 gains the `edit-and-simulated-tools` profile when Phase 3 of SPEC-127 is
  implemented, and records the AC-12 result with the `claude` version it was checked on.
- The comparability key includes the stub and notice versions and the tool scripts.
- Runs stay labelled "Not sandboxed"; this decision relaxes no S1 rule.

## Status

Proposed: the maintainer accepted the decision on PR #298 (2026-11-20); nothing is implemented
yet. Revisit when AC-12 fails, when a `claude` release changes Bash rule matching, or when a
container or MCP surface becomes available.
