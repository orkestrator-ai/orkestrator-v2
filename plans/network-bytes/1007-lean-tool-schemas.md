---
id: 1007
title: "Agent tools: publish lean schemas in the tool lists"
phase: 1
plan: "M-2 (schema bounds)"
status: not-started
depends_on: []
blocked_by: ""
owner: ""
branch: ""
pr: ""
updated: 2026-12-11
---

# 1007 · Agent tools: publish lean schemas in the tool lists

- **Report:** [M. Bytes added to model requests](../../docs/reports/2026-12-11-network-bytes-review.md#m-bytes-added-to-model-requests) (M-2 (schema bounds))
- **Depends on:** none
- **Batch:** small backend fixes, with [1002](1002-node-summary-rows-without-opening-prompts.md), [1005](1005-pr-batch-contexts-only-when-due.md), [1006](1006-background-fetch-without-tags.md), [1008](1008-lean-environment-naming-run.md), [1009](1009-conditional-small-outbound-reads.md), [1013](1013-identity-for-host-bridges.md), [1014](1014-watched-pr-sweep-only-when-notifying.md). See the [index](0000-index.md#batches).
- **Size:** S
- **Area:** `apps/backend/src/core/agent-tools.ts`, `apps/backend/src/core/control-mcp/tools.ts`, `control-mcp/lean-schema.ts`. Read first: [control-mcp.md](../../docs/architecture/control-mcp.md), [coordinator.md](../../docs/architecture/coordinator.md).

## Goal

The tool lists agents receive stop carrying `$schema` and length and count bounds, as the voice list already does. The backend still validates every argument.

## Finding covered

| ID | What | Where | Size | Evidence |
| --- | --- | --- | --- | --- |
| M-2 | The worker list is 48,093 B and the coordinator list 131,898 B, sent on every request by a provider that loads tools up front. `lean-schema.ts` already strips `$schema`, `minLength`, `maxLength`, `minItems` and `maxItems` for voice. | `apps/backend/src/core/agent-tools.ts:1028-1130`; `apps/backend/src/core/control-mcp/tools.ts:280-503`; `apps/backend/src/core/control-mcp/coordinator-schema-size.test.ts:29-33` | 18,983 B off the coordinator list and 7,034 B off the worker list (measured) | reported; coordinator size checked against the test pin |

Evidence labels are the report's: *checked* means the code path was re-read for the report, *reported* means it rests on one sub-review. Sizes are *measured*, *computed* or *estimate* as stated.

## Work

- [ ] Re-open each cited site on the current tree and record drift in Notes.
- [ ] Publish worker and coordinator tool schemas through the lean form.
- [ ] Keep full schemas for validation on the backend.
- [ ] Lower the pinned size in `coordinator-schema-size.test.ts` and add the same pin for the worker list.

## Tests

- [ ] An out-of-bounds argument is still refused by the backend with the same error.
- [ ] The published lists carry none of the stripped keywords, and the size pins hold.

## Invariants to keep

- The backend, not the published schema, is the authority on arguments.
- Coordinator tool filtering by capability is unchanged.

## Decisions

1. **Which keywords go.**
   - **`$schema` and the four bounds, as voice does (recommended)**. Pros: the measured saving, one shared helper. Cons: a model no longer sees a length limit and may be refused more often.
   - `$schema` only. Pros: no change to what a model can infer. Cons: most of the saving is lost.

## Done when

- [ ] Both lists are smaller by about the measured amounts, pinned by tests.

## Validation

`mise run format:check`, `mise run lint`, `mise run typecheck`, and the owning tests through `mise run test:files`. No scenario suite applies. Review preparation runs `mise run test` once against the committed branch. Follow `AGENTS.md`, "Choosing validation for a change".

## Needs live evidence or user approval

- Whether real models make more refused calls without the bounds needs paid model turns: ask the user before running any.

## Notes

None yet.
