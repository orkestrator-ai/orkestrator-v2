---
id: 2010
title: "Transcripts: session state changes by field"
phase: 2
plan: "T-8"
status: not-started
depends_on: [2006]
blocked_by: ""
owner: ""
branch: ""
pr: ""
updated: 2026-12-11
---

# 2010 · Transcripts: session state changes by field

- **Report:** [T. Transcripts and the composer](../../docs/reports/2026-12-11-network-bytes-review.md#t-transcripts-and-the-composer) (T-8)
- **Depends on:** [2006](2006-lean-live-update-envelope.md)
- **Batch:** transcript and session reads, with [2004](2004-unread-acknowledged-without-forced-snapshot.md), [2005](2005-history-reconciliation-names-rows.md), [2006](2006-lean-live-update-envelope.md), [2007](2007-opening-history-page-once.md), [2008](2008-derive-message-content-from-text-parts.md), [2009](2009-live-message-ids-as-a-splice.md), [2011](2011-discovery-per-section-tokens.md), [3004](3004-push-read-floor-under-data-saving.md). See the [index](0000-index.md#batches).
- **Size:** M
- **Area:** `packages/protocol/src/native-agent.ts`, backend state view, renderer session hook. Read first: [native-agent-service.md](../../docs/architecture/native-agent-service.md).

## Goal

A change to one state field does not resend the whole state view.

## Finding covered

| ID | What | Where | Size | Evidence |
| --- | --- | --- | --- | --- |
| T-8 | State answers are snapshot or unchanged only. Four of 40 streaming rounds carried a state snapshot in the push fixture. A remount re-reads state whole on purpose. | `packages/protocol/src/native-agent.ts:3062`; `apps/web/src/hooks/useNativeAgentSession.ts:2833-2839` | State size not measured | reported |

Evidence labels are the report's: *checked* means the code path was re-read for the report, *reported* means it rests on one sub-review. Sizes are *measured*, *computed* or *estimate* as stated.

## Work

- [ ] Re-open each cited site on the current tree and record drift in Notes.
- [ ] Measure the state view's encoded size on the fixtures and how often it changes in a turn. Stop here if a snapshot is under 1 KB compressed.
- [ ] Otherwise add field-level set and unset against the token-identified base, in the negotiated version of [2006](2006-lean-live-update-envelope.md).
- [ ] Leave the remount snapshot as it is.

## Tests

- [ ] A state delta applied to its base equals the snapshot.
- [ ] A base mismatch reads a snapshot.
- [ ] A remount still reads state whole.

## Invariants to keep

- Live events stay incremental hints over authoritative snapshots. A missed event stays detectable (a revision gap, a token mismatch or a reconcile frame) and falls back to a full read.
- Older clients, older backends and older nodes keep working: a new field or answer form is negotiated or ignored when unknown. Follow [version-compatibility.md](../../docs/architecture/version-compatibility.md#domain-contracts) for any command or contract change.
- A remounted view takes its authority from a fresh state snapshot (the recorded rule in `useNativeAgentSession.ts`).

## Decisions

1. **Whether to build it at all.**
   - **Measure first and build only above 1 KB compressed (recommended)**. Pros: no protocol for nothing. Cons: a possible no-op ticket.
   - Build it regardless. Pros: consistent with transcript deltas. Cons: work with no shown saving.

## Done when

- [ ] The measurement is in Notes, and either the delta exists with its saving or the ticket is dropped with the figure.

## Validation

`mise run format:check`, `mise run lint`, `mise run typecheck`, and the owning tests through `mise run test:files`. No scenario suite applies. Review preparation runs `mise run test` once against the committed branch. Follow `AGENTS.md`, "Choosing validation for a change".

## Needs live evidence or user approval

- Nothing beyond the tests above.

## Notes

None yet.
