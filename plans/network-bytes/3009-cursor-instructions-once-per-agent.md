---
id: 3009
title: "Cursor: general instructions once per agent, not on every prompt"
phase: 3
plan: "M-3"
status: done
depends_on: []
blocked_by: ""
owner: ""
branch: "network-bytes-model-1f03d6954ea0-r1"
pr: "pull request from branch network-bytes-model-1f03d6954ea0-r1 (opened by the build pipeline)"
updated: 2026-12-12
---

# 3009 · Cursor: general instructions once per agent, not on every prompt

- **Report:** [M. Bytes added to model requests](../../docs/reports/2026-12-11-network-bytes-review.md#m-bytes-added-to-model-requests) (M-3)
- **Depends on:** none
- **Batch:** model requests, with [2030](2030-artifact-guidance-in-one-place.md), [2031](2031-shared-sub-schemas-published-once.md), [2032](2032-goal-carrier-sends-changes.md), [3007](3007-coordinator-rules-sent-once.md), [3008](3008-deferred-tool-groups-for-up-front-providers.md). See the [index](0000-index.md#batches).
- **Size:** M
- **Area:** `bridges/cursor-bridge/src/prompt.ts`, `bridges/cursor-bridge/src/agent-session.ts`. Read first: [bridges/cursor-bridge/AGENTS.md](../../bridges/cursor-bridge/AGENTS.md), [agent-engines.md](../../docs/architecture/agent-engines.md).

## Goal

A Cursor prompt carries the instructions when the agent has not seen them, and not otherwise.

## Finding covered

| ID | What | Where | Size | Evidence |
| --- | --- | --- | --- | --- |
| M-3 | Cursor gets the general instructions appended to every prompt. | `bridges/cursor-bridge/src/prompt.ts:117-133` | 6,152 B a prompt, accumulating in history | reported; deliberate today because a failed resume creates a new agent silently |

Evidence labels are the report's: *checked* means the code path was re-read for the report, *reported* means it rests on one sub-review. Sizes are *measured*, *computed* or *estimate* as stated.

## Work

- [x] Re-open each cited site on the current tree and record drift in Notes.
- [x] Find every path on which the SDK agent behind a session changes: create, resume, a failed resume that makes a new agent, a detach and re-attach, a token rotation.
- [x] Record, with the persisted session, the agent id that last received the instructions.
- [x] Send them when the id differs or is unknown, and after anything the bridge can observe that drops context.
- [x] Keep today's behaviour if a new agent cannot be told from a resumed one.

## Tests

- [x] A second prompt to the same agent carries no instructions.
- [x] A failed resume that yields a new agent id carries them.
- [x] A restart after a settled turn with a persisted marker and an unchanged agent id does not resend.

## Invariants to keep

- An agent never runs a turn without having received the instructions.
- The prompt and compact preflight barriers publish the session without the marker before starting the SDK run.
- The engine boundary stays in `translate.ts` and `tool-rendering.ts`.

## Decisions

1. **What proves an agent has the instructions.**
   - **The agent id the bridge last sent them to, persisted (recommended)**. Pros: exact for every path that changes the agent. Cons: relies on the SDK reporting the id of a silently created agent.
   - Every N prompts. Pros: no id needed. Cons: still repeats, and can miss a new agent for N prompts.
   - Leave it. Pros: safe by construction. Cons: about 1,540 tokens a prompt, repeated in history.

## Done when

- [x] A recorded-request test shows the frame without the instructions on a second prompt, and with them after each agent-changing path.

## Validation

`mise run format:check`, `mise run lint`, `mise run typecheck`, and the owning tests through `mise run test:files`. No scenario suite applies. Review preparation runs `mise run test` once against the committed branch. Follow [Choosing validation for a change](../../docs/development/testing-guide.md#choosing-validation-for-a-change).

## Needs live evidence or user approval

- Whether Cursor's own compaction drops the instructions is not observable from the bridge; a paid session would show it. Ask the user first. Not run (no paid calls in this batch): it is an item in the [manual-test checklist](../../docs/todo/manual-test/7568-manual-test-checklist.md) under "Network bytes: model requests", and stays open here.

## Notes

- **Review correction, 2026-12-12.** Rewinding clears the general and repository instruction delivery markers and durably publishes that clear before changing the SDK checkpoint. A regression test rewinds the original run, reloads bridge state, and verifies the next prompt to the same SDK agent carries the instructions.

- **2026-12-12, drift.** `cursorPromptText` is now `bridges/cursor-bridge/src/prompt.ts` (about lines 120-150 before this change); the comment still gave the reason this ticket names (a failed resume quietly creates a new agent). Since [2030](2030-artifact-guidance-in-one-place.md) the general block is 5,163 B, so the frame is 5,234 B a prompt rather than 6,152 B. AGENTS.md already went once per agent (`repositoryInstructionsFor`, `repositoryInstructionsAgentId`, in memory only).
- **Paths that change the agent** (`agent-session.ts` `ensureAgent`): create (new `agentId`); resume of `state.agentId` (same id; a restart, a detach and re-attach, a token rotation or a read-only switch all go through it); a resume that fails falls back to `create` and sets the new `agentId`, so a new agent is always told from a resumed one; a warm-up agent with an unused first run is replaced by `create` (new id). The prompt also compares the live handle's `agentId` with the session's: if they ever differ, it sends the instructions and records nothing.
- **What drops context, observably.** The bridge's own `/compact` (`dispatchCompaction`) and Cursor's automatic compaction, which reaches `onDelta` as top-level `summary-started`, `summary` and `summary-completed` updates. Any top-level start clears delivery immediately, including when completion later fails. A failed completion without a start and a sub-agent summary nested under a `tool-call-delta` leave delivery intact.
- **What changed.** `instructions-delivery.ts` (new) holds the marker `generalInstructions: { agentId, digest }` (digest: 32 hex characters of SHA-256 of the text), persisted with the session and read leniently on load. `generalInstructionsFor` returns the text unless the marker names this agent and this text. `dispatchPrompt` records the marker only after `send` accepted a run that carried the frame, and only if no compaction was reported while that send was in flight (an in-memory `contextDrops` count). `noteAgentContextDropped` clears it (and the AGENTS.md marker) from `dispatchCompaction` and from the translator. A read-only coordinator session neither sends nor records them, as before. Snapshots omit the marker during a prompt or compact dispatch and while its run is active.
- **Sizes.** A second prompt to the same agent drops the 5,234 B frame: in the recorded-request test, 5,240 B for `first`, then 6 B for `second`. About 1,300 tokens a prompt, no longer accumulating in the conversation's history.
- **Residual risk.** The existing preflight barriers publish without the marker before the SDK can compact. The live marker still avoids repeated frames between turns and is saved again after a settled turn if it survived. A restart during a turn can cost one extra frame. Whether Cursor's compaction keeps the instructions at all is the open paid check.
- **Tests.** `system-instructions.test.ts`: a second prompt to the same agent carries none; a new agent id after a failed resume carries them; a handle naming another agent always carries them and records nothing; our compaction and Cursor's own bring them back, a start followed by failure still brings them back, while an isolated failed completion and a sub-agent summary do not; a compaction during the send is not recorded as delivery; changed text is resent; a read-only session neither sends nor records; byte pin. `persistence.test.ts`: the marker survives a restart, so the same agent is not sent them again and another agent is; a malformed marker is dropped on load. The whole Cursor bridge suite (68 files) passes.
- **Compatibility.** An older bridge ignores the persisted field and rewrites records without it, which only makes the next prompt send them. No route or contract changed.
- **Docs.** `agent-engines.md` (system instructions table).
- **Commit** on `network-bytes-model-1f03d6954ea0-r1`: one commit, the one whose subject names `network-bytes 3009` (rework round 2 folded the earlier follow-up and review-fix commits into it, and rework round 3 folded in this ticket's part of the post-validation fix, so the ticket can be reverted alone).
