---
id: 2007
title: "Transcripts: the automatic opening history page loads once per session"
phase: 2
plan: "T-5"
status: not-started
depends_on: []
blocked_by: ""
owner: ""
branch: ""
pr: ""
updated: 2026-12-11
---

# 2007 · Transcripts: the automatic opening history page loads once per session

- **Report:** [T. Transcripts and the composer](../../docs/reports/2026-12-11-network-bytes-review.md#t-transcripts-and-the-composer) (T-5)
- **Depends on:** none
- **Batch:** transcript and session reads, with [2004](2004-unread-acknowledged-without-forced-snapshot.md), [2005](2005-history-reconciliation-names-rows.md), [2006](2006-lean-live-update-envelope.md), [2008](2008-derive-message-content-from-text-parts.md), [2009](2009-live-message-ids-as-a-splice.md), [2010](2010-session-state-delta.md), [2011](2011-discovery-per-section-tokens.md), [3004](3004-push-read-floor-under-data-saving.md). See the [index](0000-index.md#batches).
- **Size:** S
- **Area:** `apps/web/src/components/native-agent/useAutoLoadEarlier.ts`, the session store's retained history. Read first: [native-transcripts.md](../../docs/architecture/native-transcripts.md), [transcript-scroll.md](../../docs/architecture/transcript-scroll.md).

## Goal

Returning to a tab does not page one step deeper into history each time.

## Finding covered

| ID | What | Where | Size | Evidence |
| --- | --- | --- | --- | --- |
| T-5 | `useAutoLoadEarlier` loads one page on open, and its opened-at marker is a per-mount ref. Retained history survives remounts, so a remount appears to see the retained head as a new opening head and load another page. | `apps/web/src/components/native-agent/useAutoLoadEarlier.ts:82`, `:119-151`; `apps/web/src/hooks/useNativeAgentSession.ts:2791-2807`, `:3619` | Up to 200 rows and 1 MiB per remount, to the 8 MiB budget (estimate) | reported; inferred from code, not run |

Evidence labels are the report's: *checked* means the code path was re-read for the report, *reported* means it rests on one sub-review. Sizes are *measured*, *computed* or *estimate* as stated.

## Work

- [ ] Re-open each cited site on the current tree and record drift in Notes.
- [ ] Write a failing test first: mount, let the opening page load, unmount, remount, and count history reads.
- [ ] If it reproduces, record that the opening page is done beside the retained history and skip it when history is held.
- [ ] If it does not reproduce, strike the finding in Notes with the evidence.

## Tests

- [ ] A remount with retained history issues no automatic history read.
- [ ] Scrolling near the top still pages.
- [ ] A first open still loads its opening page.

## Invariants to keep

- Unmount is not cancel: a hidden or inactive view still recovers from an authoritative snapshot when it returns.
- Every new cache, buffer, list and queue has a byte bound and a count bound.
- Everything that leaves the live tail stays reachable through history paging.

## Decisions

1. **The opening page under data saving.**
   - **Keep it (recommended)**. Pros: no behaviour change for the preference. Cons: one page per first open on a metered link.
   - Skip it when data saving is on. Pros: fewer bytes on first open. Cons: the user sees less history until they scroll; widens a preference that is deliberately narrow.

## Done when

- [ ] The remount test passes, or the finding is struck with evidence.

## Validation

`mise run format:check`, `mise run lint`, `mise run typecheck`, and the owning tests through `mise run test:files`. Scenario suites this area adds: `mise run test:browser` (browser-visible renderer flow). Review preparation runs `mise run test` once against the committed branch. Follow `AGENTS.md`, "Choosing validation for a change".

## Needs live evidence or user approval

- Nothing beyond the tests above.

## Notes

None yet.
