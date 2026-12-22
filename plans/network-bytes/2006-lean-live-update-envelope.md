---
id: 2006
title: "Transcripts: live-update answers omit what the base already says"
phase: 2
plan: "T-4, W-5"
status: done
depends_on: []
blocked_by: ""
owner: "build pipeline f1bdd9fd"
branch: "20261212-014008-f16c55af31fc"
pr: "the transcript and session reads batch pull request"
updated: 2026-12-12
---

# 2006 · Transcripts: live-update answers omit what the base already says

- **Report:** [T. Transcripts and the composer](../../docs/reports/2026-12-11-network-bytes-review.md#t-transcripts-and-the-composer), [W. Gateway transport](../../docs/reports/2026-12-11-network-bytes-review.md#w-gateway-transport) (T-4, W-5)
- **Depends on:** none
- **Batch:** transcript and session reads, with [2004](2004-unread-acknowledged-without-forced-snapshot.md), [2005](2005-history-reconciliation-names-rows.md), [2007](2007-opening-history-page-once.md), [2008](2008-derive-message-content-from-text-parts.md), [2009](2009-live-message-ids-as-a-splice.md), [2010](2010-session-state-delta.md), [2011](2011-discovery-per-section-tokens.md), [3004](3004-push-read-floor-under-data-saving.md). See the [index](0000-index.md#batches).
- **Size:** M
- **Area:** `packages/protocol/src/native-agent.ts`, backend `native-agent/progressive-transcript.ts`, `apps/web` session hook. Read first: [native-transcripts.md](../../docs/architecture/native-transcripts.md), [push-events.md](../../docs/architecture/push-events.md).

## Goal

A streaming read carries its new content and little else, and an `unchanged` answer is a few dozen bytes.

## Finding covered

| ID | What | Where | Size | Evidence |
| --- | --- | --- | --- | --- |
| T-4 | Each delta repeats identity, history epoch and cursor, title, window and provider revision; the unchanged state part repeats token and identity. Under push a viewer makes 383 reads a minute while a message streams. | `apps/backend/src/core/native-agent/progressive-transcript.ts:262-302`, `:1657-1665`, `:1690-1695`; `packages/protocol/src/native-agent.ts:3008-3013` | 915,857 B a minute, about 2.4 KB a read (measured, fixture); about 1.0 to 1.2 KB of each read is repeat (computed) | checked for the shape and figures |
| W-5 | An all-unchanged answer is 889 B, under the 1,024 B compression floor, so it is sent as it is. | `apps/backend/src/gateway-support-core.ts:309` | 889 B against about 95 B minimal (computed) | checked |

Evidence labels are the report's: *checked* means the code path was re-read for the report, *reported* means it rests on one sub-review. Sizes are *measured*, *computed* or *estimate* as stated.

## Work

- [x] Re-open each cited site on the current tree and record drift in Notes.
- [x] Run harness workload `j` and the push fixture for a baseline of bytes per read.
- [x] Add a negotiated delta version in which a field equal to the base is omitted. A delta applies only on a matching base token, and the token already covers identity, epoch and revision.
- [x] Give the history cursor an explicit cleared marker, because its omission is authoritative today (`native-agent.ts:3294-3306`).
- [x] Answer `unchanged` without identity when the token equals the request's.

## Tests

- [x] A lean delta applied to its base equals the full delta applied to the same base, over the existing patch fixtures.
- [x] A cleared history cursor is distinguished from an omitted one.
- [x] A client that did not negotiate the version gets today's answers.
- [x] An all-unchanged answer is under 200 B.

## Invariants to keep

- Live events stay incremental hints over authoritative snapshots. A missed event stays detectable (a revision gap, a token mismatch or a reconcile frame) and falls back to a full read.
- Older clients, older backends and older nodes keep working: a new field or answer form is negotiated or ignored when unknown. Follow [version-compatibility.md](../../docs/architecture/version-compatibility.md#domain-contracts) for any command or contract change.
- A delta that does not match the client's base token is refused and a snapshot is read.
- Transcript deltas still carry `revisedMessages`.

## Decisions

1. **How the lean form is introduced.**
   - **A new negotiated version beside the patch version (recommended)**. Pros: older clients untouched; one switch. Cons: two delta forms to test until the old one retires.
   - Change the existing form in place. Pros: one form. Cons: breaks a renderer older than the backend.

## Done when

- [x] Bytes per streaming read fall by at least a third on the push fixture, and workload `j` shows the change, with figures in Notes.

## Validation

`mise run format:check`, `mise run lint`, `mise run typecheck`, and the owning tests through `mise run test:files`. Scenario suites this area adds: `mise run test:browser` (browser-visible renderer flow). Review preparation runs `mise run test` once against the committed branch. Follow [Choosing validation for a change](../../docs/development/testing-guide.md#choosing-validation-for-a-change).

## Needs live evidence or user approval

- Nothing beyond the tests above.

## Notes

2026-12-12, build pipeline f1bdd9fd.

**Drift.** The cited sites hold as described, with moved lines:
`transcriptDelta` is now `progressive-transcript.ts:248-302`, and the delta and
`unchanged` answers of the read path are at `:1660-1675` and `:1695-1730`. The
`unchanged` variant (`native-agent.ts:3011`) gained an optional `freshness`
marker in 2004 earlier in this batch. The authoritative cursor omission is at
`native-agent.ts:3393-3406`. The compression floor is still
`COMPRESSION_MIN_BYTES = 1024` (`gateway-support-core.ts:309`).

**What was built.** A negotiated lean form of `get_native_agent_live_update`
(`packages/protocol/src/native-agent-lean-update.ts`), asked for with
`leanVersion: 1` (a new optional argument; manifest regenerated). The backend
answers `unchanged` as `{ viewVersion, status, lean }` when the token equals the
request's, and a delta as `{ status: "delta", lean, token, delta }` whose body
leaves out empty lists and every field equal to its base, with `null` for a
cleared `historyCursor` or `historyReconciliationToken`. The base is the view
the backend computed the delta against (`lean-live-update.ts` records it per
delta object); a delta whose base it cannot name stays whole. The renderer asks
only while it holds the transcript view and state identity for both tokens, and
expands each lean part against what it held at send time before the usual
apply, so the existing base-token check refuses a moved base. Only the combined
live read is lean: it is the streaming read. Snapshots and the single-part
commands are unchanged.

**Baseline and result** (same run, whole form is the baseline):

| Measure | Whole | Lean |
| --- | --- | --- |
| Push acceptance fixture, revisions bridge, 1 viewer, 10 s streaming: socket bytes per streaming read (68 reads each) | 2,384 B | 1,566 B (−34 %) |
| All-unchanged live answer body | 889 B (report) | 145 B |
| Workload `j`, growing prose: delta answer bytes over 40 reads | 53,863 B | 35,263 B (−35 %) |
| Workload `j`, completed tools plus growing prose | 67,949 B | 49,349 B (−27 %) |
| Workload `j`, tool stream | 59,424 B | 40,824 B (−31 %) |
| Workload `j`, nested agent | 61,533 B | 42,933 B (−30 %) |

Workload `j` gained `patchedDeltaAnswerBytes`, `leanDeltaAnswerBytes`,
`leanToWholeAnswerRatio` and `leanMatchesWhole` counters (true in all four
cases). Run with `bun scripts/efficiency/run.ts --workloads j --repetitions 1`.

**Tests.** `packages/protocol/src/native-agent-lean-update.test.ts` (lean
applied to its base equals whole over eleven delta shapes, cleared versus
omitted cursor, size of the all-unchanged answer, validator),
`apps/backend/src/core/native-agent/lean-live-update.test.ts` (real deltas from
the service over the patch fixture's shapes: lean equals whole each round; a
request without `leanVersion` gets today's answers),
`apps/backend/tests/push-acceptance-lean.test.ts` (the third on the fixture),
`apps/web/src/hooks/useNativeAgentSession.lean-live.test.tsx` (the hook asks,
expands, refuses a mismatched splice with a snapshot, and reads an older
backend's whole answer).

**Not run here:** `mise run test:browser` (the validation section's scenario
suite); review preparation schedules it.
