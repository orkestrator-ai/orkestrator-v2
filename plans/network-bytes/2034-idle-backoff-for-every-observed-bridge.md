---
id: 2034
title: "Bridges: Cursor, Pi, Grok and Antigravity back off when idle"
phase: 2
plan: "B-2"
status: not-started
depends_on: []
blocked_by: ""
owner: ""
branch: ""
pr: ""
updated: 2026-12-11
---

# 2034 · Bridges: Cursor, Pi, Grok and Antigravity back off when idle

- **Report:** [B. Backend to bridge](../../docs/reports/2026-12-11-network-bytes-review.md#b-backend-to-bridge) (B-2)
- **Depends on:** none
- **Batch:** backend polls and caches, with [2029](2029-terminal-pr-discovery-batched.md), [2033](2033-change-evidence-pulled-when-it-moves.md), [2035](2035-discovery-reads-follow-command-revision.md), [2036](2036-tools-list-cached-per-scope.md). See the [index](0000-index.md#batches).
- **Size:** S
- **Area:** `apps/backend/src/core/native-agent/observation.ts`. Read first: [bridges/AGENTS.md](../../bridges/AGENTS.md), [recurring-work.md](../../docs/architecture/recurring-work.md).

## Goal

An idle session on any bridge that serves the observe stream is polled at the slow rate.

## Finding covered

| ID | What | Where | Size | Evidence |
| --- | --- | --- | --- | --- |
| B-2 | Cursor, Pi, Grok and Antigravity never back off when idle although they serve the observe stream. | `apps/backend/src/core/native-agent/observation.ts:186-234` | Loopback only: a request count | reported |

Evidence labels are the report's: *checked* means the code path was re-read for the report, *reported* means it rests on one sub-review. Sizes are *measured*, *computed* or *estimate* as stated.

## Work

- [ ] Re-open each cited site on the current tree and record drift in Notes.
- [ ] Confirm for each of the four that the observe stream reports every change the backoff relies on.
- [ ] Qualify each one while its stream is live, and return to the fast rate when the stream drops.
- [ ] Update the cadence table in `recurring-work.md`.

## Tests

- [ ] An idle session on each platform is polled at the backed-off rate with a live stream.
- [ ] A dropped stream restores the fast rate at once.
- [ ] A change with no wakeup is still found within the slow interval.

## Invariants to keep

- Live events stay incremental hints over authoritative snapshots. A missed event stays detectable (a revision gap, a token mismatch or a reconcile frame) and falls back to a full read.
- The observe stream stays a content-free wakeup, never the source of state.

## Decisions

No material decisions: the change has one sensible form.

## Done when

- [ ] Each of the four platforms has a test showing the backed-off rate.

## Validation

`mise run format:check`, `mise run lint`, `mise run typecheck`, and the owning tests through `mise run test:files`. No scenario suite applies. Review preparation runs `mise run test` once against the committed branch. Follow `AGENTS.md`, "Choosing validation for a change".

## Needs live evidence or user approval

- Nothing beyond the tests above.

## Notes

None yet.
