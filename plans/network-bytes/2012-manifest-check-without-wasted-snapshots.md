---
id: 2012
title: "Resource sync: the five-minute check stops replaying applied changes"
phase: 2
plan: "P-5"
status: done
depends_on: []
blocked_by: ""
owner: "build pipeline"
branch: "network-bytes-fixes-0ab6bb9ae73e-r1"
pr: "pending: the pull request this branch opens"
updated: 2026-12-12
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

- [x] Re-open each cited site on the current tree and record drift in Notes.
- [x] Confirm whether the client de-duplicates manifest entries by key before loading snapshots.
- [x] Extend the Kanban acknowledgement to every kind delivered live, so a caught-up client's manifest answer is empty.
- [x] Make batch snapshots conditional on the held revision, or skip kinds whose handlers read conditionally.

## Tests

- [x] A client that applied every live event gets no snapshot from the next manifest check.
- [x] A client that missed one event gets that resource and nothing else.
- [x] A reconnect after a long gap still reconciles everything.

## Invariants to keep

- Live events stay incremental hints over authoritative snapshots. A missed event stays detectable (a revision gap, a token mismatch or a reconcile frame) and falls back to a full read.
- The manifest still lists everything, so no change becomes undetectable.
- Unmount is not cancel: a hidden or inactive view still recovers from an authoritative snapshot when it returns.

## Decisions

1. **How wasted snapshots are avoided.**
   - **Acknowledge live-delivered revisions (recommended)**. Pros: the manifest shrinks for a healthy client. Cons: acknowledgement state per kind in the client.
   - Conditional batch snapshots only. Pros: no acknowledgement. Cons: the manifest still replays every entry.

## Done when

- [x] An idle client with one active pipeline transfers no pipeline record on a manifest check.

## Validation

`mise run format:check`, `mise run lint`, `mise run typecheck`, and the owning tests through `mise run test:files`. Scenario suites this area adds: `mise run test:browser` (browser-visible renderer flow). Review preparation runs `mise run test` once against the committed branch. Follow [Choosing validation for a change](../../docs/development/testing-guide.md#choosing-validation-for-a-change).

## Needs live evidence or user approval

- Nothing beyond the tests above.

## Notes

**2026-12-12, drift.** The cited sites hold on `main` at `ba5c2c8e3`:
`resource-sync.ts:377` (the Kanban acknowledgement map, `appliedTickets`),
`:406-476` (`deliverScopedChanges`, which prefetches snapshots in batches of
32) and `:536-561` (the replay filter); `storage/changes.ts:285-389`
(`getScopedResourceRevisionManifest`); `prefetched-command-cache.ts:33-35`
(the cache key is the command and its arguments). Since the report, 2001 and
2002 (this branch) made the build pipeline's and the Kanban board's handler
reads conditional, so a batch snapshot (`get_build_pipeline {pipelineId}`,
`get_kanban_tasks {projectId}`) can never answer them.

**De-duplication.** The client already folds replayed changes by key before
loading snapshots (`deliverScopedChanges` keeps the newest per coalesce key),
so one pipeline cost one discarded snapshot per check, not one per entry. The
backend did not fold: it returned every journal entry since the cursor, 60 a
check for one pipeline checkpointing every 5 s.

**What a caught-up client costs now.** The manifest page lists the newest
entry per thing (the backend folds repeats, `foldRepeatedChanges`); the
client skips every change a handler confirmed it read live (the Kanban
ticket acknowledgement generalised: any handler that resolves `true`, now the
build pipeline and Multi Review reads too), so it calls no handler and loads
no snapshot. Measured on the 2001 fixture, the snapshot it no longer loads
was the whole record, 145,494 B per running pipeline per check; the page
itself drops from 60 entries to one. The page is not empty: making it so
would need the request to carry the client's acknowledgements, which costs
about what it saves, and the cursor cannot advance past changes the backend
has not accounted for without turning them into resets.

**Decision 1: acknowledge live-delivered reads (as recommended), with
conditional handlers skipped from the prefetch as well.** Acknowledgement
alone would still prefetch, and discard, the whole pipeline record whenever a
change was missed; skipping the prefetch alone would still replay every
change through its handler. A handler confirms only a read it made: a
deferred read (hidden window) or a failed one leaves the change to the
manifest. Multi Review keeps its prefetch, because its handler reads a
workflow it does not hold with the same arguments the batch uses. The
acknowledgement itself is no longer limited to a kind: it applies to any
change whose handler confirms. The handlers that confirm today are the Kanban
ticket read, the build pipeline read and the Multi Review read; the others
(sessions, prompt queues, pane layouts, notes, feature plans, config) still
resolve without confirming, so their replays are read again with a
prefetched snapshot, as before. Making one of them confirm is a one-line
change to its handler once its read is known to install what it read.

**Compatibility.** No contract change. An older client receiving a folded page
re-reads each named thing once, as it already did.

**Tests.** `apps/web/src/lib/resource-sync.test.ts` (a client that read every
live change gets no snapshot and no handler call from the next check; a
missed change is read by its handler and only another kind is prefetched; a
handler that did not read leaves the change to the manifest; a reconnect
after a long gap still reconciles every kind; the Kanban test now expects no
board prefetch). `apps/backend/src/core/storage/resource-events.test.ts`
(repeated entries fold to the newest while the cursor and reset accounting
cover all of them; distinct records and native session changes are kept;
paging over 300 entries).
