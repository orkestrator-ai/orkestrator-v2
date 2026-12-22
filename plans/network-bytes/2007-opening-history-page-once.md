---
id: 2007
title: "Transcripts: the automatic opening history page loads once per session"
phase: 2
plan: "T-5"
status: done
depends_on: []
blocked_by: ""
owner: "build pipeline f1bdd9fd"
branch: "20261212-014008-f16c55af31fc"
pr: "the transcript and session reads batch pull request"
updated: 2026-12-12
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

- [x] Re-open each cited site on the current tree and record drift in Notes.
- [x] Write a failing test first: mount, let the opening page load, unmount, remount, and count history reads.
- [x] If it reproduces, record that the opening page is done beside the retained history and skip it when history is held.
- [x] ~~If it does not reproduce, strike the finding in Notes with the evidence.~~ Not applicable: it reproduced (Notes).

## Tests

- [x] A remount with retained history issues no automatic history read.
- [x] Scrolling near the top still pages.
- [x] A first open still loads its opening page.

## Invariants to keep

- Unmount is not cancel: a hidden or inactive view still recovers from an authoritative snapshot when it returns.
- Every new cache, buffer, list and queue has a byte bound and a count bound.
- Everything that leaves the live tail stays reachable through history paging.

## Decisions

1. **The opening page under data saving.**
   - **Keep it (recommended)**. Pros: no behaviour change for the preference. Cons: one page per first open on a metered link.
   - Skip it when data saving is on. Pros: fewer bytes on first open. Cons: the user sees less history until they scroll; widens a preference that is deliberately narrow.

## Done when

- [x] The remount test passes, or the finding is struck with evidence. (The test passes.)

## Validation

`mise run format:check`, `mise run lint`, `mise run typecheck`, and the owning tests through `mise run test:files`. Scenario suites this area adds: `mise run test:browser` (browser-visible renderer flow). Review preparation runs `mise run test` once against the committed branch. Follow [Choosing validation for a change](../../docs/development/testing-guide.md#choosing-validation-for-a-change).

## Needs live evidence or user approval

- Nothing beyond the tests above.

## Notes

- **2026-12-12, sites re-opened.** Drift from the report's lines: the opened-at marker is now `useAutoLoadEarlier.ts:80` and the effect `:117-151` (same code); the caller is `AgentNativeTab.controller.tsx:1308`. The session hook's cited lines moved with later edits, but `historyMessagesRef` is still seeded from the store's shared sync cache, so retained history survives a remount as the report said.
- **Reproduced.** The new test "a remount over retained history issues no automatic history read" failed on the unmodified hook (the remount loaded one page from the retained head) and passes with the change.
- **Change.** `useAutoLoadEarlier` takes `historyHeld`, sampled once when a session opens; when it is true the opening page is not owed. The session hook exposes `hasRetainedHistory` (rows held before the live tail) and the native tab passes it. Nothing new is stored, so no new bound is needed: the fact lives in the retained history itself, which already has its byte and count bounds. Paging near the top is unchanged.
- **Decision 1:** kept the opening page under data saving (recommended option); no preference change.
- **Doc:** [native-transcripts.md](../../docs/architecture/native-transcripts.md) ("Automatic paging") says the opening page is owed once per session.
