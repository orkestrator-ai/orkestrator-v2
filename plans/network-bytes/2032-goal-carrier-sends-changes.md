---
id: 2032
title: "Goals: later iterations send what changed"
phase: 2
plan: "M-6"
status: not-started
depends_on: []
blocked_by: ""
owner: ""
branch: ""
pr: ""
updated: 2026-12-11
---

# 2032 · Goals: later iterations send what changed

- **Report:** [M. Bytes added to model requests](../../docs/reports/2026-12-11-network-bytes-review.md#m-bytes-added-to-model-requests) (M-6)
- **Depends on:** none
- **Batch:** model requests, with [2030](2030-artifact-guidance-in-one-place.md), [2031](2031-shared-sub-schemas-published-once.md), [3007](3007-coordinator-rules-sent-once.md), [3008](3008-deferred-tool-groups-for-up-front-providers.md), [3009](3009-cursor-instructions-once-per-agent.md). See the [index](0000-index.md#batches).
- **Size:** S
- **Area:** `packages/protocol/src/native-agent-goal.ts`, backend `native-agent/goal*`. Read first: [goals.md](../../docs/architecture/goals.md).

## Goal

A goal iteration after the first does not resend the objective and the fixed text.

## Finding covered

| ID | What | Where | Size | Evidence |
| --- | --- | --- | --- | --- |
| M-6 | A goal iteration resends the objective and 947 B of boilerplate, up to 100 times. | `packages/protocol/src/native-agent-goal.ts:736-779` | Small | reported; the carrier is also what survives compaction |

Evidence labels are the report's: *checked* means the code path was re-read for the report, *reported* means it rests on one sub-review. Sizes are *measured*, *computed* or *estimate* as stated.

## Work

- [ ] Re-open each cited site on the current tree and record drift in Notes.
- [ ] Read `goals.md` for what the carrier must hold after a compaction.
- [ ] Send the goal id and changed fields after the first iteration, and the full carrier again after a compaction or a new provider session.
- [ ] Stop if the provider gives no reliable compaction signal: the full carrier is then the only safe form.

## Tests

- [ ] Iteration two carries no objective text.
- [ ] The iteration after a compaction carries the full carrier.
- [ ] `report_goal` handling is unchanged.

## Invariants to keep

- A goal's objective is always recoverable by the agent after compaction.
- Goal stop and budget rules are unchanged.

## Decisions

1. **Whether the saving is worth the risk.**
   - **Build it only for providers with a compaction signal (recommended)**. Pros: no goal ever loses its objective. Cons: two carrier forms.
   - Leave it. Pros: one form. Cons: up to about 95 KB per long goal, repeated in history.

## Done when

- [ ] A goal fixture's per-iteration bytes are in Notes, before and after.

## Validation

`mise run format:check`, `mise run lint`, `mise run typecheck`, and the owning tests through `mise run test:files`. No scenario suite applies. Review preparation runs `mise run test` once against the committed branch. Follow `AGENTS.md`, "Choosing validation for a change".

## Needs live evidence or user approval

- Whether a real agent keeps to the goal with the short carrier needs a paid model turn. Ask the user first.

## Notes

None yet.
