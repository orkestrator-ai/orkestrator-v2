---
id: 2013
title: "Pane layout: a tab click sends a selection, not four layouts"
phase: 2
plan: "P-6"
status: done
depends_on: []
blocked_by: ""
owner: "build pipeline"
branch: "network-bytes-fixes-0ab6bb9ae73e-r1"
pr: "pending: the pull request this branch opens"
updated: 2026-12-12
---

# 2013 · Pane layout: a tab click sends a selection, not four layouts

- **Report:** [P. Recurring reads and records](../../docs/reports/2026-12-11-network-bytes-review.md#p-recurring-reads-and-records) (P-6)
- **Depends on:** none
- **Batch:** renderer recurring reads, with [2001](2001-workflow-record-reads-follow-what-changed.md), [2002](2002-kanban-board-conditional-and-lighter.md), [2012](2012-manifest-check-without-wasted-snapshots.md), [2014](2014-files-panel-one-request-per-tick.md). See the [index](0000-index.md#batches).
- **Size:** S
- **Area:** `apps/web/src/lib/pane-layout-persistence.ts`, backend `storage/sessions.ts`. Read first: [storage.md](../../docs/architecture/storage.md).

## Goal

Selecting a tab costs one small request and no follow-up read.

## Finding covered

| ID | What | Where | Size | Evidence |
| --- | --- | --- | --- | --- |
| P-6 | `apply_pane_layout_intent` sends the base and the desired layout even for a selection-only change; the answer is the whole saved layout; the client then re-reads the layout on its own echo. | `apps/web/src/lib/pane-layout-persistence.ts:403-406`, `:536-548`, `:900-927`; `apps/backend/src/core/storage/sessions.ts:537-600`; `apps/web/src/lib/store-resource-sync.ts:378-412`, `:564-573` | Four layout bodies a click, 0.3 to 0.6 KB per tab each (estimate) | reported |

Evidence labels are the report's: *checked* means the code path was re-read for the report, *reported* means it rests on one sub-review. Sizes are *measured*, *computed* or *estimate* as stated.

## Work

- [x] Re-open each cited site on the current tree and record drift in Notes.
- [x] Add a selection-only intent against a base revision.
- [x] Answer with the revision alone when the merge equals what the client asked for.
- [x] Skip the echo read when the echoed revision is the one just saved.

## Tests

- [x] A tab click issues one request and no `get_pane_layout`.
- [x] A concurrent change from another window still merges and is read.
- [x] A conflicting base still takes the three-way merge path.

## Invariants to keep

- Live events stay incremental hints over authoritative snapshots. A missed event stays detectable (a revision gap, a token mismatch or a reconcile frame) and falls back to a full read.
- The three-way merge and its conflict path are unchanged.
- A final layout write still completes while the page goes away.

## Decisions

No material decisions: the change has one sensible form.

## Done when

- [x] A tab click transfers under 1 KB in total.

## Validation

`mise run format:check`, `mise run lint`, `mise run typecheck`, and the owning tests through `mise run test:files`. Scenario suites this area adds: `mise run test:browser` (browser-visible renderer flow). Review preparation runs `mise run test` once against the committed branch. Follow [Choosing validation for a change](../../docs/development/testing-guide.md#choosing-validation-for-a-change).

## Needs live evidence or user approval

- Nothing beyond the tests above.

## Notes

**2026-12-12, drift.** The cited sites hold on `main` at `ba5c2c8e3` with
small line moves: the persistence's intent write is
`pane-layout-persistence.ts:537` (`persistWithRebase`), the selection
coalescing `:697-722`, the subscriber `:841-972`; the backend merge is
`storage/sessions.ts:537-600` as cited; the pane-layout change handler is
`store-resource-sync.ts:364-575`, its change subscription `:564-573`. The
report's "four layout bodies" is right: the base and the desired layout out,
the merged layout back, and the echo's `get_pane_layout` answer. The echo read
was not always taken: when the change arrived while the save was still in
flight, the read was made, its adoption declined, and it was made again once
the write settled.

**What changed.**

- A new command, `apply_pane_layout_selection` (`native-sessions`, a new
  command so no domain bump): `{environmentId, baseRevision, containerId,
  activePaneId?, activeTabIds?}` answered `{applied, revision, updatedAt?}`.
  It sets the named selection on the stored row when the row is still at
  `baseRevision` and of that container generation and holds every named pane
  and tab; otherwise it answers `applied: false` with no write. An unchanged
  selection is answered at the current revision without a write. The
  generation check is the full intent's (`assertPaneLayoutGeneration`).
- The persistence sends it for a write whose desired layout is exactly the
  held layout with the write's selection intent applied (a tab or pane
  click); any structural difference, a refusal or an older node (one
  `unknown-command`, remembered) takes `apply_pane_layout_intent` with both
  layouts as before. The three-way merge and its conflict path are unchanged.
- Every single-row pane-layout save announces the row's revision
  (`recordRevision`, a new optional `ResourceChange` field, validated by
  `isResourceChange` and the `resource-changed` event schema). The handler
  skips a change whose revision the mirror holds while idle and confirms it
  (2012's acknowledgement), and defers an echo that arrives mid-write to the
  write's settlement.

**Answer with the revision alone.** Read in the ticket's context, this is the
selection write's answer: it is the revision alone whenever the result is
what the client asked for (the selection applied to the base it holds), and a
refusal otherwise. A structural change still gets the merged layout back from
`apply_pane_layout_intent`; returning only a revision there would need the
backend to prove the merge equals the client's desired layout after
`preserveBackendTabMetadata` and the setup-tab suppression, which is out of
this ticket's goal (a tab click).

**A deleted row restarts its revisions.** A deletion announces no revision,
and a recreated row starts again at 1, so an equal revision is not proof the
client holds that row. The handler therefore reads every change for an
environment after one without a revision until a read has installed a layout;
client coalescing and the backend's fold both drop the revision of a change
merged with one that named none.

**Measured.** `apps/backend/scripts/pane-selection-bytes.ts` (real handlers,
temporary storage, content-free tabs of the common kinds in two panes), JSON
request arguments plus answer:

| Tabs | One layout | Before (intent, answer, echo read) | After (selection and answer) |
| --- | --- | --- | --- |
| 4 | 900 B | 3,889 B | 222 B |
| 8 | 1,466 B | 6,003 B | 222 B |
| 20 | 3,187 B | 12,433 B | 222 B |

The after cost does not grow with the layout; transport framing (the HTTP
headers or the IPC envelope) is outside these numbers.

**Not changed.** The pane store's `backendRevision` is not advanced by a
selection write (nothing is installed); the persistence mirror holds the new
revision, and a remounted mirror seeded from the older one gets one refusal
and takes the intent.
