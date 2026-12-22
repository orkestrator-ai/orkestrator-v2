---
id: 3007
title: "Coordinator: fixed rules go out once, not in every turn's message"
phase: 3
plan: "M-1"
status: done
depends_on: []
blocked_by: ""
owner: ""
branch: "network-bytes-model-1f03d6954ea0-r1"
pr: "pull request from branch network-bytes-model-1f03d6954ea0-r1 (opened by the build pipeline)"
updated: 2026-12-12
---

# 3007 · Coordinator: fixed rules go out once, not in every turn's message

- **Report:** [M. Bytes added to model requests](../../docs/reports/2026-12-11-network-bytes-review.md#m-bytes-added-to-model-requests) (M-1)
- **Depends on:** none
- **Batch:** model requests, with [2030](2030-artifact-guidance-in-one-place.md), [2031](2031-shared-sub-schemas-published-once.md), [2032](2032-goal-carrier-sends-changes.md), [3008](3008-deferred-tool-groups-for-up-front-providers.md), [3009](3009-cursor-instructions-once-per-agent.md). See the [index](0000-index.md#batches).
- **Size:** L
- **Area:** `apps/backend/src/core/native-agent/service.ts`, `apps/backend/src/core/coordinator/`, each bridge's system-instruction path. Read first: [coordinator.md](../../docs/architecture/coordinator.md), [coordinator-live-conformance.md](../../docs/development/coordinator-live-conformance.md), [coordinator-read-only-decisions.md](../../docs/architecture/coordinator-read-only-decisions.md).

## Goal

A coordinator turn carries the few hundred bytes that change, and the rules are not repeated through the history.

## Finding covered

| ID | What | Where | Size | Evidence |
| --- | --- | --- | --- | --- |
| M-1 | The coordinator context is built and prefixed to every prompt, mail wakes included. All but 213 of its 8,952 B are fixed rules. Because the block is in the user message it accumulates. | `apps/backend/src/core/native-agent/service.ts:1436-1456` | 8,952 B a turn; about 268 KB of repeated rules in history after 30 turns, resent on every later request until compaction | checked |

Evidence labels are the report's: *checked* means the code path was re-read for the report, *reported* means it rests on one sub-review. Sizes are *measured*, *computed* or *estimate* as stated.

## Work

- [x] Re-open each cited site on the current tree and record drift in Notes.
- [x] List, per qualified coordinator platform, the channel that carries system instructions and whether it survives a compaction and a resume.
- [x] Send the fixed rules through that channel at session start, and keep project, branch, commit and "Waiting on" in the per-turn block.
- [x] Resend the rules after a compaction or when a new provider session or agent is created.
- [x] Keep the present form for a platform with no reliable channel or no compaction signal, and say so in the qualification table.
- [x] Update `coordinator.md`, which accepts the per-turn cost.

## Tests

- [x] Turn two of a coordinator session carries no fixed rules in the user message.
- [x] The first turn after a compaction or a new agent carries them again.
- [x] The "Waiting on" line is present on every turn.
- [x] A platform without the channel keeps the full block.

## Invariants to keep

- The read-only boundary is enforced by policy and the shell allowlist, never by this text alone.
- The "Waiting on" line survives compaction on every platform.
- A coordinator never runs a turn without the rules somewhere in its context.

## Decisions

1. **Where the fixed rules live.**
   - **The provider's system channel, resent after compaction (recommended)**. Pros: paid once per context, and cacheable by the provider. Cons: a per-platform channel and a compaction signal to get right.
   - A shorter per-turn block. Pros: no channel work. Cons: still accumulates, only more slowly.
   - Leave it. Pros: the documented behaviour. Cons: about 2,200 tokens a turn, repeated in history.

## Done when

- [ ] A recorded-request fixture shows the per-turn block under 1 KB, and the live coordinator conformance suite passes on each platform changed.

## Validation

`mise run format:check`, `mise run lint`, `mise run typecheck`, and the owning tests through `mise run test:files`. No scenario suite applies. Review preparation runs `mise run test` once against the committed branch. Follow [Choosing validation for a change](../../docs/development/testing-guide.md#choosing-validation-for-a-change).

## Needs live evidence or user approval

- The live coordinator conformance suite makes paid provider calls: ask the user before running it.
- Whether coordinators still follow the rules across long sessions is a behaviour question that only live sessions answer.

## Notes

- **2026-12-12, drift.** The application site is now `apps/backend/src/core/native-agent/service.ts` about lines 1420-1490 (`trustedSessionInput`, coordinator branch); the block is still prefixed to every coordinator prompt, mail wakes included. A main coordinator's block measured 9,149 B with a typical research line and two open workers, of which 8,735 B are the fixed rules (`buildCoordinatorRules`); the report's 8,952 B predates the parallel-work rule. `prompt-dispatch.ts` still reads `Repository context revision:` out of the prompt, so that line stays in every turn's block.
- **Per-platform channel** (from the bridges' code and `agent-engines.md`; nothing run live):

  | Platform | System channel | Survives compaction and resume? | This change |
  | --- | --- | --- | --- |
  | Claude | `systemPrompt.append` on the `claude_code` preset, fixed per CLI launch; changed text relaunches an idle CLI | By construction: the system prompt goes with every model request and a compaction summarises only the messages. A resume launches with the rules from that turn's prompt. Not verified live (checklist item below) | Rules in the system channel |
  | Codex | `developerInstructions` on `thread/start`, `resume`, `fork`; none on `turn/start`; a loaded thread ignores changed instructions on resume | Not verified | Whole block kept |
  | OpenCode | Durable instruction entry per session; coordinators get none today | Not verified across compaction | Whole block kept |
  | Pi | `appendSystemPromptOverride`, rebuilt on attach or reload | Not verified | Whole block kept |
  | Grok | `_meta.rules` at `session/new` only; changed rules need a new session | Not verified across compaction | Whole block kept |
  | Cursor | None usable (the SDK's `systemPrompt` replaces Cursor's whole prompt) | — | Whole block kept |

  Only Claude has a channel that both carries per-turn-current text and is outside the history by construction, so only Claude changes. The others keep the full block, as the ticket asks for a platform without a reliable channel or compaction evidence; the table is in `coordinator.md`, "The context block", linked from "Provider qualification".
- **What changed.** `buildCoordinatorRules(delegation)` (protocol) is the fixed part; `buildCoordinatorContext(input, { rules: "system" })` is the turn's block without it, plus a one-line pointer. The trust boundary always computes the rules and sends them beside the prompt (`coordinatorInstructions`, dropped from any caller's input); the prompt body carries them to the Claude bridge only. The bridge appends them to a coordinator session's system prompt (its own policy, not the turn's) and answers `coordinatorInstructions: "system"`; the launch profile records their digest, so changed rules relaunch an idle CLI. `HttpBridgeProvider` records the digest per provider session from that answer, in memory (`http-bridge/coordinator-instructions.ts`). To keep `provider.ts` within its 1,500-line bound (`agent-provider-boundaries.test.ts`), the unchanged mapping of a prompt route's error answers moved from `send` to `assertPromptAccepted` in `prompt-body.ts`. The backend shortens a turn only when the cached provider confirms that exact text for that provider session, so the first turn of a session, the first after a backend or bridge restart, the first after the rules change (base branch, scheduling, messaging) and every turn on another platform carry the whole block.
- **Resend.** A new provider session, agent or provider instance starts inline because nothing is confirmed for it. **2026-12-12, compaction (rework round 2):** the first build relied on the system prompt surviving compaction and sent no resend, which the recommended decision and the resend Work item do not allow. Now a confirmation is tied to the context generation that the Claude bridge reports on its no-touch `/activity` read ([2032](2032-goal-carrier-sends-changes.md)), read just before the confirming prompt leaves (`CoordinatorInstructionsRecord.generationBeforeSend`). `holdsCoordinatorInstructions` re-reads the generation and holds only when it is unchanged, so the first turn after a compaction, rewind, conversation reset or re-hydrated session carries the whole block in its message again, and is reconfirmed against the new generation. A compaction during the confirming turn moves the generation past the recorded one, so it is caught too. A bridge that reports no generation never has its rules held: no compaction signal, so the whole block stays. Cost: one no-touch loopback `/activity` read before each Claude coordinator prompt, and one before shortening a turn. `/compact` and internal re-prompts send no rules and join whatever CLI runs; a `/compact` that launches a CLI runs its summary without them, and the next prompt relaunches with them.
- **Sizes.** The turn's block 9,149 → 710 B (typical: research line, two open workers, no node line); the recorded-request test pins it under 1 KB. A federated node's node line (up to about 0.9 KB) stays in the turn's block because it is state. About 268 KB of rules no longer accumulates over 30 turns; the rules are sent once more per turn as the system prompt, which providers cache.
- **Residual risks.** Changed rules while the CLI still owes background work refuse the turn with a retryable 409 ("coordinator instructions"), as changed repository instructions already do. A bridge downgraded in place under the same provider instance would be trusted until the provider is replaced; bridges ship with the backend, and a bridge restart replaces the provider.
- **Tests.** Protocol `coordinator-context.test.ts` (turn block keeps what changes and drops the rules; every inline line is in the rules or the turn block; the inline block is unchanged; under 1 KB). Backend `http-bridge/provider-coordinator-instructions.test.ts` (recorded bodies: field sent; held only after the bridge's answer; an older bridge, a duplicate answer, a prompt without rules and a release all clear it; a compaction since or during the confirming turn clears it until reconfirmed; a bridge without a context generation is never held; a held turn's block under 1 KB) and `native-agent/service-coordinator-rules.test.ts` (turn two without rules, rules beside every turn; changed rules inline again; a provider holding nothing gets them again; the first turn after a compaction gets them again and the turn after is short; a provider without the channel keeps the full block; a caller cannot supply rules). Claude bridge `routes/session.test.ts` (accepted and echoed only for a coordinator session; refused when malformed or oversized), `session-manager-interactions.test.ts` (in the system prompt for a read-only coordinator, never for a writable session), `session-manager-runtime.test.ts` (launch conflict).
- **Wording.** "the branch and commit of this checkout shown below" became "shown each turn", since the rules may now sit in the system prompt.
- **Open, paid.** The Done-when's live coordinator conformance run on Claude, and the behaviour check over a long session, are the manual-test checklist item `[3007]`; not run (they make paid provider calls).
- **Commit** on `network-bytes-model-1f03d6954ea0-r1`: one commit, the one whose subject names `network-bytes 3007` (rework round 2 folded the earlier follow-up and review-fix commits into it, and rework round 3 folded in this ticket's part of the post-validation fix, so the ticket can be reverted alone).
