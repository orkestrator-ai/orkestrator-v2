---
id: 2010
title: "Transcripts: session state changes by field"
phase: 2
plan: "T-8"
status: done
depends_on: [2006]
blocked_by: ""
owner: "build pipeline f1bdd9fd"
branch: "20261212-014008-f16c55af31fc"
pr: "the transcript and session reads batch pull request"
updated: 2026-12-12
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

- [x] Re-open each cited site on the current tree and record drift in Notes.
- [x] Measure the state view's encoded size on the fixtures and how often it changes in a turn. Stop here if a snapshot is under 1 KB compressed.
- [x] Otherwise add field-level set and unset against the token-identified base, in the negotiated version of [2006](2006-lean-live-update-envelope.md).
- [x] Leave the remount snapshot as it is.

## Tests

- [x] A state delta applied to its base equals the snapshot.
- [x] A base mismatch reads a snapshot.
- [x] A remount still reads state whole.

## Invariants to keep

- Live events stay incremental hints over authoritative snapshots. A missed event stays detectable (a revision gap, a token mismatch or a reconcile frame) and falls back to a full read.
- Older clients, older backends and older nodes keep working: a new field or answer form is negotiated or ignored when unknown. Follow [version-compatibility.md](../../docs/architecture/version-compatibility.md#domain-contracts) for any command or contract change.
- A remounted view takes its authority from a fresh state snapshot (the recorded rule in `useNativeAgentSession.ts`).

## Decisions

1. **Whether to build it at all.**
   - **Measure first and build only above 1 KB compressed (recommended)**. Pros: no protocol for nothing. Cons: a possible no-op ticket.
   - Build it regardless. Pros: consistent with transcript deltas. Cons: work with no shown saving.

## Done when

- [x] The measurement is in Notes, and either the delta exists with its saving or the ticket is dropped with the figure.

## Validation

`mise run format:check`, `mise run lint`, `mise run typecheck`, and the owning tests through `mise run test:files`. No scenario suite applies. Review preparation runs `mise run test` once against the committed branch. Follow [Choosing validation for a change](../../docs/development/testing-guide.md#choosing-validation-for-a-change).

## Needs live evidence or user approval

- Nothing beyond the tests above.

## Notes

2026-12-12, build pipeline f1bdd9fd.

**Drift.** The cited sites hold: state answers are still snapshot or
`unchanged` only (`NativeAgentSessionStateUpdate`, now
`packages/protocol/src/native-agent.ts:3070`), and the remount rule that the
first state read after a remount is whole is now
`apps/web/src/hooks/useNativeAgentSession.ts:3041-3046`.

**Measurement (decision 1: measure first).** On the push acceptance fixture
(the real `NativeAgentService` and `HttpBridgeProvider` against the fake Claude
bridge) a state snapshot is 2,792 to 2,798 B of JSON and 1,234 to 1,241 B
gzip, so above the 1 KB compressed bar; the build went ahead. Its fields by
size: composer 838 B, capabilities 610 B, composer controls 421 B, policy
324 B, identity 241 B, the rest under 100 B each. Between consecutive
snapshots in that run only `contextUsage.usedTokens` changed. In the fixture's
run the state moves on the mount and on each announced change (two in the
short scenario); the report's "four of 40 streaming rounds" was not
re-measured on a live session.

**What was built.** In the lean live-update form of
[2006](2006-lean-live-update-envelope.md), a state snapshot whose base the
backend still holds becomes `{ status: "delta", lean, token, set, unset }`
over top-level fields (`leanNativeAgentStateDelta`). The backend keeps the
current state view and up to three earlier ones per key (a push observer's
read usually moves the cache first), and answers whole when the identity
moved, the delta is not smaller, or the request was not lean. The renderer
keeps the state view it last applied whole with its token, asks for lean
parts only while it holds it for the token it sends, and rebuilds the
snapshot from it; a rebuilt view that fails the whole-form validator is read
on its own. A remount holds no state view, so its first state read stays
whole (the recorded rule is unchanged).

**Result.** Push fixture, announced one-field state change: 3,903 B to 974 B
per read (socket bytes, both directions). Tests:
`packages/protocol/src/native-agent-lean-update.test.ts` ("lean state deltas
(2010)": delta applied to its base equals the snapshot over three changes; an
unnamed base or another identity stays a snapshot; no held view reads on its
own), `apps/backend/tests/push-acceptance-lean.test.ts` (the announced phase,
every change still seen), `useNativeAgentSession.lean-live.test.tsx` (a lean
state delta applies without a state read; a remount's first state read has no
token and its first rounds are not lean).
