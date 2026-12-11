---
id: 3004
title: "Data saving: floor transcript-only reads at one a second"
phase: 3
plan: "P-3"
status: not-started
depends_on: []
blocked_by: ""
owner: ""
branch: ""
pr: ""
updated: 2026-12-11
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

- [ ] Re-open each cited site on the current tree and record drift in Notes.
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

`mise run format:check`, `mise run lint`, `mise run typecheck`, and the owning tests through `mise run test:files`. Scenario suites this area adds: `mise run test:browser` (browser-visible renderer flow). Review preparation runs `mise run test` once against the committed branch. Follow `AGENTS.md`, "Choosing validation for a change".

## Needs live evidence or user approval

- This changes what a user preference does, so the user confirms the decision before it ships.

## Notes

None yet.
