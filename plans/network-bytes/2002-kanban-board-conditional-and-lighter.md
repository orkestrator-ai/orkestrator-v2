---
id: 2002
title: "Kanban: a conditional board read with body-free rows"
phase: 2
plan: "P-2"
status: not-started
depends_on: []
blocked_by: ""
owner: ""
branch: ""
pr: ""
updated: 2026-12-11
---

# 2002 · Kanban: a conditional board read with body-free rows

- **Report:** [P. Recurring reads and records](../../docs/reports/2026-12-11-network-bytes-review.md#p-recurring-reads-and-records) (P-2)
- **Depends on:** none
- **Batch:** renderer recurring reads, with [2001](2001-workflow-record-reads-follow-what-changed.md), [2012](2012-manifest-check-without-wasted-snapshots.md), [2013](2013-pane-layout-selection-intent.md), [2014](2014-files-panel-one-request-per-tick.md). See the [index](0000-index.md#batches).
- **Size:** M
- **Area:** `apps/web/src/stores/kanbanStore.ts`, backend Kanban commands and storage. Read first: [tickets.md](../../docs/architecture/tickets.md), [storage.md](../../docs/architecture/storage.md).

## Goal

Opening or resyncing a board the client already holds costs a few hundred bytes, and a first load does not carry every ticket's body.

## Finding covered

| ID | What | Where | Size | Evidence |
| --- | --- | --- | --- | --- |
| P-2 | `get_kanban_tasks` runs on mount, on resync and when several ticket changes coalesce. It has no known-revision form and each row carries its body. | `apps/web/src/stores/kanbanStore.ts:385-442`; `apps/web/src/lib/backend/kanban.ts:234-236`; `apps/backend/scripts/lighter-lists-bytes.ts` | 5.7 MB a load on the repository's synthetic 761-ticket board of about 7.5 KB each (computed) | reported |

Evidence labels are the report's: *checked* means the code path was re-read for the report, *reported* means it rests on one sub-review. Sizes are *measured*, *computed* or *estimate* as stated.

## Work

- [ ] Re-open each cited site on the current tree and record drift in Notes.
- [ ] Run `apps/backend/scripts/lighter-lists-bytes.ts` for the board read as a baseline, with encoded sizes.
- [ ] Add a `knownRevision` answer to the board read, as the project and environment lists have.
- [ ] List which views read a ticket body from the list (search, card previews) and apply the body decision below.

## Tests

- [ ] A board read with the current revision answers `unchanged`.
- [ ] A resync after a missed event returns the changed board.
- [ ] Whatever needs a body still gets one (card open, search) under the chosen form.

## Invariants to keep

- Live events stay incremental hints over authoritative snapshots. A missed event stays detectable (a revision gap, a token mismatch or a reconcile frame) and falls back to a full read.
- Older clients, older backends and older nodes keep working: a new field or answer form is negotiated or ignored when unknown. Follow [version-compatibility.md](../../docs/architecture/version-compatibility.md#domain-contracts) for any command or contract change.
- The board keeps its last known cards while a read is in flight (loading-state rule in `AGENTS.md`).

## Decisions

1. **Ticket bodies in the list.**
   - **Rows carry a bounded excerpt; the body is read per ticket on open (recommended)**. Pros: the load shrinks by most of its size. Cons: search over bodies must run on the backend or over excerpts.
   - Keep bodies, add only the conditional read. Pros: no view changes. Cons: a first load and every real change still carry everything.

## Done when

- [ ] An unchanged board read is under 1 KB and a first load of the synthetic board is at least five times smaller, with figures in Notes.

## Validation

`mise run format:check`, `mise run lint`, `mise run typecheck`, and the owning tests through `mise run test:files`. Scenario suites this area adds: `mise run test:browser` (browser-visible renderer flow). Review preparation runs `mise run test` once against the committed branch. Follow `AGENTS.md`, "Choosing validation for a change".

## Needs live evidence or user approval

- Real board sizes are unknown; the gateway's per-command byte metrics on a working profile would show them.

## Notes

None yet.
