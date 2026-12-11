---
id: 3008
title: "Tool lists: rarely used groups behind find, describe and run"
phase: 3
plan: "M-2 (provider half)"
status: not-started
depends_on: [1007]
blocked_by: ""
owner: ""
branch: ""
pr: ""
updated: 2026-12-11
---

# 3008 · Tool lists: rarely used groups behind find, describe and run

- **Report:** [M. Bytes added to model requests](../../docs/reports/2026-12-11-network-bytes-review.md#m-bytes-added-to-model-requests) (M-2 (provider half))
- **Depends on:** [1007](1007-lean-tool-schemas.md)
- **Batch:** model requests, with [2030](2030-artifact-guidance-in-one-place.md), [2031](2031-shared-sub-schemas-published-once.md), [2032](2032-goal-carrier-sends-changes.md), [3007](3007-coordinator-rules-sent-once.md), [3009](3009-cursor-instructions-once-per-agent.md). See the [index](0000-index.md#batches).
- **Size:** M
- **Area:** `apps/backend/src/core/agent-tools.ts`, `apps/backend/src/core/control-mcp/gateway.ts`, each bridge's MCP client. Read first: [control-mcp.md](../../docs/architecture/control-mcp.md), [agent-engines.md](../../docs/architecture/agent-engines.md), [platform-inconsistencies.md](../../docs/architecture/platform-inconsistencies.md).

## Goal

A provider that loads every tool schema on every request receives the common tools, and reaches the rest through three small ones.

## Finding covered

| ID | What | Where | Size | Evidence |
| --- | --- | --- | --- | --- |
| M-2 | Claude defers the Orkestrator tools and fetches schemas on demand. Whether Codex, OpenCode, Cursor, Pi or Grok defer anything was not verified; where they do not, the whole list goes out on every request. | `apps/backend/src/core/control-mcp/gateway.ts`; `apps/backend/src/core/control-mcp/coordinator-schema-size.test.ts` | Worker list 48,093 B, pipeline tab 58,700 B, coordinator 131,898 B (measured). Rarely used groups: credentials 5,227 B, annotations 3,824 B, schedules 3,794 B | reported; the coordinator size is checked against the test pin |

Evidence labels are the report's: *checked* means the code path was re-read for the report, *reported* means it rests on one sub-review. Sizes are *measured*, *computed* or *estimate* as stated.

## Work

- [ ] Re-open each cited site on the current tree and record drift in Notes.
- [ ] Establish for each platform, from its documentation or a recorded request against a loopback fake model, whether tool schemas are sent on every request. This is the unverified point the ticket rests on.
- [ ] For platforms that send everything, publish the rarely used groups through the existing find, describe and run tools.
- [ ] Leave platforms that defer on their own as they are.
- [ ] Pin the published size per platform in a test.

## Tests

- [ ] A grouped tool is found, described and run through the gateway tools with the same authorization as a direct call.
- [ ] A platform that defers natively still lists every tool.
- [ ] The per-platform size pin.

## Invariants to keep

- Authorization and capability policy apply to a tool run through the gateway exactly as to a direct call.
- A tool the scope may not call is not discoverable through find.
- Older clients, older backends and older nodes keep working: a new field or answer form is negotiated or ignored when unknown. Follow [version-compatibility.md](../../docs/architecture/version-compatibility.md#domain-contracts) for any command or contract change.

## Decisions

1. **Which groups move behind the gateway.**
   - **Credentials, annotations and schedules (recommended)**. Pros: about 12.8 KB a request, and each is used in few sessions. Cons: one extra call the first time one is needed.
   - Everything except mail and tickets. Pros: largest saving. Cons: more indirection for tools agents use often, which costs turns.

## Done when

- [ ] The per-platform table of what is sent on each request is in Notes, and the size pins show the saving where grouping applies.

## Validation

`mise run format:check`, `mise run lint`, `mise run typecheck`, and the owning tests through `mise run test:files`. No scenario suite applies. Review preparation runs `mise run test` once against the committed branch. Follow `AGENTS.md`, "Choosing validation for a change".

## Needs live evidence or user approval

- Whether agents find grouped tools as reliably as listed ones needs paid model turns. Ask the user first.

## Notes

None yet.
