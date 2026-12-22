---
id: 2034
title: "Bridges: Cursor, Pi, Grok and Antigravity back off when idle"
phase: 2
plan: "B-2"
status: done
depends_on: []
blocked_by: ""
owner: ""
branch: "network-bytes-fixes-fef058474588-r1"
pr: "pull request from branch network-bytes-fixes-fef058474588-r1 (opened by the build pipeline)"
updated: 2026-12-12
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

- [x] Re-open each cited site on the current tree and record drift in Notes.
- [x] Confirm for each of the four that the observe stream reports every change the backoff relies on.
- [x] Qualify each one while its stream is live, and return to the fast rate when the stream drops.
- [x] Update the cadence table in `recurring-work.md`.

## Tests

- [x] An idle session on each platform is polled at the backed-off rate with a live stream.
- [x] A dropped stream restores the fast rate at once.
- [x] A change with no wakeup is still found within the slow interval.

## Invariants to keep

- Live events stay incremental hints over authoritative snapshots. A missed event stays detectable (a revision gap, a token mismatch or a reconcile frame) and falls back to a full read.
- The observe stream stays a content-free wakeup, never the source of state.

## Decisions

No material decisions: the change has one sensible form.

## Done when

- [x] Each of the four platforms has a test showing the backed-off rate.

## Validation

`mise run format:check`, `mise run lint`, `mise run typecheck`, and the owning tests through `mise run test:files`. No scenario suite applies. Review preparation runs `mise run test` once against the committed branch. Follow [Choosing validation for a change](../../docs/development/testing-guide.md#choosing-validation-for-a-change).

## Needs live evidence or user approval

- Nothing beyond the tests above.

## Notes

Re-opened 2026-12-12 against branch `network-bytes-fixes-fef058474588-r1` (after 2033).

**Drift.** The cited table is now `observation.ts:186-262` (the Cursor, Pi, Grok and Antigravity rows of `NATIVE_AGENT_OBSERVATION_CAPABILITIES`), each with `idleBackoffWakeup: null`. Nothing else gated it: `observationWakeupQualified` (`launch-activity-reconciler.ts`) needs that column and `observationStreamLive()`, and the backend already subscribes to all six bridges' observe streams (`BRIDGE_OBSERVATION_STREAM_AGENTS`), turning every frame into `wakeGroup(…, "provider-event")` (`native-agent/service.ts`).

**Stream coverage confirmed.** Each bridge's state-revision suite (`cursor-bridge/src/state-revision.test.ts`, `pi-bridge/src/state-revision.test.ts`, `acp-bridge/src/acp-state-revision.test.ts`) drives every mutation path and fails when the state read changed without the revision moving. Their state read now includes the `/activity` answer (minus the bridge-wide spool position and Grok's transcript-derived content revision); all three suites pass, so every activity change they drive is announced on the stream. Antigravity is the same ACP bridge. A frame is dropped by the backend only when neither revision moved. Losing a live stream (`HttpBridgeObservationStream.lost`) hints every session, which wakes the group at once.

**What changed.** The four rows now name `"provider-event-stream"`, so a stably idle group backs off to the 4 s safety read while its stream is live and is due on every sweep when it is not. The matrix test now requires a backend turn-event path or a bridge observe stream for any qualified provider.

**Tests.** New `native-agent/service-observation-backoff.test.ts`, per platform: idle session read 6 times in ten 2 s sweeps (10 before); a dropped stream reads on every following sweep; work started with its frame lost is found by the next safety read (4 s). All 12 fail with the column reverted to `null`. The old "an unqualified provider's idle group is read on every sweep" test (Cursor) was removed from `service-reconciliation.test.ts`, since no bridge provider is unqualified now.

**Docs.** `recurring-work.md` (observation broker paragraph and the B06 sweep row), `agent-engines.md` provider table (Antigravity row added), report B-2.
