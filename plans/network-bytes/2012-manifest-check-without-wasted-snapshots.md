---
id: 2012
title: "Resource sync: the five-minute check stops replaying applied changes"
phase: 2
plan: "P-5"
status: not-started
depends_on: []
blocked_by: ""
owner: ""
branch: ""
pr: ""
updated: 2026-12-11
---

# 2012 · Resource sync: the five-minute check stops replaying applied changes

- **Report:** [P. Recurring reads and records](../../docs/reports/2026-12-11-network-bytes-review.md#p-recurring-reads-and-records) (P-5)
- **Depends on:** none
- **Batch:** renderer recurring reads, with [2001](2001-workflow-record-reads-follow-what-changed.md), [2002](2002-kanban-board-conditional-and-lighter.md), [2013](2013-pane-layout-selection-intent.md), [2014](2014-files-panel-one-request-per-tick.md). See the [index](0000-index.md#batches).
- **Size:** M
- **Area:** `apps/web/src/lib/resource-sync.ts`, `apps/backend/src/core/storage/changes.ts`. Read first: [event-snapshot-recovery.md](../../docs/architecture/event-snapshot-recovery.md).

## Goal

A client that received every live change gets an empty manifest answer, and a snapshot it does load is one its handler will use.

## Finding covered

| ID | What | Where | Size | Evidence |
| --- | --- | --- | --- | --- |
| P-5 | The cursor advances only from manifest answers and only Kanban tickets are acknowledged. The manifest returns every journal entry since the cursor, and the client loads whole snapshots that handlers ignore because they ask again with a known revision (the prefetch cache key includes the arguments). | `apps/web/src/lib/resource-sync.ts:377`, `:406-476`, `:536-561`; `apps/backend/src/core/storage/changes.ts:285-389`; `apps/web/src/lib/node-scope/prefetched-command-cache.ts:33-35` | One discarded 122 to 212 KB record per active pipeline per client every 5 min (computed) | reported |

Evidence labels are the report's: *checked* means the code path was re-read for the report, *reported* means it rests on one sub-review. Sizes are *measured*, *computed* or *estimate* as stated.

## Work

- [ ] Re-open each cited site on the current tree and record drift in Notes.
- [ ] Confirm whether the client de-duplicates manifest entries by key before loading snapshots.
- [ ] Extend the Kanban acknowledgement to every kind delivered live, so a caught-up client's manifest answer is empty.
- [ ] Make batch snapshots conditional on the held revision, or skip kinds whose handlers read conditionally.

## Tests

- [ ] A client that applied every live event gets no snapshot from the next manifest check.
- [ ] A client that missed one event gets that resource and nothing else.
- [ ] A reconnect after a long gap still reconciles everything.

## Invariants to keep

- Live events stay incremental hints over authoritative snapshots. A missed event stays detectable (a revision gap, a token mismatch or a reconcile frame) and falls back to a full read.
- The manifest still lists everything, so no change becomes undetectable.
- Unmount is not cancel: a hidden or inactive view still recovers from an authoritative snapshot when it returns.

## Decisions

1. **How wasted snapshots are avoided.**
   - **Acknowledge live-delivered revisions (recommended)**. Pros: the manifest shrinks for a healthy client. Cons: acknowledgement state per kind in the client.
   - Conditional batch snapshots only. Pros: no acknowledgement. Cons: the manifest still replays every entry.

## Done when

- [ ] An idle client with one active pipeline transfers no pipeline record on a manifest check.

## Validation

`mise run format:check`, `mise run lint`, `mise run typecheck`, and the owning tests through `mise run test:files`. Scenario suites this area adds: `mise run test:browser` (browser-visible renderer flow). Review preparation runs `mise run test` once against the committed branch. Follow `AGENTS.md`, "Choosing validation for a change".

## Needs live evidence or user approval

- Nothing beyond the tests above.

## Notes

None yet.
