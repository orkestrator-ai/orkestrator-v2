---
id: 2008
title: "Transcripts: assistant prose is sent once"
phase: 2
plan: "T-6"
status: done
depends_on: [2006]
blocked_by: ""
owner: "build pipeline f1bdd9fd"
branch: "20261212-014008-f16c55af31fc"
pr: "the transcript and session reads batch pull request"
updated: 2026-12-12
---

# 2008 · Transcripts: assistant prose is sent once

- **Report:** [T. Transcripts and the composer](../../docs/reports/2026-12-11-network-bytes-review.md#t-transcripts-and-the-composer) (T-6)
- **Depends on:** [2006](2006-lean-live-update-envelope.md)
- **Batch:** transcript and session reads, with [2004](2004-unread-acknowledged-without-forced-snapshot.md), [2005](2005-history-reconciliation-names-rows.md), [2006](2006-lean-live-update-envelope.md), [2007](2007-opening-history-page-once.md), [2009](2009-live-message-ids-as-a-splice.md), [2010](2010-session-state-delta.md), [2011](2011-discovery-per-section-tokens.md), [3004](3004-push-read-floor-under-data-saving.md). See the [index](0000-index.md#batches).
- **Size:** M
- **Area:** Backend projection (`native-agent/projection-parts.ts`), transcript patch protocol, renderer message model. Read first: [native-transcripts.md](../../docs/architecture/native-transcripts.md).

## Goal

A message whose `content` equals its joined text parts carries the text once, and the client derives the other copy.

## Finding covered

| ID | What | Where | Size | Evidence |
| --- | --- | --- | --- | --- |
| T-6 | Bridges mirror text into message-level `content`; the projection passes it through; patches append at both levels. The renderer draws `content` only when there are no text parts. | `bridges/claude-bridge/src/services/session-manager-messages.ts:1136`; `bridges/cursor-bridge/src/agent-session.ts:1418`; `apps/backend/src/core/native-agent/projection-parts.ts:771-776`; `packages/protocol/src/native-agent-transcript-patch.ts:227-238`, `:300-302`; `apps/web/src/components/chat/NativeMessage.tsx:517` | 737 B per 256 B append (measured, workload `j`); gzip removes most of the second copy, so the saving is mainly uncompressed bytes and client memory | reported |

Evidence labels are the report's: *checked* means the code path was re-read for the report, *reported* means it rests on one sub-review. Sizes are *measured*, *computed* or *estimate* as stated.

## Work

- [x] Re-open each cited site on the current tree and record drift in Notes.
- [x] Check per bridge whether `content` is exactly the concatenation of the text parts, and list the cases where it is not.
- [x] In the negotiated delta version of [2006](2006-lean-live-update-envelope.md), send a marker where it is, and derive `content` in the client.
- [x] Keep search, fork and auth checks that read `message.content` working on the derived value.

## Tests

- [x] A derived `content` equals the sent one over the existing transcript fixtures.
- [x] A message whose `content` differs from its parts is sent in full.
- [x] Workload `j` shows the append size fall.

## Invariants to keep

- Live events stay incremental hints over authoritative snapshots. A missed event stays detectable (a revision gap, a token mismatch or a reconcile frame) and falls back to a full read.
- Older clients, older backends and older nodes keep working: a new field or answer form is negotiated or ignored when unknown. Follow [version-compatibility.md](../../docs/architecture/version-compatibility.md#domain-contracts) for any command or contract change.

## Decisions

1. **Is this worth doing given gzip removes most of it.**
   - **Do it with the lean envelope, as one version (recommended)**. Pros: one negotiation, and it halves the uncompressed size the client parses. Cons: small wire saving on its own.
   - Drop it. Pros: nothing to maintain. Cons: the duplicate stays in every uncompressed path and in memory.

## Done when

- [x] Workload `j` growing-prose bytes per append fall by about half, with figures in Notes.

## Validation

`mise run format:check`, `mise run lint`, `mise run typecheck`, and the owning tests through `mise run test:files`. Scenario suites this area adds: `mise run test:browser` (browser-visible renderer flow). Review preparation runs `mise run test` once against the committed branch. Follow [Choosing validation for a change](../../docs/development/testing-guide.md#choosing-validation-for-a-change).

## Needs live evidence or user approval

- Nothing beyond the tests above.

## Notes

2026-12-12, build pipeline f1bdd9fd.

**Drift.** The cited sites hold: Claude still builds `content` by appending
each text block (`session-manager-messages.ts:988`, returned at `:1136`), Cursor
appends each step's text to `row.content` (`agent-session.ts:1418`), the
projection passes `content` through, and patches carry a `content` append
beside each text part's append (`native-agent-transcript-patch.ts:227-238`,
`:300-302`). `NativeMessage.tsx:517` still draws `content` only when there are
no text parts.

**Per bridge (read, not run against live providers).** Where `content` is the
text parts joined with "": Claude (text blocks appended in order), Cursor
(one text part per assistant step, appended), OpenCode and Pi user rows (one
text part equal to `content`). Where it is not: ACP/Grok joins every part,
not only text, with "
" (`acp-session.ts:2037`), so it matches only for a
single text part; any row with `content` but no text parts. Codex rows were
not traced to the end (their `content` is published separately in
`app-server-runtime-rows.ts`). Because of this spread the marker is decided by
an exact check on each message at send time, never assumed per bridge: a
message that does not match keeps its `content` in full.

**What was built.** In the lean form of [2006](2006-lean-live-update-envelope.md)
an upsert, or a patch whose result, has `content` equal to its text parts
joined carries `contentFromParts: 1` instead (`contentDerivable`,
`native-agent-lean-update.ts`), and a patch also leaves out `fields` equal to
the held message's own (the same rule as the envelope, applied inside the
patch). The client derives `content` (and `fields`) while expanding the lean
delta, before the apply, so every reader of `message.content` sees the same
string; a marker it cannot rebuild refuses the delta and a snapshot is read.

**Workload `j`** (`bun scripts/efficiency/run.ts --workloads j --repetitions 1`,
counters `patchedDecodedBytes` / `leanDecodedBytes`, message bytes only, 40
observations):

| Case | Patched (before) | Lean | Per append |
| --- | --- | --- | --- |
| growing prose | 29,471 B | 15,793 B (54 %) | 737 B to 395 B |
| completed tools plus growing | 43,557 B | 29,879 B (69 %) | |
| tool stream | 35,032 B | 32,272 B (92 %) | |
| nested agent | 37,141 B | 34,381 B (93 %) | |

Growing prose falls by 46 %, "about half"; the rest of each append is the
patch's own addressing (id, base count and digest, part index and length).
`leanMatchesWhole` is true in all four cases. Whole answers for growing prose:
53,863 B whole, 35,263 B with 2006 alone, 21,585 B with 2008. On the push
fixture a streaming read is now 1,312 B (2,384 B whole, 1,566 B with 2006
alone). Gzip already removed most of the second copy, so the wire saving
under compression is smaller than these uncompressed figures.

**Tests.** `native-agent-lean-update.test.ts` ("content derived from text
parts (2008)": a derived content equals the sent one for an upsert and a
growing patch; a newline-joined or part-less message is sent in full; a marker
that cannot be rebuilt is refused) and `lean-live-update.test.ts` (real
service deltas, where the fixture's rows match and are carried once, applied
equal to the whole form).

**Not run here:** `mise run test:browser` (the validation section's scenario
suite); review preparation schedules it.
