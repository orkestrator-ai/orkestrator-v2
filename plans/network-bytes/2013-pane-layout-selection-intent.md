---
id: 2013
title: "Pane layout: a tab click sends a selection, not four layouts"
phase: 2
plan: "P-6"
status: not-started
depends_on: []
blocked_by: ""
owner: ""
branch: ""
pr: ""
updated: 2026-12-11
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

- [ ] Re-open each cited site on the current tree and record drift in Notes.
- [ ] Add a selection-only intent against a base revision.
- [ ] Answer with the revision alone when the merge equals what the client asked for.
- [ ] Skip the echo read when the echoed revision is the one just saved.

## Tests

- [ ] A tab click issues one request and no `get_pane_layout`.
- [ ] A concurrent change from another window still merges and is read.
- [ ] A conflicting base still takes the three-way merge path.

## Invariants to keep

- Live events stay incremental hints over authoritative snapshots. A missed event stays detectable (a revision gap, a token mismatch or a reconcile frame) and falls back to a full read.
- The three-way merge and its conflict path are unchanged.
- A final layout write still completes while the page goes away.

## Decisions

No material decisions: the change has one sensible form.

## Done when

- [ ] A tab click transfers under 1 KB in total.

## Validation

`mise run format:check`, `mise run lint`, `mise run typecheck`, and the owning tests through `mise run test:files`. Scenario suites this area adds: `mise run test:browser` (browser-visible renderer flow). Review preparation runs `mise run test` once against the committed branch. Follow `AGENTS.md`, "Choosing validation for a change".

## Needs live evidence or user approval

- Nothing beyond the tests above.

## Notes

None yet.
