---
id: 3007
title: "Coordinator: fixed rules go out once, not in every turn's message"
phase: 3
plan: "M-1"
status: not-started
depends_on: []
blocked_by: ""
owner: ""
branch: ""
pr: ""
updated: 2026-12-11
---

# 3007 · Coordinator: fixed rules go out once, not in every turn's message

- **Report:** [M. Bytes added to model requests](../../docs/reports/2026-12-11-network-bytes-review.md#m-bytes-added-to-model-requests) (M-1)
- **Depends on:** none
- **Batch:** model requests, with [2030](2030-artifact-guidance-in-one-place.md), [2031](2031-shared-sub-schemas-published-once.md), [2032](2032-goal-carrier-sends-changes.md), [3008](3008-deferred-tool-groups-for-up-front-providers.md), [3009](3009-cursor-instructions-once-per-agent.md). See the [index](0000-index.md#batches).
- **Size:** L
- **Area:** `apps/backend/src/core/native-agent/service.ts`, `apps/backend/src/core/coordinator/`, each bridge's system-instruction path. Read first: [coordinator.md](../../docs/architecture/coordinator.md), [coordinator-live-conformance.md](../../docs/development/coordinator-live-conformance.md), [coordinator-read-only-decisions.md](../../docs/architecture/coordinator-read-only-decisions.md).

## Goal

A coordinator turn carries the few hundred bytes that change, and the rules are not repeated through the history.

## Finding covered

| ID | What | Where | Size | Evidence |
| --- | --- | --- | --- | --- |
| M-1 | The coordinator context is built and prefixed to every prompt, mail wakes included. All but 213 of its 8,952 B are fixed rules. Because the block is in the user message it accumulates. | `apps/backend/src/core/native-agent/service.ts:1436-1456` | 8,952 B a turn; about 268 KB of repeated rules in history after 30 turns, resent on every later request until compaction | checked |

Evidence labels are the report's: *checked* means the code path was re-read for the report, *reported* means it rests on one sub-review. Sizes are *measured*, *computed* or *estimate* as stated.

## Work

- [ ] Re-open each cited site on the current tree and record drift in Notes.
- [ ] List, per qualified coordinator platform, the channel that carries system instructions and whether it survives a compaction and a resume.
- [ ] Send the fixed rules through that channel at session start, and keep project, branch, commit and "Waiting on" in the per-turn block.
- [ ] Resend the rules after a compaction or when a new provider session or agent is created.
- [ ] Keep the present form for a platform with no reliable channel or no compaction signal, and say so in the qualification table.
- [ ] Update `coordinator.md`, which accepts the per-turn cost.

## Tests

- [ ] Turn two of a coordinator session carries no fixed rules in the user message.
- [ ] The first turn after a compaction or a new agent carries them again.
- [ ] The "Waiting on" line is present on every turn.
- [ ] A platform without the channel keeps the full block.

## Invariants to keep

- The read-only boundary is enforced by policy and the shell allowlist, never by this text alone.
- The "Waiting on" line survives compaction on every platform.
- A coordinator never runs a turn without the rules somewhere in its context.

## Decisions

1. **Where the fixed rules live.**
   - **The provider's system channel, resent after compaction (recommended)**. Pros: paid once per context, and cacheable by the provider. Cons: a per-platform channel and a compaction signal to get right.
   - A shorter per-turn block. Pros: no channel work. Cons: still accumulates, only more slowly.
   - Leave it. Pros: the documented behaviour. Cons: about 2,200 tokens a turn, repeated in history.

## Done when

- [ ] A recorded-request fixture shows the per-turn block under 1 KB, and the live coordinator conformance suite passes on each platform changed.

## Validation

`mise run format:check`, `mise run lint`, `mise run typecheck`, and the owning tests through `mise run test:files`. No scenario suite applies. Review preparation runs `mise run test` once against the committed branch. Follow `AGENTS.md`, "Choosing validation for a change".

## Needs live evidence or user approval

- The live coordinator conformance suite makes paid provider calls: ask the user before running it.
- Whether coordinators still follow the rules across long sessions is a behaviour question that only live sessions answer.

## Notes

None yet.
