---
id: 1012
title: "Renderer: three reads ask for less"
phase: 1
plan: "P-8"
status: not-started
depends_on: []
blocked_by: ""
owner: ""
branch: ""
pr: ""
updated: 2026-12-11
---

# 1012 · Renderer: three reads ask for less

- **Report:** [P. Recurring reads and records](../../docs/reports/2026-12-11-network-bytes-review.md#p-recurring-reads-and-records) (P-8)
- **Depends on:** none
- **Batch:** small client and package fixes, with [1001](1001-draft-saves-without-image-previews.md), [1003](1003-desktop-package-without-maps-and-declarations.md), [1004](1004-compress-ttf-static-files.md), [1010](1010-seed-annotation-asset-cache.md), [1011](1011-electron-languages.md), [2025](2025-hosted-landing-page-assets.md). See the [index](0000-index.md#batches).
- **Size:** S
- **Area:** `apps/web/src/components/layout/AgentInfoPopover.tsx`, `apps/web/src/lib/store-resource-sync.ts`. Read first: [recurring-work.md](../../docs/architecture/recurring-work.md).

## Goal

Three low-frequency reads stop fetching more than they show.

## Finding covered

| ID | What | Where | Size | Evidence |
| --- | --- | --- | --- | --- |
| P-8 | The agent info popover reads the full projection with messages on each open; a config change triggers several unconditional `get_config` reads; a prompt queue change refetches every queue of the environment. | `apps/web/src/components/layout/AgentInfoPopover.tsx:596-625`; `apps/web/src/lib/store-resource-sync.ts:229-248`, `:305-344` | Not measured | reported |

Evidence labels are the report's: *checked* means the code path was re-read for the report, *reported* means it rests on one sub-review. Sizes are *measured*, *computed* or *estimate* as stated.

## Work

- [ ] Re-open each cited site on the current tree and record drift in Notes.
- [ ] Give the popover a read without messages, or let it use the state the mounted session already holds.
- [ ] Coalesce the `get_config` reads that follow one change into one.
- [ ] On a prompt queue change, read the queue the event names.

## Tests

- [ ] Opening the popover issues no read that carries transcript messages.
- [ ] One config change issues one `get_config`.
- [ ] A change to one queue issues one queue read.

## Invariants to keep

- Live events stay incremental hints over authoritative snapshots. A missed event stays detectable (a revision gap, a token mismatch or a reconcile frame) and falls back to a full read.
- Unmount is not cancel: a hidden or inactive view still recovers from an authoritative snapshot when it returns.

## Decisions

No material decisions: the change has one sensible form.

## Done when

- [ ] Each of the three surfaces issues the narrower read, shown by request-count tests.

## Validation

`mise run format:check`, `mise run lint`, `mise run typecheck`, and the owning tests through `mise run test:files`. Scenario suites this area adds: `mise run test:browser` (browser-visible renderer flow). Review preparation runs `mise run test` once against the committed branch. Follow `AGENTS.md`, "Choosing validation for a change".

## Needs live evidence or user approval

- Nothing beyond the tests above.

## Notes

None yet.
