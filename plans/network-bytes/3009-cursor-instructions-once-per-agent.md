---
id: 3009
title: "Cursor: general instructions once per agent, not on every prompt"
phase: 3
plan: "M-3"
status: not-started
depends_on: []
blocked_by: ""
owner: ""
branch: ""
pr: ""
updated: 2026-12-11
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

- [ ] Re-open each cited site on the current tree and record drift in Notes.
- [ ] Find every path on which the SDK agent behind a session changes: create, resume, a failed resume that makes a new agent, a detach and re-attach, a token rotation.
- [ ] Record, with the persisted session, the agent id that last received the instructions.
- [ ] Send them when the id differs or is unknown, and after anything the bridge can observe that drops context.
- [ ] Keep today's behaviour if a new agent cannot be told from a resumed one.

## Tests

- [ ] A second prompt to the same agent carries no instructions.
- [ ] A failed resume that yields a new agent id carries them.
- [ ] A restart with a persisted session and an unchanged agent id does not resend.

## Invariants to keep

- An agent never runs a turn without having received the instructions.
- `persistBarrier()` covers the new field before a prompt is dispatched.
- The engine boundary stays in `translate.ts` and `tool-rendering.ts`.

## Decisions

1. **What proves an agent has the instructions.**
   - **The agent id the bridge last sent them to, persisted (recommended)**. Pros: exact for every path that changes the agent. Cons: relies on the SDK reporting the id of a silently created agent.
   - Every N prompts. Pros: no id needed. Cons: still repeats, and can miss a new agent for N prompts.
   - Leave it. Pros: safe by construction. Cons: about 1,540 tokens a prompt, repeated in history.

## Done when

- [ ] A recorded-request test shows the frame without the instructions on a second prompt, and with them after each agent-changing path.

## Validation

`mise run format:check`, `mise run lint`, `mise run typecheck`, and the owning tests through `mise run test:files`. No scenario suite applies. Review preparation runs `mise run test` once against the committed branch. Follow `AGENTS.md`, "Choosing validation for a change".

## Needs live evidence or user approval

- Whether Cursor's own compaction drops the instructions is not observable from the bridge; a paid session would show it. Ask the user first.

## Notes

None yet.
