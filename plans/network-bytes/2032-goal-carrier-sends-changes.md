---
id: 2032
title: "Goals: later iterations send what changed"
phase: 2
plan: "M-6"
status: blocked
depends_on: []
blocked_by: "A provider must keep the objective and check available through automatic compaction during the same turn."
owner: ""
branch: "network-bytes-model-1f03d6954ea0-r1"
pr: "pull request from branch network-bytes-model-1f03d6954ea0-r1 (opened by the build pipeline)"
updated: 2026-12-12
---

# 2032 · Goals: later iterations send what changed

- **Report:** [M. Bytes added to model requests](../../docs/reports/2026-12-11-network-bytes-review.md#m-bytes-added-to-model-requests) (M-6)
- **Depends on:** none
- **Batch:** model requests, with [2030](2030-artifact-guidance-in-one-place.md), [2031](2031-shared-sub-schemas-published-once.md), [3007](3007-coordinator-rules-sent-once.md), [3008](3008-deferred-tool-groups-for-up-front-providers.md), [3009](3009-cursor-instructions-once-per-agent.md). See the [index](0000-index.md#batches).
- **Size:** S
- **Area:** `packages/protocol/src/native-agent-goal.ts`, backend `native-agent/goal*`. Read first: [goals.md](../../docs/architecture/goals.md).

## Goal

A goal iteration after the first does not resend the objective and the fixed text.

## Finding covered

| ID | What | Where | Size | Evidence |
| --- | --- | --- | --- | --- |
| M-6 | A goal iteration resends the objective and 947 B of boilerplate, up to 100 times. | `packages/protocol/src/native-agent-goal.ts:736-779` | Small | reported; the carrier is also what survives compaction |

Evidence labels are the report's: *checked* means the code path was re-read for the report, *reported* means it rests on one sub-review. Sizes are *measured*, *computed* or *estimate* as stated.

## Work

- [x] Re-open each cited site on the current tree and record drift in Notes.
- [x] Read `goals.md` for what the carrier must hold after a compaction.
- [ ] Send the goal id and changed fields after the first iteration, and the full carrier again after a compaction or a new provider session.
- [x] Stop if the provider gives no reliable compaction signal: the full carrier is then the only safe form.

## Tests

- [ ] Iteration two can omit the objective once a provider guarantees it remains available through same-turn compaction.
- [x] The iteration after a compaction carries the full carrier.
- [x] `report_goal` handling is unchanged.

## Invariants to keep

- A goal's objective is always recoverable by the agent after compaction.
- Goal stop and budget rules are unchanged.

## Decisions

1. **Whether the saving is worth the risk.**
   - **Build it only for providers with a compaction signal (recommended)**. Pros: no goal ever loses its objective. Cons: two carrier forms.
   - Leave it. Pros: one form. Cons: up to about 95 KB per long goal, repeated in history.

## Done when

- [ ] A goal fixture's per-iteration bytes are in Notes, before and after.

## Validation

`mise run format:check`, `mise run lint`, `mise run typecheck`, and the owning tests through `mise run test:files`. No scenario suite applies. Review preparation runs `mise run test` once against the committed branch. Follow [Choosing validation for a change](../../docs/development/testing-guide.md#choosing-validation-for-a-change).

## Needs live evidence or user approval

- Revisit the paid short-carrier check only after a provider guarantees same-turn retention.

## Notes

- **Review correction, 2026-12-12.** The measurements and implementation notes below describe the brief-carrier prototype. Dispatch now sends the full carrier on every platform, including after a matching generation read would previously have shortened it. A compaction can occur after that read and discard the objective in the current turn. Older queued brief carriers and matching sign-in resends expand at dispatch. Context generation remains available for coordinator rules. Measured with the shipped renderer using a UUID, a 400-character ASCII objective, a `bun test` check and a 20-iteration cap: 1,206 B for iteration 0, 1,257 B for iterations 1–9 and 1,258 B for iterations 10–19 (25,099 B total). Both the baseline and shipped dispatch use the full form.


- **2026-12-12, drift.** The carrier is `renderGoalCarrier` in `packages/protocol/src/native-agent-goal.ts` (now about lines 780-860, moved by later goal work); the fixed text is unchanged. Continuations are queued by `sendContinuation` in `apps/backend/src/core/native-agent/goal-service.ts`, and the first turn is iteration 0. `goals.md` says the carrier is what survives compaction; nothing else re-states the objective.
- **Compaction signal, per provider.** No goal path had one: the backend saw compaction only as a transcript part. Added a content-free *context generation* (`packages/protocol/src/context-generation.ts`): a random nonce per in-memory session object plus a count of rewrites, reported by the no-touch activity read (`/session/:id/activity` and `/sessions/activity`) as `contextGeneration`, and passed through `ProviderActivityObservation`.

  | Platform | Reports one | Moves on | Carrier |
  | --- | --- | --- | --- |
  | Claude | Yes, for a session the bridge holds | every `compact_boundary` frame (manual and automatic) and `conversation_reset`; a new session object (restart, eviction, re-hydration) starts a new nonce | brief after the first full one |
  | Codex | Yes, while the thread is attached | a completed `contextCompaction` item or legacy `thread/compacted`; the bridge's own rewind and `thread/reverted`; a detach, reload or restart makes a new context | brief after the first full one |
  | Pi | Yes | a successful `compaction_end` (not aborted, no error); every rewind and branch switch, moved before the attempt | brief after the first full one |
  | OpenCode | No: backend-native, compaction is seen only as transcript parts | | full every turn (stopped, as the ticket says) |
  | Cursor | No: `@cursor/sdk` reports no compaction | | full every turn |
  | Grok, Antigravity (ACP) | No: compaction updates are not verified | | full every turn |
- **What changed.** `renderGoalCarrier(goal, { brief: true })` writes payload `{ goalId, iteration, maxIterations, brief: true }` plus `lastReport`, `failedCheck` and `failedVerdict` when present (still framed as evidence), and one sentence pointing back at the full goal message; never at iteration 0. `parseGoalCarrier` accepts exactly the two forms. The queue holds the full carrier. Dispatch reads the resolved provider session's generation after attach, and sends a brief carrier only when the session and token match the last acknowledged full carrier. The dispatch journal records the full carrier's context with its acknowledgement. A missing token, a reused reservation or a resumed goal clears that evidence. The renderer's goal tile shows its existing "Orkestrator sent this turn to continue a goal." for a brief turn. First-prompt naming never sees a brief carrier (it runs only before any dispatch). The goal record's bound on the token is a local `MAX_CARRIER_GENERATION_LENGTH` (a test keeps it equal to `MAX_CONTEXT_GENERATION_LENGTH`), so the renderer's startup closure does not load `context-generation.ts` (`startup-closure.test.ts` pins its module count).
- **Residual risk.** A compaction inside the very turn a brief carrier starts leaves the model with its compaction summary for that one turn; the next carrier is full again. Recorded in `goals.md`.
- **Sizes, per iteration (measured 2026-12-12, UUID goal id, 400-character objective, check set).** Before: 1,256 B every iteration. After: 1,256 B for the first and after each compaction, 436 B otherwise (−820 B). With a 4,000-character objective: 4,859 → 439 B. A default 20-iteration goal sends 25,120 → 9,540 B of carriers with no compaction, and every carrier also stays in the history each later request resends. Pinned in `native-agent-goal.test.ts` (brief ≤ 480 B for any objective).
- **Tests.** `native-agent-goal.test.ts`: brief carries no objective, check or rules; changed fields still framed; iteration 0 always full; neither-form payloads refused; size pin; resume clears `carrierContext`; guard and public view. `goal-service.test.ts`: iteration two and three brief with an unchanged token; full after the token moves, including between enqueue and dispatch; full for a new provider session; full when the token is missing or the host has no read, and after a token went missing in between; `report_goal`'s answer unchanged. Bridges: `pi-bridge/session-activity.test.ts` (unknown session reports none, reading does not move it, a finished compaction does and an aborted or failed one does not), `agent-session.test.ts` (rewind moves it), and the exact `/activity` answers in `http.test.ts` and `http-cancel-startup.test.ts`; `codex-bridge/app-server-runtime-compaction.test.ts` and `app-server-runtime-revert.test.ts`; `claude-bridge/routes/session-activity.test.ts` (moves on `compact_boundary` and `conversation_reset`, reading does not touch). Backend `http-bridge/activity-batch.test.ts` and protocol `session-activity-batch.test.ts` (carried, malformed dropped). Web `goal-messages.test.ts` and `GoalTile.test.tsx` (a brief turn is a goal tile).
- **Compatibility.** An older bridge sends no token, so its goals keep the full carrier. A newer bridge talking to an older backend adds one ignored field. No command or contract changed.
- **Docs.** `goals.md` (Brief carriers).
- **Commit** on `network-bytes-model-1f03d6954ea0-r1`: one commit, the one whose subject names `network-bytes 2032` (rework round 2 folded the earlier follow-up and review-fix commits into it, and rework round 3 folded in this ticket's part of the post-validation fix, which made every continuation send the full carrier, so the ticket can be reverted alone).
