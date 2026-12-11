---
id: 1008
title: "Environment naming uses the lean one-shot run"
phase: 1
plan: "X-5"
status: not-started
depends_on: []
blocked_by: ""
owner: ""
branch: ""
pr: ""
updated: 2026-12-11
---

# 1008 · Environment naming uses the lean one-shot run

- **Report:** [X. GitHub, git and npm](../../docs/reports/2026-12-11-network-bytes-review.md#x-github-git-and-npm) (X-5)
- **Depends on:** none
- **Batch:** small backend fixes, with [1002](1002-node-summary-rows-without-opening-prompts.md), [1005](1005-pr-batch-contexts-only-when-due.md), [1006](1006-background-fetch-without-tags.md), [1007](1007-lean-tool-schemas.md), [1009](1009-conditional-small-outbound-reads.md), [1013](1013-identity-for-host-bridges.md), [1014](1014-watched-pr-sweep-only-when-notifying.md). See the [index](0000-index.md#batches).
- **Size:** S
- **Area:** `apps/backend/src/core/commands/agent-support.ts`, `session-title-runners.ts`. Read first: [agent-engines.md](../../docs/architecture/agent-engines.md) (session titles).

## Goal

Naming a new environment sends the same small request a session title does, not a full agent run's.

## Finding covered

| ID | What | Where | Size | Evidence |
| --- | --- | --- | --- | --- |
| X-5 | Naming runs `codex exec … --ephemeral --ignore-user-config --ignore-rules` with none of the catalogue and feature disables the title runner uses. | `apps/backend/src/core/commands/agent-support.ts:637-654`; `apps/backend/src/core/session-title-runners.ts:81-83` | 15 to 40 KB of request against about 2 KB, per new environment and per retry (estimate) | reported |

Evidence labels are the report's: *checked* means the code path was re-read for the report, *reported* means it rests on one sub-review. Sizes are *measured*, *computed* or *estimate* as stated.

## Work

- [ ] Re-open each cited site on the current tree and record drift in Notes.
- [ ] Build the naming run from the title runner's one-shot arguments.

## Tests

- [ ] The naming command line carries the lean flags.
- [ ] A naming run against the fake model still returns a usable name.

## Invariants to keep

- Naming stays tool-free and bounded.
- A failed naming run never blocks environment creation.

## Decisions

No material decisions: the change has one sensible form.

## Done when

- [ ] The naming run and the title run share one argument builder.

## Validation

`mise run format:check`, `mise run lint`, `mise run typecheck`, and the owning tests through `mise run test:files`. No scenario suite applies. Review preparation runs `mise run test` once against the committed branch. Follow `AGENTS.md`, "Choosing validation for a change".

## Needs live evidence or user approval

- Request sizes against a real provider were not measured; that needs a paid call and the user's approval.

## Notes

None yet.
