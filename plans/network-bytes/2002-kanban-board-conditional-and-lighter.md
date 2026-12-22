---
id: 2002
title: "Kanban: a conditional board read with body-free rows"
phase: 2
plan: "P-2"
status: done
depends_on: []
blocked_by: ""
owner: "build pipeline"
branch: "network-bytes-fixes-0ab6bb9ae73e-r1"
pr: "pending: the pull request this branch opens"
updated: 2026-12-12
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

- [x] Re-open each cited site on the current tree and record drift in Notes.
- [x] Run `apps/backend/scripts/lighter-lists-bytes.ts` for the board read as a baseline, with encoded sizes.
- [x] Add a `knownRevision` answer to the board read, as the project and environment lists have.
- [x] List which views read a ticket body from the list (search, card previews) and apply the body decision below.

## Tests

- [x] A board read with the current revision answers `unchanged`.
- [x] A resync after a missed event returns the changed board.
- [x] Whatever needs a body still gets one (card open, search) under the chosen form.

## Invariants to keep

- Live events stay incremental hints over authoritative snapshots. A missed event stays detectable (a revision gap, a token mismatch or a reconcile frame) and falls back to a full read.
- Older clients, older backends and older nodes keep working: a new field or answer form is negotiated or ignored when unknown. Follow [version-compatibility.md](../../docs/architecture/version-compatibility.md#domain-contracts) for any command or contract change.
- The board keeps its last known cards while a read is in flight (loading-state rule in `apps/web/AGENTS.md`).

## Decisions

1. **Ticket bodies in the list.**
   - **Rows carry a bounded excerpt; the body is read per ticket on open (recommended)**. Pros: the load shrinks by most of its size. Cons: search over bodies must run on the backend or over excerpts.
   - Keep bodies, add only the conditional read. Pros: no view changes. Cons: a first load and every real change still carry everything.

## Done when

- [x] An unchanged board read is under 1 KB and a first load of the synthetic board is at least five times smaller, with figures in Notes.

## Validation

`mise run format:check`, `mise run lint`, `mise run typecheck`, and the owning tests through `mise run test:files`. Scenario suites this area adds: `mise run test:browser` (browser-visible renderer flow). Review preparation runs `mise run test` once against the committed branch. Follow [Choosing validation for a change](../../docs/development/testing-guide.md#choosing-validation-for-a-change).

## Needs live evidence or user approval

- Real board sizes are unknown; the gateway's per-command byte metrics on a working profile would show them.

## Notes

**2026-12-12, drift.** The client read is now at
`apps/web/src/stores/kanbanStore.ts:384-440` and `apps/web/src/lib/backend/kanban.ts:234-236`.
The finding said the read "has no known-revision form": on the backend it
already had one (`get_kanban_tasks` takes `knownManifestGeneration` and
`knownResourceRevision` through `conditionalManifestSnapshot`), but the
renderer never sent it. The revision is the whole Kanban store's, so a change
on another project's board also answers `changed`.

**2026-12-12, baseline and result.** `lighter-lists-bytes.ts` only computes
the board as a sum of filler rows, so `apps/backend/scripts/kanban-board-bytes.ts`
writes its board (761 tickets of about 7.3 KB, two comments each) through the
real store, which stores each body twice (sections and the text mirror), and
reads it through the real handler:

| Read | Raw | gzip | brotli |
| --- | --- | --- | --- |
| Before (no arguments) | 11,653,781 B | 136,743 B | 60,073 B |
| First load (`omitBodies`) | 1,028,825 B (11.3x smaller) | 48,674 B | 25,699 B |
| Unchanged (known revision) | 116 B | 115 B | 90 B |

The filler is one repeated character, which compresses far better than
ticket prose, so the compressed ratios (2.8x gzip, 2.3x brotli) understate
what real text saves; the raw ratio is the comparable figure.

**Views that read a body from the board.** The card (`KanbanCard`): its blurb
(the first of summary, problem, context), its criteria tally and its comment
count. The ticket view (`KanbanTaskDialog`, `TicketSectionsGrid`,
`useCriteriaEnvironmentHead`): everything. The ticket actions bar: the
delivery policy. A pipeline's ticket view (`PipelineTicketView`): compares the
live ticket with the pipeline's snapshot. There is no board search. Nothing
else reads ticket content from the store; agent tools and the build pipeline
read `get_kanban_tasks` on the backend without the new arguments.

**Decision 1: rows carry a bounded excerpt (as recommended).** A row keeps the
card's blurb (280 characters), the criteria (text and evidence cut to 120
characters, status kept for the tally), `checks`, `delivery` and a
`commentCount`, and is marked `bodyOmitted`. The ticket view reads the ticket
whole when it opens such a row, shows a skeleton and offers no Edit until
it has it, and a board read keeps the whole ticket while the row reports the
same version. The pipeline view does not compare a body-free row. Keeping
bodies and adding only the conditional read (option 2) would leave a first
load and every real change at 11.7 MB raw.

**Compatibility.** Both arguments are optional; an older backend answers the
whole list (handled as `changed` without knowledge), and other callers pass
neither. No domain bump.

**Tests.** `apps/backend/src/core/commands/registry-kanban-board.test.ts`
(rows leave the body out and are at least five times smaller; the ticket read
keeps it; the current revision answers `unchanged` under 1 KB; a missed write
answers the changed board; callers without arguments get whole rows).
`apps/web/src/stores/kanbanStore.test.ts` (the first read names no revision
and the next names the learned one; `unchanged` keeps the rows; a resync after
a missed event installs the changed board; a local write forgets the
revision; an opened ticket's whole record survives a board read until it
changes; the card's comment count). `tests/unit/components/KanbanTaskDialog.tabs.test.tsx`
(a body-free row reads the ticket on open, once per version, with Edit
disabled until it arrives). `packages/protocol/src/kanban-list-row.test.ts`.

**Not measured live.** Real board sizes on a working profile, as the ticket
says.
