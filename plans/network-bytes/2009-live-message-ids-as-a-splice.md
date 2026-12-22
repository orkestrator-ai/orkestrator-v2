---
id: 2009
title: "Transcripts: the live id list changes by a splice"
phase: 2
plan: "T-7"
status: done
depends_on: [2006]
blocked_by: ""
owner: "build pipeline f1bdd9fd"
branch: "20261212-014008-f16c55af31fc"
pr: "the transcript and session reads batch pull request"
updated: 2026-12-12
---

# 2009 · Transcripts: the live id list changes by a splice

- **Report:** [T. Transcripts and the composer](../../docs/reports/2026-12-11-network-bytes-review.md#t-transcripts-and-the-composer) (T-7)
- **Depends on:** [2006](2006-lean-live-update-envelope.md)
- **Batch:** transcript and session reads, with [2004](2004-unread-acknowledged-without-forced-snapshot.md), [2005](2005-history-reconciliation-names-rows.md), [2006](2006-lean-live-update-envelope.md), [2007](2007-opening-history-page-once.md), [2008](2008-derive-message-content-from-text-parts.md), [2010](2010-session-state-delta.md), [2011](2011-discovery-per-section-tokens.md), [3004](3004-push-read-floor-under-data-saving.md). See the [index](0000-index.md#batches).
- **Size:** S
- **Area:** Backend `native-agent/progressive-transcript.ts`, `packages/protocol/src/native-agent.ts`, renderer delta apply. Read first: [native-transcripts.md](../../docs/architecture/native-transcripts.md).

## Goal

A new row costs its own id on the wire, not the whole list of live ids.

## Finding covered

| ID | What | Where | Size | Evidence |
| --- | --- | --- | --- | --- |
| T-7 | Any membership change sends all current `liveMessageIds`. | `apps/backend/src/core/native-agent/progressive-transcript.ts:264-267`; `packages/protocol/src/native-agent.ts:3276-3280` | About 3.1 KB (1.3 KB gzip) for 100 ids, once per model response in a full window (computed) | reported |

Evidence labels are the report's: *checked* means the code path was re-read for the report, *reported* means it rests on one sub-review. Sizes are *measured*, *computed* or *estimate* as stated.

## Work

- [x] Re-open each cited site on the current tree and record drift in Notes.
- [x] In the negotiated delta version of [2006](2006-lean-live-update-envelope.md), send ids appended at the tail and a count dropped from the head, checked against the base length.
- [x] Fall back to the full list on any other change.

## Tests

- [x] A splice applied to the base list equals the full list.
- [x] A length mismatch is refused and a snapshot is read.
- [x] A reorder or a removal in the middle sends the full list.

## Invariants to keep

- Live events stay incremental hints over authoritative snapshots. A missed event stays detectable (a revision gap, a token mismatch or a reconcile frame) and falls back to a full read.
- Older clients, older backends and older nodes keep working: a new field or answer form is negotiated or ignored when unknown. Follow [version-compatibility.md](../../docs/architecture/version-compatibility.md#domain-contracts) for any command or contract change.

## Decisions

No material decisions: the change has one sensible form.

## Done when

- [x] A row joining a full window adds under 200 B of id data.

## Validation

`mise run format:check`, `mise run lint`, `mise run typecheck`, and the owning tests through `mise run test:files`. No scenario suite applies. Review preparation runs `mise run test` once against the committed branch. Follow [Choosing validation for a change](../../docs/development/testing-guide.md#choosing-validation-for-a-change).

## Needs live evidence or user approval

- Nothing beyond the tests above.

## Notes

2026-12-12, build pipeline f1bdd9fd.

**Drift.** `liveMessageIds: currentIds` is now `progressive-transcript.ts:264-267`
(unchanged); the apply's order fallback is `native-agent.ts:3374-3375`.

**What was built.** The splice is one field of the lean delta, so its code landed in the 2006 commit; this commit records the ticket. In the lean form of [2006](2006-lean-live-update-envelope.md),
`liveMessageIds` becomes `liveMessageSplice: { baseLength, drop, append }`
whenever the new list is the base less a head plus appended ids
(`nativeAgentLiveIdSplice`). Any other change (a reorder, a removal in the
middle) sends the whole list. The client rebuilds the list from its held view
and refuses a splice whose `baseLength` differs from the view it holds; the
lean delta is then refused and a snapshot is read.

**Result.** A row joining a full 100-row window sends the splice (two dropped,
two appended in the service test; one in the protocol test) in under 200 B,
against more than 3 KB for the whole list of 100 ids of the fixture's length.
Tests: `native-agent-lean-update.test.ts` ("live id splices (2009)"),
`lean-live-update.test.ts` ("one more row joins a full window"), and the hook
test's mismatched-splice case.
