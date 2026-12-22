---
id: 2004
title: "Transcripts: acknowledge unread results without a forced snapshot"
phase: 2
plan: "T-2"
status: done
depends_on: []
blocked_by: ""
owner: "build pipeline f1bdd9fd"
branch: "20261212-014008-f16c55af31fc"
pr: "the transcript and session reads batch pull request"
updated: 2026-12-12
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

- [x] Re-open each cited site on the current tree and record drift in Notes.
- [x] Send `freshSource` together with the known token on the unread read.
- [x] Make a tokened fresh-source read wait for the provider read rather than answer from the backend's cache.
- [x] Accept a fresh `unchanged` or a non-cached delta as the acknowledgement.

## Tests

- [x] An unread read with a current token returns `unchanged` or a delta, and the badge clears.
- [x] A cached answer never clears the badge.
- [x] A client with no token, or with a stale one, still gets a snapshot.

## Invariants to keep

- Live events stay incremental hints over authoritative snapshots. A missed event stays detectable (a revision gap, a token mismatch or a reconcile frame) and falls back to a full read.
- Older clients, older backends and older nodes keep working: a new field or answer form is negotiated or ignored when unknown. Follow [version-compatibility.md](../../docs/architecture/version-compatibility.md#domain-contracts) for any command or contract change.
- The unread badge clears only on evidence that the client saw the provider's current transcript.

## Decisions

1. **What counts as having read the result.**
   - **Any answer marked fresh from the source, whatever its form (recommended)**. Pros: no resend of rows the client holds. Cons: the freshness marker must be on `unchanged` and delta answers too.
   - Only a snapshot, as today. Pros: simplest rule. Cons: a whole window per turn end per viewer.

## Done when

- [x] A turn end with a viewer holding a current token transfers a delta-sized answer, shown by a byte assertion in a test.

## Validation

`mise run format:check`, `mise run lint`, `mise run typecheck`, and the owning tests through `mise run test:files`. Scenario suites this area adds: `mise run test:browser` (browser-visible renderer flow). Review preparation runs `mise run test` once against the committed branch. Follow [Choosing validation for a change](../../docs/development/testing-guide.md#choosing-validation-for-a-change).

## Needs live evidence or user approval

- Nothing beyond the tests above.

## Notes

- **2026-12-12, sites re-opened.** Drift: the unread read is now `useNativeAgentSession.ts:2066-2073` (sampling), `:2153-2170` (request) and `:2223-2228` (snapshot acknowledgement); the backend's cached answer is `progressive-transcript.ts:1640-1667` and the `unchanged` answer `:1690-1695`, as cited. The behaviour matched the report.
- **Backend.** A `freshSource` read never answers from the persisted tail or the cached view, so with a token it waits for the provider read (`getTranscriptUpdate` already drained running reads for `freshSource`). Its `unchanged` answer carries `freshness`, which no other `unchanged` does. Deltas already carried `freshness`.
- **Client.** An unread read with a held token and view sends `knownToken` and `freshSource` without `forceSnapshot`. A snapshot, a delta or an `unchanged` acknowledges when its freshness is present and not `cached`. Anything else (an older backend's unmarked `unchanged`, a cached delta) falls back to the forced snapshot read in the same refresh, so an older backend still clears the badge, at the cost of one small extra read. A view with no token, or a manual read, sends the forced snapshot as before. The state half of the confirmation is unchanged (a forced state snapshot), because the ticket is about the transcript window.
- **Compatibility.** No command argument or schema changed: `freshSource` and `knownToken` already existed, and `ViewUpdateSchema` is an open record. An older client sends `forceSnapshot` with `freshSource` and is answered as before.
- **Done when, measured in a test.** `progressive-transcript-unread.test.ts`: with a 40-row window (about 160 KB) a turn end answers a one-row delta under a tenth of the forced snapshot, and a current token answers a fresh `unchanged` under 400 B.
- **Decision 1:** any answer marked fresh from the source acknowledges (recommended option).
- **Tests:** `apps/backend/src/core/native-agent/progressive-transcript-unread.test.ts` (two of its five fail on the previous backend), `apps/web/src/hooks/useNativeAgentSession.unread.test.tsx`, `packages/protocol/src/native-agent-view-updates.test.ts`.
- **Doc:** [native-transcripts.md](../../docs/architecture/native-transcripts.md) ("Acknowledging unread results").
