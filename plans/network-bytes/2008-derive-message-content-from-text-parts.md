---
id: 2008
title: "Transcripts: assistant prose is sent once"
phase: 2
plan: "T-6"
status: not-started
depends_on: [2006]
blocked_by: ""
owner: ""
branch: ""
pr: ""
updated: 2026-12-11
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

- [ ] Re-open each cited site on the current tree and record drift in Notes.
- [ ] Check per bridge whether `content` is exactly the concatenation of the text parts, and list the cases where it is not.
- [ ] In the negotiated delta version of [2006](2006-lean-live-update-envelope.md), send a marker where it is, and derive `content` in the client.
- [ ] Keep search, fork and auth checks that read `message.content` working on the derived value.

## Tests

- [ ] A derived `content` equals the sent one over the existing transcript fixtures.
- [ ] A message whose `content` differs from its parts is sent in full.
- [ ] Workload `j` shows the append size fall.

## Invariants to keep

- Live events stay incremental hints over authoritative snapshots. A missed event stays detectable (a revision gap, a token mismatch or a reconcile frame) and falls back to a full read.
- Older clients, older backends and older nodes keep working: a new field or answer form is negotiated or ignored when unknown. Follow [version-compatibility.md](../../docs/architecture/version-compatibility.md#domain-contracts) for any command or contract change.

## Decisions

1. **Is this worth doing given gzip removes most of it.**
   - **Do it with the lean envelope, as one version (recommended)**. Pros: one negotiation, and it halves the uncompressed size the client parses. Cons: small wire saving on its own.
   - Drop it. Pros: nothing to maintain. Cons: the duplicate stays in every uncompressed path and in memory.

## Done when

- [ ] Workload `j` growing-prose bytes per append fall by about half, with figures in Notes.

## Validation

`mise run format:check`, `mise run lint`, `mise run typecheck`, and the owning tests through `mise run test:files`. Scenario suites this area adds: `mise run test:browser` (browser-visible renderer flow). Review preparation runs `mise run test` once against the committed branch. Follow `AGENTS.md`, "Choosing validation for a change".

## Needs live evidence or user approval

- Nothing beyond the tests above.

## Notes

None yet.
