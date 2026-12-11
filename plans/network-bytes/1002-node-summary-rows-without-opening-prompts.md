---
id: 1002
title: "Federation: node summary reads omit settled opening prompts"
phase: 1
plan: "F-2 (opening prompts)"
status: not-started
depends_on: []
blocked_by: ""
owner: ""
branch: ""
pr: ""
updated: 2026-12-11
---

# 1002 · Federation: node summary reads omit settled opening prompts

- **Report:** [F. Between nodes](../../docs/reports/2026-12-11-network-bytes-review.md#f-between-nodes) (F-2 (opening prompts))
- **Depends on:** none
- **Batch:** small backend fixes, with [1005](1005-pr-batch-contexts-only-when-due.md), [1006](1006-background-fetch-without-tags.md), [1007](1007-lean-tool-schemas.md), [1008](1008-lean-environment-naming-run.md), [1009](1009-conditional-small-outbound-reads.md), [1013](1013-identity-for-host-bridges.md), [1014](1014-watched-pr-sweep-only-when-notifying.md). See the [index](0000-index.md#batches).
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

- [ ] Re-open each cited site on the current tree and record drift in Notes.
- [ ] Add `omitSettledInitialPrompt: true` to `NODE_SUMMARY_ENVIRONMENT_READ_ARGS`.
- [ ] Confirm the summary projection reads `hasInitialPrompt` and never the prompt text.

## Tests

- [ ] The summary read's arguments include the flag.
- [ ] The projected node summary is identical for fixture rows with and without prompts.

## Invariants to keep

- An older leaf ignores the argument and answers as today.
- One presentation for both paths: remote rows list the same way as local ones.

## Decisions

No material decisions: the change has one sensible form.

## Done when

- [ ] A summary read of an environment with a settled prompt carries no prompt text.

## Validation

`mise run format:check`, `mise run lint`, `mise run typecheck`, and the owning tests through `mise run test:files`. No scenario suite applies. Review preparation runs `mise run test` once against the committed branch. Follow `AGENTS.md`, "Choosing validation for a change".

## Needs live evidence or user approval

- Nothing beyond the tests above.

## Notes

None yet.
