---
id: 2036
title: "Agent MCP: `tools/list` is built once per scope"
phase: 2
plan: "B-5"
status: not-started
depends_on: []
blocked_by: ""
owner: ""
branch: ""
pr: ""
updated: 2026-12-11
---

# 2036 · Agent MCP: `tools/list` is built once per scope

- **Report:** [B. Backend to bridge](../../docs/reports/2026-12-11-network-bytes-review.md#b-backend-to-bridge) (B-5)
- **Depends on:** none
- **Batch:** backend polls and caches, with [2029](2029-terminal-pr-discovery-batched.md), [2033](2033-change-evidence-pulled-when-it-moves.md), [2034](2034-idle-backoff-for-every-observed-bridge.md), [2035](2035-discovery-reads-follow-command-revision.md). See the [index](0000-index.md#batches).
- **Size:** S
- **Area:** `apps/backend/src/core/agent-tools.ts`. Read first: [control-mcp.md](../../docs/architecture/control-mcp.md), [to-do 0741](../../docs/todo/cross-cutting/0741-backend-responsiveness-under-load.md).

## Goal

A repeated `tools/list` for the same scope is served from a bounded cache.

## Finding covered

| ID | What | Where | Size | Evidence |
| --- | --- | --- | --- | --- |
| B-5 | Each agent MCP `tools/list` rebuilds the server and returns 53,448 B uncompressed. | `apps/backend/src/core/agent-tools.ts:1890-1927` | 53,448 B a call on loopback or the container bridge hop; tracked for CPU in to-do 0741 | reported |

Evidence labels are the report's: *checked* means the code path was re-read for the report, *reported* means it rests on one sub-review. Sizes are *measured*, *computed* or *estimate* as stated.

## Work

- [ ] Re-open each cited site on the current tree and record drift in Notes.
- [ ] Read to-do 0741 and do this as part of it if that work is under way; record which in Notes.
- [ ] Cache the serialized list by everything that changes it (scope, platform, enabled groups, capability policy).
- [ ] Invalidate on a settings or capability change.

## Tests

- [ ] Two lists for one scope build the server once.
- [ ] A capability change produces a different list at once.
- [ ] The cache evicts at its bound.

## Invariants to keep

- Every new cache, buffer, list and queue has a byte bound and a count bound.
- A tool the scope may not call never appears from another scope's cached list.

## Decisions

No material decisions: the change has one sensible form.

## Done when

- [ ] A repeated list is served without a rebuild, shown by a test, and to-do 0741 is updated if its task is covered.

## Validation

`mise run format:check`, `mise run lint`, `mise run typecheck`, and the owning tests through `mise run test:files`. No scenario suite applies. Review preparation runs `mise run test` once against the committed branch. Follow `AGENTS.md`, "Choosing validation for a change".

## Needs live evidence or user approval

- Nothing beyond the tests above.

## Notes

None yet.
