---
id: 3004
title: "Data saving: floor transcript-only reads at one a second"
phase: 3
plan: "P-3"
status: dropped
depends_on: []
blocked_by: ""
owner: "build pipeline f1bdd9fd"
branch: "20261212-014008-f16c55af31fc"
pr: ""
updated: 2026-12-27
---

# 3004 · Data saving: floor transcript-only reads at one a second

- **Report:** [P. Recurring reads and records](../../docs/reports/2026-12-11-network-bytes-review.md#p-recurring-reads-and-records) (P-3)
- **Depends on:** none
- **Batch:** transcript and session reads, with [2004](2004-unread-acknowledged-without-forced-snapshot.md), [2005](2005-history-reconciliation-names-rows.md), [2006](2006-lean-live-update-envelope.md), [2007](2007-opening-history-page-once.md), [2008](2008-derive-message-content-from-text-parts.md), [2009](2009-live-message-ids-as-a-splice.md), [2010](2010-session-state-delta.md), [2011](2011-discovery-per-section-tokens.md). See the [index](0000-index.md#batches).
- **Size:** S
- **Area:** `apps/web/src/hooks/useNativeAgentSession.ts`, `packages/protocol/src/push-events.ts`. Read first: [push-events.md](../../docs/architecture/push-events.md) (D4, D6), [remote-bandwidth.md](../../docs/development/remote-bandwidth.md).

## Goal

With data saving on, a streaming message costs about a third of the reads it does today.

## Finding covered

| ID | What | Where | Size | Evidence |
| --- | --- | --- | --- | --- |
| P-3 | Under push a viewer reads once per frame while a message streams, three times the old polling rate, and data saving does not touch this path. | `apps/web/src/hooks/useNativeAgentSession.ts:2927-2936`; `packages/protocol/src/push-events.ts:131` | 995,651 B a minute against 380,417 B (measured, fixture) | checked for the figures |

Evidence labels are the report's: *checked* means the code path was re-read for the report, *reported* means it rests on one sub-review. Sizes are *measured*, *computed* or *estimate* as stated.

## Work

- [x] Re-open each cited site on the current tree and record drift in Notes.
- [ ] With data saving on, coalesce frames that signal transcript content only into one read per second.
- [ ] Leave frames that signal state, attention, approvals or a turn end reading at once.
- [ ] Update `push-events.md`, which says data saving "is kept as it is".

## Tests

- [ ] With data saving on, a streaming fixture issues at most 61 transcript reads a minute.
- [ ] An approval or a turn end is read at once with data saving on.
- [ ] With data saving off the read rate is unchanged.

## Invariants to keep

- Live events stay incremental hints over authoritative snapshots. A missed event stays detectable (a revision gap, a token mismatch or a reconcile frame) and falls back to a full read.
- Approval timeout, disconnect and malformed answers still deny.
- A pending approval, question or turn end is never delayed by the floor.
- The last frame of a burst always causes a read.

## Decisions

1. **Whether data saving should slow streaming text.**
   - **Yes, to the existing 1 s (recommended)**. Pros: the preference exists for metered links, and text arriving once a second is still live. Cons: widens a preference the push design left alone.
   - No. Pros: one behaviour. Cons: push costs a metered viewer about 2.6 times the old polling bytes.

## Done when

- [ ] The push fixture with data saving on measures at or under the old polling figure, with the number in Notes and the doc.

## Validation

`mise run format:check`, `mise run lint`, `mise run typecheck`, and the owning tests through `mise run test:files`. Scenario suites this area adds: `mise run test:browser` (browser-visible renderer flow). Review preparation runs `mise run test` once against the committed branch. Follow [Choosing validation for a change](../../docs/development/testing-guide.md#choosing-validation-for-a-change).

## Needs live evidence or user approval

- This changes what a user preference does, so the user confirms the decision before it ships.

## Notes

2026-12-27, ork-1175. **Dropped: there is no longer a read to slow.** The
ticket floors the read each push frame caused while text streams. Since #3045
the frame carries the text itself, and an up-to-date view applies it without a
request (196 B per update against 1,360 B,
[push-events.md](../../docs/architecture/push-events.md#bytes-per-streamed-update)).
Slowing the text would save almost nothing and make the stream look slower,
so the user decided that neither data saving nor a slow link slows it. The
read remains only as the fallback for a client or backend without inline
changes, and for a view that lost its place.

2026-12-12, build pipeline f1bdd9fd. **Blocked on the user's decision; no code
changed, data saving behaves as before.**

**Drift.** `useNativeAgentSession.ts:2927-2936` has moved: the push frame
handler is `onPushChange` (`apps/web/src/hooks/useNativeAgentSession.ts:3137`),
and the rule that data saving does not touch a push-healthy view is now in
`nativeSessionReadDemand` (`apps/web/src/lib/native-session-read-policy.ts:83-90`,
`dataSaving: null` when `pushHealthy`). `PUSH_KEY_THROTTLE_MS` is still 150 ms
(`packages/protocol/src/push-events.ts:131`). `push-events.md` no longer
contains the sentence "is kept as it is"; the work item that updates it
applies to whatever text describes data saving when this is built. The data
saving floor is still `DATA_SAVING_ACTIVE_PROJECTION_REFRESH_MS = 1_000`
(`apps/web/src/lib/data-saving-policy.ts:14`).

**Baseline (measured, the push acceptance fixture as recorded in
`push-events.md`, streaming phase, one viewer).** Old 500 ms polling:
380,417 B a minute. Push on a revisions bridge: 915,857 B of reads plus
79,794 B of event stream, 995,651 B a minute, about 2.6 times polling,
because a viewer reads once per frame (about 383 reads a minute).

**After 2006, 2008 and 2009 in this batch (computed, not re-run with the
doc's scenario).** The lean live-update form cut socket bytes per streaming
read on the same fixture from 2,384 B to 1,312 B (45 %). At the same read
rate that is about 0.55 × 915,857 ≈ 504 KB of reads plus about 80 KB of
stream, about 584 KB a minute: still about 1.5 times polling for a metered
viewer.

**Recommendation (decision 1).** Yes, to the existing 1 s: with data saving
on, coalesce frames that signal transcript content only into one read a
second, and keep state, attention, approval and turn-end frames reading at
once. At one lean read a second (about 60 reads a minute at 1.3 to 2.4 KB)
a streaming viewer would spend roughly 80 to 145 KB a minute plus the
stream, under the 380,417 B polling figure. The ticket's "Needs live
evidence or user approval" says this changes what a user preference does,
so it waits for the user to confirm before any code is written.
