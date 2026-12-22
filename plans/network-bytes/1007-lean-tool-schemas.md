---
id: 1007
title: "Agent tools: publish lean schemas in the tool lists"
phase: 1
plan: "M-2 (schema bounds)"
status: done
depends_on: []
blocked_by: ""
owner: ""
branch: "network-bytes-fixes-fef058474588-r1"
pr: "pull request from branch network-bytes-fixes-fef058474588-r1 (opened by the build pipeline)"
updated: 2026-12-12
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

- [x] Re-open each cited site on the current tree and record drift in Notes.
- [x] Publish worker and coordinator tool schemas through the lean form.
- [x] Keep full schemas for validation on the backend.
- [x] Lower the pinned size in `coordinator-schema-size.test.ts` and add the same pin for the worker list.

## Tests

- [x] An out-of-bounds argument is still refused by the backend with the same error.
- [x] The published lists carry none of the stripped keywords, and the size pins hold.

## Invariants to keep

- The backend, not the published schema, is the authority on arguments.
- Coordinator tool filtering by capability is unchanged.

## Decisions

1. **Which keywords go.**
   - **`$schema` and the four bounds, as voice does (recommended)**. Pros: the measured saving, one shared helper. Cons: a model no longer sees a length limit and may be refused more often.
   - `$schema` only. Pros: no change to what a model can infer. Cons: most of the saving is lost.

## Done when

- [x] Both lists are smaller by about the measured amounts, pinned by tests.

## Validation

`mise run format:check`, `mise run lint`, `mise run typecheck`, and the owning tests through `mise run test:files`. No scenario suite applies. Review preparation runs `mise run test` once against the committed branch. Follow [Choosing validation for a change](../../docs/development/testing-guide.md#choosing-validation-for-a-change).

## Needs live evidence or user approval

- Whether real models make more refused calls without the bounds needs paid model turns: ask the user before running any.

## Notes

- **2026-12-12, drift.** The sites moved: the general server is built at `agent-tools.ts:1028` and the coordinator server at `control-mcp/tools.ts:296`, but neither builds a schema itself. Every worker, coordinator and workflow-result tool registers its input through `toolInput(schema)` (`apps/backend/src/core/tool-schema.ts`), whose `~standard.jsonSchema` is what the SDK publishes in `tools/list` (`toolJsonSchema`, which added `$schema` and kept every Effect bound). So the change is made once there rather than per server. The coordinator pin measured 129,269 B on this tree (the report's 131,898 B is older).
- **What changed.** `toolInput` publishes `leanToolJsonSchema(schema)`: `toolJsonSchema` without `$schema`, `minLength`, `maxLength`, `minItems` and `maxItems` at any depth (`leanJsonSchema`; property names and data keywords such as `enum`, `const`, `default` are left alone). `tools/call` still validates with the whole Effect schema through the unchanged `~standard.validate`, so a refusal reads exactly as before. Numeric bounds, patterns, enums and required sets are still published. Capability filtering (`filteredToolServer`) is untouched: it decides which tools register, not their schemas.
- **Measured** with the size tests: coordinator (main, messaging and scheduling on) 129,269 → 110,286 B (−18,983 B, matching the report); worker general server (messaging, scheduling, goals, artifacts, credentials, interactions, suborks, annotations; 41 tools) 43,569 → 37,143 B (−6,426 B; the report's 48,093/−7,034 B fixture carried more groups).
- **Tests.** `control-mcp/coordinator-schema-size.test.ts` pin lowered to 110,300 B and asserts no stripped keyword is published; new `agent-tools-schema-size.test.ts` pins the worker list at 37,200 B, asserts no stripped keyword, and shows `create_ticket` with a 1,000-character title is refused with "title: Expected a string of at most 500 characters" though `maxLength` is no longer published. `tool-schema.test.ts` covers `leanJsonSchema` (nested bounds, a property named `maxLength`, data keywords) and that validation keeps the bounds. `control-mcp/coordinator-goals.test.ts` now expects `objective` to publish no `maxLength` (its `maximum` check stays).
- **Doc.** `docs/architecture/control-mcp.md` (tool inputs) and the comment in `control-mcp/lean-schema.ts`.
