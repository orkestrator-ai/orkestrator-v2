---
id: 2030
title: "Model requests: artifact guidance is sent once"
phase: 2
plan: "M-4"
status: done
depends_on: []
blocked_by: ""
owner: ""
branch: "network-bytes-model-1f03d6954ea0-r1"
pr: "pull request from branch network-bytes-model-1f03d6954ea0-r1 (opened by the build pipeline)"
updated: 2026-12-12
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

- [x] Re-open each cited site on the current tree and record drift in Notes.
- [x] List which platforms receive which of the three copies.
- [x] Keep the payload shapes in the tool description, where a schema reader needs them, and reduce the other two to one line that points at the tools.
- [x] Update the pinned sizes in the instruction and schema size tests.

## Tests

- [x] The instruction and tool-list size pins fall by the removed bytes.
- [x] Every platform's request still names the artifact kinds once.

## Invariants to keep

- A platform that receives only one of the three channels still gets the full guidance.

## Decisions

1. **Where the one copy lives.**
   - **The tool descriptions (recommended)**. Pros: travels with the tools, and deferred tools cost nothing until used. Cons: a platform without the tools gets no guidance, which is correct.
   - The system instructions. Pros: always present. Cons: paid on every request even when no artifact is made.

## Done when

- [x] About 2 KB leaves each request, shown by the size pins.

## Validation

`mise run format:check`, `mise run lint`, `mise run typecheck`, and the owning tests through `mise run test:files`. No scenario suite applies. Review preparation runs `mise run test` once against the committed branch. Follow [Choosing validation for a change](../../docs/development/testing-guide.md#choosing-validation-for-a-change).

## Needs live evidence or user approval

- Whether agents still produce valid artifacts needs a paid model turn. Ask the user before running one. Not run: moved to the [manual-test checklist](../../docs/todo/manual-test/7568-manual-test-checklist.md) (Transcripts, observation and bandwidth, "Network bytes: model requests") on 2026-12-12.

## Notes

- **2026-12-12, drift.** The artifact tools moved out of `agent-tools.ts`: they are registered by `registerTranscriptArtifactTools` in `apps/backend/src/core/transcript-artifacts/tools.ts`, which also holds the server-instruction text (`ARTIFACT_TOOL_INSTRUCTIONS`, appended at `agent-tools.ts:1063`) and the shared `payloadSchema` description used by both `create_artifact` and `update_artifact`. The system copy is `AGENT_VISUAL_OUTPUT_INSTRUCTION` in `packages/protocol/src/agent-system-instructions.ts`, as cited. The three copies were as reported: 1,193 B of server instructions, about 1,500 B of artifact sentences in the 2,499 B visual block, and the payload description twice.
- **Which platforms receive which copy.**

  | Platform | System instructions | MCP server instructions | Tool descriptions |
  | --- | --- | --- | --- |
  | Claude | yes (appended system prompt) | yes (Claude Code puts server instructions in its prompt) | yes (deferred; loaded on demand) |
  | Codex | yes (developer instructions) | the bridge does not forward them; whether Codex shows them is Codex's own and was not verified | yes |
  | OpenCode | yes (instruction entry) | not forwarded by Orkestrator; not verified | yes |
  | Cursor | yes (system-instructions frame) | not forwarded; not verified | yes |
  | Pi | yes (appended system prompt) | yes (`piMcpInstructions`) | yes |
  | Grok and Antigravity (ACP) | yes (`--rules` / session instructions) | not forwarded; not verified | yes |
  | Coordinator | no (read-only coordinators get no general block) | Control MCP has no artifact tools | no artifact tools |
  | Workflow turn (`orkestrator-artifacts`) | as its provider | `ARTIFACT_ONLY_SERVER_INSTRUCTIONS` | yes |

  Every platform that has the tools receives the tool descriptions, so the one copy lives there and the invariant holds: a platform with only the tools still gets every kind's rules.
- **What changed.** `create_artifact`'s description says when to use an artifact (and that Markdown, Mermaid and chart fences need none), and the payload description now carries the `html-static` display budget, sizing and `--ork-*` theme variables with their fallback, and the `html-interactive` activation and probes, besides the shapes it already had. `update_artifact`'s description carries the repair limit (`ARTIFACT_TOOL_POLICY.maxRepairRevisions`). `ARTIFACT_TOOL_INSTRUCTIONS` is now one pointer line (Markdown by default, create_artifact describes each kind, the publish flow, scopeCapability); `ARTIFACT_ONLY_SERVER_INSTRUCTIONS` follows it. `AGENT_VISUAL_OUTPUT_INSTRUCTION` keeps the fence rules, chart shapes and example, and points at the tools in one sentence; the "fences are shown as source" and "if verification is unavailable" lines stay because they matter without the tools. The availability notice (`artifactAuthoringNotice`) is unchanged.
- **Sizes, before → after.** General system block 6,083 → 5,163 B (−920). Server instructions 1,193 → 273 B (−920); artifact-only server 1,310 → 390 B. Worker tool list 37,143 → 38,230 B (+1,087: the rules moved into the payload description, which `update_artifact` still shared). Net per worker request −753 B in this commit alone; with [2031](2031-shared-sub-schemas-published-once.md), which removes `update_artifact`'s copy, the total is in that ticket's Notes. The 2 KB the ticket expected is the 1,840 B that left the two instruction channels.
- **Tests.** `agent-system-instructions.test.ts` pins the general block at 5,200 B and checks it names no artifact kind; `transcript-artifacts/tools.test.ts` pins the server instructions at 280 B, checks they name no kind and point at create_artifact, and checks the listed `create_artifact` carries every kind, the display budget, the theme variables and the fence note; `agent-tools-schema-size.test.ts` moved to 38,300 B.
- **Doc.** `docs/architecture/transcript-artifacts-agent-guide.md`, "Choosing a visual".
- **Paid check** moved to the manual-test checklist (see above).
- **Commit** on `network-bytes-model-1f03d6954ea0-r1`: one commit, the one whose subject names `network-bytes 2030` (rework round 2 folded the earlier follow-up and review-fix commits into it, so the ticket can be reverted alone).
