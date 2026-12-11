---
id: 2031
title: "Model requests: update tools take a patch, not a second copy of the schema"
phase: 2
plan: "M-5"
status: not-started
depends_on: []
blocked_by: ""
owner: ""
branch: ""
pr: ""
updated: 2026-12-11
---

# 2031 · Model requests: update tools take a patch, not a second copy of the schema

- **Report:** [M. Bytes added to model requests](../../docs/reports/2026-12-11-network-bytes-review.md#m-bytes-added-to-model-requests) (M-5)
- **Depends on:** none
- **Batch:** model requests, with [2030](2030-artifact-guidance-in-one-place.md), [2032](2032-goal-carrier-sends-changes.md), [3007](3007-coordinator-rules-sent-once.md), [3008](3008-deferred-tool-groups-for-up-front-providers.md), [3009](3009-cursor-instructions-once-per-agent.md). See the [index](0000-index.md#batches).
- **Size:** S
- **Area:** `apps/backend/src/core/agent-tools.ts` (artifact and ticket tools). Read first: [tickets.md](../../docs/architecture/tickets.md), [transcript-artifacts-agent-guide.md](../../docs/architecture/transcript-artifacts-agent-guide.md).

## Goal

A sub-schema shared by a create tool and its update tool is published once.

## Finding covered

| ID | What | Where | Size | Evidence |
| --- | --- | --- | --- | --- |
| M-5 | Shared sub-schemas are published twice (artifact draft 2,020 B, ticket sections 1,951 B). | `apps/backend/src/core/agent-tools.ts:1028-1130` | About 4 KB | reported |

Evidence labels are the report's: *checked* means the code path was re-read for the report, *reported* means it rests on one sub-review. Sizes are *measured*, *computed* or *estimate* as stated.

## Work

- [ ] Re-open each cited site on the current tree and record drift in Notes.
- [ ] Check whether each provider resolves `$ref` inside a tool's input schema. If any does not, use the patch form below.
- [ ] Give `update_*` a narrower input that names only what it may change, and validate the merged result on the backend.
- [ ] Update the size pins.

## Tests

- [ ] Every existing update call shape in the tool tests is still accepted.
- [ ] An update that would produce an invalid artifact or ticket is refused by the backend.

## Invariants to keep

- The backend validates the full merged value whatever the published schema says.
- Older clients, older backends and older nodes keep working: a new field or answer form is negotiated or ignored when unknown. Follow [version-compatibility.md](../../docs/architecture/version-compatibility.md#domain-contracts) for any command or contract change.

## Decisions

1. **How to stop the repeat.**
   - **A patch-shaped update input (recommended)**. Pros: works on every provider. Cons: the update schema says less about the result.
   - `$ref` to one definition. Pros: full detail kept. Cons: not every provider follows references in tool schemas.

## Done when

- [ ] The worker tool list pin falls by about 4 KB.

## Validation

`mise run format:check`, `mise run lint`, `mise run typecheck`, and the owning tests through `mise run test:files`. No scenario suite applies. Review preparation runs `mise run test` once against the committed branch. Follow `AGENTS.md`, "Choosing validation for a change".

## Needs live evidence or user approval

- Nothing beyond the tests above.

## Notes

None yet.
