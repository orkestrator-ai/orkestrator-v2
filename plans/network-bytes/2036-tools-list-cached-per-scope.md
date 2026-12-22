---
id: 2036
title: "Agent MCP: `tools/list` is built once per scope"
phase: 2
plan: "B-5"
status: done
depends_on: []
blocked_by: ""
owner: ""
branch: "network-bytes-fixes-fef058474588-r1"
pr: "pull request from branch network-bytes-fixes-fef058474588-r1 (opened by the build pipeline)"
updated: 2026-12-12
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

- [x] Re-open each cited site on the current tree and record drift in Notes.
- [x] Read to-do 0741 and do this as part of it if that work is under way; record which in Notes.
- [x] Cache the serialized list by everything that changes it (scope, platform, enabled groups, capability policy).
- [x] Invalidate on a settings or capability change.

## Tests

- [x] Two lists for one scope build the server once.
- [x] A capability change produces a different list at once.
- [x] The cache evicts at its bound.

## Invariants to keep

- Every new cache, buffer, list and queue has a byte bound and a count bound.
- A tool the scope may not call never appears from another scope's cached list.

## Decisions

No material decisions: the change has one sensible form.

## Done when

- [x] A repeated list is served without a rebuild, shown by a test, and to-do 0741 is updated if its task is covered.

## Validation

`mise run format:check`, `mise run lint`, `mise run typecheck`, and the owning tests through `mise run test:files`. No scenario suite applies. Review preparation runs `mise run test` once against the committed branch. Follow [Choosing validation for a change](../../docs/development/testing-guide.md#choosing-validation-for-a-change).

## Needs live evidence or user approval

- Nothing beyond the tests above.

## Notes

- **2026-12-12, drift.** Before this change the `/mcp` handler was still at `apps/backend/src/core/agent-tools.ts:1890-1927`, as the report says: `createMcpHandler(() => createAgentToolServer(...), { legacy: "stateless" })` per request, so every `tools/list` registered every tool with fresh schemas and the SDK converted each to JSON Schema (`convertListedInputSchema`). The finding holds.
- **To-do 0741.** Task 3 had deferred this cache until task 6 (live evidence under load, blocked on the manual checklist), so that work was not under way. Done standalone here; 0741 task 3's text, its decision bullet and a new **Assumptions and decisions** subsection record it. No to-do status changed.
- **What changed.** `apps/backend/src/core/agent-tool-list-cache.ts` (new): a bounded LRU (`AGENT_TOOL_LIST_CACHE_MAX_ENTRIES` 128, `AGENT_TOOL_LIST_CACHE_MAX_BYTES` 8 MiB, an oversize list is not kept) of serialized `tools/list` results, parsed per hit so nothing can alter a kept list. The general server's branch of `createAgentToolServer` takes its decisions first (agent mail and experimental scheduling settings, installed hosts, result-diff advertisement, the auto-pipeline offer) and, for a request that is one `tools/list` (`isLoneToolList`), probes the three decisions registration helpers take themselves (pipeline owns the environment for key information and long checks; Linear files offered). The key is the whole scope plus all of these, so a settings or capability change selects another entry at once. The platform is not in the key because the general server lists the same tools for every platform; the scope's `credentialsDisabled` and `readOnlyTurn` flags are its capability policy. A hit returns a server that registers no tools and answers `tools/list` with the kept result; a miss builds as before and keeps the list only if the helpers registered what the probes predicted. `agentMcpAnnounces` moved into the same module (both decide how much of the server a request needs), which keeps `agent-tools.ts` under 2,000 lines.
- **Decision: scope of the cache.** Options: (a) the general server's lone `tools/list` only (recommended, implemented): it is the list every interactive turn's client requests, its decisions are few and named; (b) also the workflow-result servers: their lists depend on per-attempt bindings and are requested a few times per attempt, so the key would be per attempt for little reuse; (c) cache whole servers per credential or hoist schemas: removes `tools/call` cost too but touches every registration module (0741's reason for deferring).
- **Measured.** In a test process (client and server together, no optional hosts, 13,920 B list), 400 sequential lists each: 2.55 and 2.73 ms of CPU per uncached `tools/list`, 0.91 and 0.92 ms cached; wall 1.4–1.6 ms → 0.65–0.68 ms. Host load average 7 to 26.
- **Not changed.** The response is the same size (B-5's 53,448 B on a production install); only the rebuild is saved. `initialize`, `tools/call` and the workflow-result, linear-files and artifact-only servers still build per request.
- **Tests.** New `agent-tool-list-cache.test.ts` (9 tests): two lists for one scope register tools once and are byte-identical; a modern-era (2026-07-28) client's list is served from the same cache; a read-only credential, a pipeline starting or stopping owning the environment, and agent mail being turned off each change the next list at once; one environment never sees another's list; a probe that flips before registration is served but not kept; the LRU evicts at its count bound and its byte bound and refuses an oversize list; a hit cannot alter the kept list; only a lone `tools/list` body qualifies. Three of them fail with the cache disabled. The agent-tools, graph-agent and other `AgentToolsServer` test files pass.
- **Doc.** `docs/architecture/agent-messaging.md` (Agent Tools MCP), to-do 0741, report B-5.
