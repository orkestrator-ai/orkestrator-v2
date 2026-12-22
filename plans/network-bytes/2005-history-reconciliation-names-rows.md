---
id: 2005
title: "Transcripts: a history reconciliation re-reads the rows that changed"
phase: 2
plan: "T-3"
status: blocked
depends_on: []
blocked_by: "a recorded long sub-agent turn to measure on (none exists; recording one needs billed Claude sub-agent turns with the user's approval, or a purpose-built loopback-model recording)"
owner: "build pipeline f1bdd9fd"
branch: "20261212-014008-f16c55af31fc"
pr: ""
updated: 2026-12-12
---

# 2005 · Transcripts: a history reconciliation re-reads the rows that changed

- **Report:** [T. Transcripts and the composer](../../docs/reports/2026-12-11-network-bytes-review.md#t-transcripts-and-the-composer) (T-3)
- **Depends on:** none
- **Batch:** transcript and session reads, with [2004](2004-unread-acknowledged-without-forced-snapshot.md), [2006](2006-lean-live-update-envelope.md), [2007](2007-opening-history-page-once.md), [2008](2008-derive-message-content-from-text-parts.md), [2009](2009-live-message-ids-as-a-splice.md), [2010](2010-session-state-delta.md), [2011](2011-discovery-per-section-tokens.md), [3004](3004-push-read-floor-under-data-saving.md). See the [index](0000-index.md#batches).
- **Size:** M
- **Area:** Backend transcript summaries, `apps/web/src/hooks/useNativeAgentSession.ts`, bridge transcript summary helper. Read first: [native-transcripts.md](../../docs/architecture/native-transcripts.md), [bridges/AGENTS.md](../../bridges/AGENTS.md) (Transcript rows).

## Goal

When a revised row falls outside the live tail, the client re-reads that row, not every history page it holds.

## Finding covered

| ID | What | Where | Size | Evidence |
| --- | --- | --- | --- | --- |
| T-3 | Revised rows beyond 32 rows or 256 KiB are omitted and move `historyReconciliationToken`; the client then walks every held page at 200 rows a request, at most once per 30 s. A long sub-agent row moves the token on every change. | `apps/web/src/hooks/useNativeAgentSession.ts:3867-3927`; `apps/backend/src/core/http-bridge/transcript-v2.ts:96-113` | 1 to 8 MiB per 30 s per viewer during such a turn (estimate) | reported |

Evidence labels are the report's: *checked* means the code path was re-read for the report, *reported* means it rests on one sub-review. Sizes are *measured*, *computed* or *estimate* as stated.

## Work

- [x] Re-open each cited site on the current tree and record drift in Notes.
- [ ] Measure how often the token moves on a recorded long sub-agent turn (replay fixture), as the baseline.
- [ ] Have the summary name the omitted revised row ids, bounded like `BRIDGE_REVISED_MESSAGES_MAX`.
- [ ] Have the client re-read only those rows by position cursor.
- [ ] Keep today's token-and-walk when the id list overflows its bound.

## Tests

- [ ] One revised row outside the tail causes one bounded read.
- [ ] An overflowing id list falls back to the full walk.
- [ ] A client that missed the summary still detects the moved token and reconciles.

## Invariants to keep

- Live events stay incremental hints over authoritative snapshots. A missed event stays detectable (a revision gap, a token mismatch or a reconcile frame) and falls back to a full read.
- Every new cache, buffer, list and queue has a byte bound and a count bound.
- Older clients, older backends and older nodes keep working: a new field or answer form is negotiated or ignored when unknown. Follow [version-compatibility.md](../../docs/architecture/version-compatibility.md#domain-contracts) for any command or contract change.
- A transcript row is one model response, never a whole turn.

## Decisions

1. **Where the ids come from.**
   - **The bridge summary names them (recommended)**. Pros: exact, no backend guess. Cons: a field on the shared summary for every bridge.
   - The backend diffs page digests. Pros: no bridge change. Cons: the backend must hold digests for pages it does not serve.

## Done when

- [ ] On the replay fixture the reconciliation bytes fall to the size of the changed rows, with figures in Notes.

## Validation

`mise run format:check`, `mise run lint`, `mise run typecheck`, and the owning tests through `mise run test:files`. Scenario suites this area adds: `mise run test:browser` (browser-visible renderer flow). Review preparation runs `mise run test` once against the committed branch. Follow [Choosing validation for a change](../../docs/development/testing-guide.md#choosing-validation-for-a-change).

## Needs live evidence or user approval

- How often real sessions move the token is unmeasured.

## Notes

2026-12-12, build pipeline f1bdd9fd. **Blocked, no code changed.**

**Drift.** The cited sites hold with moved lines. The client's held-history
walk is `reconcileHeldHistory` at `apps/web/src/hooks/useNativeAgentSession.ts:4079`,
still at most once per `HELD_HISTORY_RECONCILE_INTERVAL_MS` (30 s, `:134`).
The bridge summary still drops revised rows past 32 or 256 KiB
(`revisedBeforeWindow`, `packages/protocol/src/node/bridge-transcript-summary.ts:643-675`)
and folds the dropped summaries into `historyReconciliationToken`
(`revisedRowsReconciliationToken`, `:716-721`). `transcript-v2.ts:96-113` is
now `positionedCursorBefore`, the position-to-cursor helper a targeted read
would use.

**Why blocked.** The ticket's baseline ("how often the token moves on a
recorded long sub-agent turn") and its Done-when ("on the replay fixture the
reconciliation bytes fall to the size of the changed rows") both need a
recorded long sub-agent turn. None exists: the Claude bridge's provider
replays (`bridges/claude-bridge/src/testing/provider-replay/`) cover one
late update outside the tail (`outside-tail-update`), not a long sub-agent
row revised many times. Recording one needs a live Claude session that runs
sub-agents, which is billed provider turns and needs the user's approval, or
a loopback-model recording built for the purpose. The change also spans the
shared bridge summary, the backend view and the client walk, so it was not
built unmeasured in this batch.

**Design for the next worker** (decision 1, the bridge summary names the
ids): `revisedBeforeWindow` already has the omitted rows and their positions.
Add `revisedRowPositions: [{ id, position }]` to the summary only when
`revisedRowsOverflowVersion` is 0 and the omitted list fits
`BRIDGE_REVISED_MESSAGES_MAX`; the backend maps each position to a page
cursor (`positionedCursorBefore` with `position + 1`) and carries
`historyReconciliationRows: [{ id, before }]` beside the token in the view and
delta (and the lean form of 2006). `reconcileHeldHistory` then reads
`{ before, limit: 1 }` for each named row it holds and replaces it, and keeps
today's walk when the list is absent (an older bridge or backend, an
overflow) or a targeted read fails. A client that missed the summary still
sees the moved token and walks.
