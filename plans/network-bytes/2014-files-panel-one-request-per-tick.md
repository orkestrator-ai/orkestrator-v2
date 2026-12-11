---
id: 2014
title: "Files panel: one conditional request per poll"
phase: 2
plan: "P-7"
status: not-started
depends_on: []
blocked_by: ""
owner: ""
branch: ""
pr: ""
updated: 2026-12-11
---

# 2014 · Files panel: one conditional request per poll

- **Report:** [P. Recurring reads and records](../../docs/reports/2026-12-11-network-bytes-review.md#p-recurring-reads-and-records) (P-7)
- **Depends on:** none
- **Batch:** renderer recurring reads, with [2001](2001-workflow-record-reads-follow-what-changed.md), [2002](2002-kanban-board-conditional-and-lighter.md), [2012](2012-manifest-check-without-wasted-snapshots.md), [2013](2013-pane-layout-selection-intent.md). See the [index](0000-index.md#batches).
- **Size:** M
- **Area:** `apps/web/src/hooks/useFilesPanel.ts`, `apps/web/src/lib/file-subtrees.ts`, backend files commands. Read first: [recurring-work.md](../../docs/architecture/recurring-work.md) (C02), [change-tracking.md](../../docs/architecture/change-tracking.md).

## Goal

The All files poll is one request whose answer is `unchanged` when nothing moved, whatever number of directories is expanded.

## Finding covered

| ID | What | Where | Size | Evidence |
| --- | --- | --- | --- | --- |
| P-7 | Each 5 s tick sends a tree read, a status read and one subtree request per visible grafted directory, and resends `expandedPaths` (up to 1,000). | `apps/web/src/hooks/useFilesPanel.ts:667-686`; `apps/web/src/lib/file-subtrees.ts:93-108`; `packages/protocol/src/contract/domains/files/commands.ts:170` | 38.8 KiB and 43 invokes per 60 s (measured 2026-11-11) | reported |

Evidence labels are the report's: *checked* means the code path was re-read for the report, *reported* means it rests on one sub-review. Sizes are *measured*, *computed* or *estimate* as stated.

## Work

- [ ] Re-open each cited site on the current tree and record drift in Notes.
- [ ] Add a combined read (tree, status and the expanded subtrees) with one digest.
- [ ] Send a digest of the expanded set, with the list only when it changed.
- [ ] Keep the existing commands for older clients.

## Tests

- [ ] A quiet tick is one request with an `unchanged` answer.
- [ ] Expanding a directory sends the new set once.
- [ ] A change in one subtree returns that subtree.

## Invariants to keep

- Live events stay incremental hints over authoritative snapshots. A missed event stays detectable (a revision gap, a token mismatch or a reconcile frame) and falls back to a full read.
- Older clients, older backends and older nodes keep working: a new field or answer form is negotiated or ignored when unknown. Follow [version-compatibility.md](../../docs/architecture/version-compatibility.md#domain-contracts) for any command or contract change.
- Every new cache, buffer, list and queue has a byte bound and a count bound.
- The poll stays paused while the panel is hidden, and explicit refreshes are never slowed.

## Decisions

1. **Scope.**
   - **One combined conditional command (recommended)**. Pros: request count independent of the tree. Cons: a new command and its contract.
   - Only replace the expanded list with a digest. Pros: small change. Cons: still N+2 requests a tick.

## Done when

- [ ] The Files panel cell of the bandwidth matrix shows at most 13 invokes per 60 s.

## Validation

`mise run format:check`, `mise run lint`, `mise run typecheck`, and the owning tests through `mise run test:files`. Scenario suites this area adds: `mise run test:browser` (browser-visible renderer flow). Review preparation runs `mise run test` once against the committed branch. Follow `AGENTS.md`, "Choosing validation for a change".

## Needs live evidence or user approval

- Nothing beyond the tests above.

## Notes

None yet.
