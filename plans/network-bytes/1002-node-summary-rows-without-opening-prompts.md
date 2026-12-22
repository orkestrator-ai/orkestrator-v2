---
id: 1002
title: "Federation: node summary reads omit settled opening prompts"
phase: 1
plan: "F-2 (opening prompts)"
status: done
depends_on: []
blocked_by: ""
owner: "build pipeline (federation summaries and polls)"
branch: "network-bytes-tickets-d5f274ef5209-r1"
pr: "the federation summaries and polls pull request"
updated: 2026-12-12
---

# 1002 · Federation: node summary reads omit settled opening prompts

- **Report:** [F. Between nodes](../../docs/reports/2026-12-11-network-bytes-review.md#f-between-nodes) (F-2 (opening prompts))
- **Depends on:** none
- **Batch:** federation summaries and polls, with [2003](2003-conditional-node-summaries.md), [2015](2015-fewer-idle-requests-per-leaf.md), [2016](2016-batched-node-timers-per-window.md). Moved there from small backend fixes on 2026-12-12 so [2003](2003-conditional-node-summaries.md), which depends on it, lands in the same branch. See the [index](0000-index.md#batches).
- **Size:** S
- **Area:** `packages/protocol/src/node-summaries.ts`, backend `core/nodes`. Read first: [federation.md](../../docs/architecture/federation.md).

## Goal

A command node's 60 s summary read of a leaf stops carrying each environment's opening prompt, which the command node discards.

## Finding covered

| ID | What | Where | Size | Evidence |
| --- | --- | --- | --- | --- |
| F-2 | The summary read sends `{ includePrMonitorHealth: true }` only, without the `omitSettledInitialPrompt` the renderer's own list reads send, so every row carries its opening prompt. | `packages/protocol/src/node-summaries.ts:46`; `apps/web/src/lib/backend/projects-environments.ts:118`; `apps/backend/src/core/commands/registry-environments.ts:240-248` | One prompt per environment per project read, every 60 s per leaf; prompts are often several KB | checked |

Evidence labels are the report's: *checked* means the code path was re-read for the report, *reported* means it rests on one sub-review. Sizes are *measured*, *computed* or *estimate* as stated.

## Work

- [x] Re-open each cited site on the current tree and record drift in Notes.
- [x] Add `omitSettledInitialPrompt: true` to `NODE_SUMMARY_ENVIRONMENT_READ_ARGS`.
- [x] Confirm the summary projection reads `hasInitialPrompt` and never the prompt text.

## Tests

- [x] The summary read's arguments include the flag.
- [x] The projected node summary is identical for fixture rows with and without prompts.

## Invariants to keep

- An older leaf ignores the argument and answers as today.
- One presentation for both paths: remote rows list the same way as local ones.

## Decisions

No material decisions: the change has one sensible form.

## Done when

- [x] A summary read of an environment with a settled prompt carries no prompt text.

## Validation

`mise run format:check`, `mise run lint`, `mise run typecheck`, and the owning tests through `mise run test:files`. No scenario suite applies. Review preparation runs `mise run test` once against the committed branch. Follow [Choosing validation for a change](../../docs/development/testing-guide.md#choosing-validation-for-a-change).

## Needs live evidence or user approval

- Nothing beyond the tests above.

## Notes

- 2026-12-12, moved: this ticket left the small backend fixes batch for federation summaries and polls, so 2003 can follow it in one branch.
- 2026-12-12, drift: every cited site still holds. `node-summaries.ts:46` held the one-key `NODE_SUMMARY_ENVIRONMENT_READ_ARGS`; `projects-environments.ts:118` sends the flag on the renderer's own reads; `registry-environments.ts:236-248` already honoured `omitSettledInitialPrompt` on the summary form through `toEnvironmentListRow`, so only the argument was missing.
- 2026-12-12, projection: `toNodeEnvironmentSummary` reads neither `initialPrompt` nor `hasInitialPrompt`, so the summary rows are unchanged; the prompt text was only bytes on the wire. The ticket's "reads `hasInitialPrompt`" box is satisfied in the stronger form: it reads no prompt field at all.
- 2026-12-12, older leaves: the argument is optional in the `get_environment_snapshots` contract since version 1, and an unknown optional key is ignored, so a leaf that predates it answers with the prompt as before and the projection drops it.
- Tests: `packages/protocol/src/node-summaries.test.ts` ("summary reads ask the node to leave settled opening prompts out", "an environment summary is the same with or without the opening prompt") and `apps/backend/tests/commands-registry-environments-create.test.ts` ("a node summary read leaves a settled opening prompt out").
