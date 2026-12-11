---
id: 2030
title: "Model requests: artifact guidance is sent once"
phase: 2
plan: "M-4"
status: not-started
depends_on: []
blocked_by: ""
owner: ""
branch: ""
pr: ""
updated: 2026-12-11
---

# 2030 · Model requests: artifact guidance is sent once

- **Report:** [M. Bytes added to model requests](../../docs/reports/2026-12-11-network-bytes-review.md#m-bytes-added-to-model-requests) (M-4)
- **Depends on:** none
- **Batch:** model requests, with [2031](2031-shared-sub-schemas-published-once.md), [2032](2032-goal-carrier-sends-changes.md), [3007](3007-coordinator-rules-sent-once.md), [3008](3008-deferred-tool-groups-for-up-front-providers.md), [3009](3009-cursor-instructions-once-per-agent.md). See the [index](0000-index.md#batches).
- **Size:** S
- **Area:** `packages/protocol/src/agent-system-instructions.ts`, `apps/backend/src/core/agent-tools.ts`, MCP server instructions. Read first: [transcript-artifacts-agent-guide.md](../../docs/architecture/transcript-artifacts-agent-guide.md), [control-mcp.md](../../docs/architecture/control-mcp.md).

## Goal

A request carries the artifact rules in one place.

## Finding covered

| ID | What | Where | Size | Evidence |
| --- | --- | --- | --- | --- |
| M-4 | Artifact guidance is sent three times: system instructions, MCP instructions, and the `payload` description of two tools. | `packages/protocol/src/agent-system-instructions.ts`; `apps/backend/src/core/agent-tools.ts:1031-1044` | About 3 KB a request | reported; needs a live check |

Evidence labels are the report's: *checked* means the code path was re-read for the report, *reported* means it rests on one sub-review. Sizes are *measured*, *computed* or *estimate* as stated.

## Work

- [ ] Re-open each cited site on the current tree and record drift in Notes.
- [ ] List which platforms receive which of the three copies.
- [ ] Keep the payload shapes in the tool description, where a schema reader needs them, and reduce the other two to one line that points at the tools.
- [ ] Update the pinned sizes in the instruction and schema size tests.

## Tests

- [ ] The instruction and tool-list size pins fall by the removed bytes.
- [ ] Every platform's request still names the artifact kinds once.

## Invariants to keep

- A platform that receives only one of the three channels still gets the full guidance.

## Decisions

1. **Where the one copy lives.**
   - **The tool descriptions (recommended)**. Pros: travels with the tools, and deferred tools cost nothing until used. Cons: a platform without the tools gets no guidance, which is correct.
   - The system instructions. Pros: always present. Cons: paid on every request even when no artifact is made.

## Done when

- [ ] About 2 KB leaves each request, shown by the size pins.

## Validation

`mise run format:check`, `mise run lint`, `mise run typecheck`, and the owning tests through `mise run test:files`. No scenario suite applies. Review preparation runs `mise run test` once against the committed branch. Follow `AGENTS.md`, "Choosing validation for a change".

## Needs live evidence or user approval

- Whether agents still produce valid artifacts needs a paid model turn. Ask the user before running one.

## Notes

None yet.
