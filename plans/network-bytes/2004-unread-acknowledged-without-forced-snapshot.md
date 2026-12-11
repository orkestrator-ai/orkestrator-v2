---
id: 2004
title: "Transcripts: acknowledge unread results without a forced snapshot"
phase: 2
plan: "T-2"
status: not-started
depends_on: []
blocked_by: ""
owner: ""
branch: ""
pr: ""
updated: 2026-12-11
---

# 2004 · Transcripts: acknowledge unread results without a forced snapshot

- **Report:** [T. Transcripts and the composer](../../docs/reports/2026-12-11-network-bytes-review.md#t-transcripts-and-the-composer) (T-2)
- **Depends on:** none
- **Batch:** transcript and session reads, with [2005](2005-history-reconciliation-names-rows.md), [2006](2006-lean-live-update-envelope.md), [2007](2007-opening-history-page-once.md), [2008](2008-derive-message-content-from-text-parts.md), [2009](2009-live-message-ids-as-a-splice.md), [2010](2010-session-state-delta.md), [2011](2011-discovery-per-section-tokens.md), [3004](3004-push-read-floor-under-data-saving.md). See the [index](0000-index.md#batches).
- **Size:** M
- **Area:** `apps/web/src/hooks/useNativeAgentSession.ts`, backend `native-agent/progressive-transcript.ts`. Read first: [native-transcripts.md](../../docs/architecture/native-transcripts.md), [native-agent-service.md](../../docs/architecture/native-agent-service.md).

## Goal

A turn end no longer costs each viewing client the whole live window when it already holds a current token.

## Finding covered

| ID | What | Where | Size | Evidence |
| --- | --- | --- | --- | --- |
| T-2 | When the environment lists the session as unread, the next read sends `forceSnapshot` and `freshSource` in place of its token, and only a `snapshot` answer acknowledges the badge. Turn ends, failures, goal stops and questions all mark a session unread. | `apps/web/src/hooks/useNativeAgentSession.ts:2063-2070`, `:2151-2157`, `:2196-2208`; `apps/backend/src/core/native-agent/progressive-transcript.ts:1520-1528`, `:1640-1667` | The live window (bound 100 rows and 512 KiB) per turn end per viewer | checked |

Evidence labels are the report's: *checked* means the code path was re-read for the report, *reported* means it rests on one sub-review. Sizes are *measured*, *computed* or *estimate* as stated.

## Work

- [ ] Re-open each cited site on the current tree and record drift in Notes.
- [ ] Send `freshSource` together with the known token on the unread read.
- [ ] Make a tokened fresh-source read wait for the provider read rather than answer from the backend's cache.
- [ ] Accept a fresh `unchanged` or a non-cached delta as the acknowledgement.

## Tests

- [ ] An unread read with a current token returns `unchanged` or a delta, and the badge clears.
- [ ] A cached answer never clears the badge.
- [ ] A client with no token, or with a stale one, still gets a snapshot.

## Invariants to keep

- Live events stay incremental hints over authoritative snapshots. A missed event stays detectable (a revision gap, a token mismatch or a reconcile frame) and falls back to a full read.
- Older clients, older backends and older nodes keep working: a new field or answer form is negotiated or ignored when unknown. Follow [version-compatibility.md](../../docs/architecture/version-compatibility.md#domain-contracts) for any command or contract change.
- The unread badge clears only on evidence that the client saw the provider's current transcript.

## Decisions

1. **What counts as having read the result.**
   - **Any answer marked fresh from the source, whatever its form (recommended)**. Pros: no resend of rows the client holds. Cons: the freshness marker must be on `unchanged` and delta answers too.
   - Only a snapshot, as today. Pros: simplest rule. Cons: a whole window per turn end per viewer.

## Done when

- [ ] A turn end with a viewer holding a current token transfers a delta-sized answer, shown by a byte assertion in a test.

## Validation

`mise run format:check`, `mise run lint`, `mise run typecheck`, and the owning tests through `mise run test:files`. Scenario suites this area adds: `mise run test:browser` (browser-visible renderer flow). Review preparation runs `mise run test` once against the committed branch. Follow `AGENTS.md`, "Choosing validation for a change".

## Needs live evidence or user approval

- Nothing beyond the tests above.

## Notes

None yet.
