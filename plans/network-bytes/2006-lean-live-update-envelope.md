---
id: 2006
title: "Transcripts: live-update answers omit what the base already says"
phase: 2
plan: "T-4, W-5"
status: not-started
depends_on: []
blocked_by: ""
owner: ""
branch: ""
pr: ""
updated: 2026-12-11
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

- [ ] Re-open each cited site on the current tree and record drift in Notes.
- [ ] Run harness workload `j` and the push fixture for a baseline of bytes per read.
- [ ] Add a negotiated delta version in which a field equal to the base is omitted. A delta applies only on a matching base token, and the token already covers identity, epoch and revision.
- [ ] Give the history cursor an explicit cleared marker, because its omission is authoritative today (`native-agent.ts:3294-3306`).
- [ ] Answer `unchanged` without identity when the token equals the request's.

## Tests

- [ ] A lean delta applied to its base equals the full delta applied to the same base, over the existing patch fixtures.
- [ ] A cleared history cursor is distinguished from an omitted one.
- [ ] A client that did not negotiate the version gets today's answers.
- [ ] An all-unchanged answer is under 200 B.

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

- [ ] Bytes per streaming read fall by at least a third on the push fixture, and workload `j` shows the change, with figures in Notes.

## Validation

`mise run format:check`, `mise run lint`, `mise run typecheck`, and the owning tests through `mise run test:files`. Scenario suites this area adds: `mise run test:browser` (browser-visible renderer flow). Review preparation runs `mise run test` once against the committed branch. Follow `AGENTS.md`, "Choosing validation for a change".

## Needs live evidence or user approval

- Nothing beyond the tests above.

## Notes

None yet.
