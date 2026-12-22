---
id: 2033
title: "Bridges: pull change evidence only when its cursor moved"
phase: 2
plan: "B-1"
status: done
depends_on: []
blocked_by: ""
owner: ""
branch: "network-bytes-fixes-fef058474588-r1"
pr: "pull request from branch network-bytes-fixes-fef058474588-r1 (opened by the build pipeline)"
updated: 2026-12-12
---

# 2033 · Bridges: pull change evidence only when its cursor moved

- **Report:** [B. Backend to bridge](../../docs/reports/2026-12-11-network-bytes-review.md#b-backend-to-bridge) (B-1)
- **Depends on:** none
- **Batch:** backend polls and caches, with [2029](2029-terminal-pr-discovery-batched.md), [2034](2034-idle-backoff-for-every-observed-bridge.md), [2035](2035-discovery-reads-follow-command-revision.md), [2036](2036-tools-list-cached-per-scope.md). See the [index](0000-index.md#batches).
- **Size:** S
- **Area:** `apps/backend/src/core/native-agent/launch-activity-reconciler.ts`, `apps/backend/src/core/http-bridge/change-evidence.ts`, each bridge's activity route. Read first: [bridges/AGENTS.md](../../bridges/AGENTS.md), [change-tracking.md](../../docs/architecture/change-tracking.md).

## Goal

The activity sweep makes one request per session, not two.

## Finding covered

| ID | What | Where | Size | Evidence |
| --- | --- | --- | --- | --- |
| B-1 | Each activity sweep read is followed by a `GET /change-evidence` that normally returns an empty page. | `apps/backend/src/core/native-agent/launch-activity-reconciler.ts:1122`; `apps/backend/src/core/http-bridge/change-evidence.ts:52-60` | Loopback only: a request count, not network bytes | reported |

Evidence labels are the report's: *checked* means the code path was re-read for the report, *reported* means it rests on one sub-review. Sizes are *measured*, *computed* or *estimate* as stated.

## Work

- [x] Re-open each cited site on the current tree and record drift in Notes.
- [x] Carry the evidence spool's epoch and cursor in the activity answer, single and batch.
- [x] Pull evidence only when either differs from what the backend holds.
- [x] Treat an older bridge whose answer lacks the fields as today: always pull.

## Tests

- [x] An idle session causes no evidence request.
- [x] New evidence is pulled on the next sweep.
- [x] A bridge restart (new epoch) causes a pull.

## Invariants to keep

- The activity route stays a no-touch read: no liveness refresh, no hydration, no re-attach.
- An unknown session is still answered in band, never 404.
- Older clients, older backends and older nodes keep working: a new field or answer form is negotiated or ignored when unknown. Follow [version-compatibility.md](../../docs/architecture/version-compatibility.md#domain-contracts) for any command or contract change.

## Decisions

No material decisions: the change has one sensible form.

## Done when

- [x] Bridge requests per sweep for an idle session halve, shown by a test count.

## Validation

`mise run format:check`, `mise run lint`, `mise run typecheck`, and the owning tests through `mise run test:files`. No scenario suite applies. Review preparation runs `mise run test` once against the committed branch. Follow [Choosing validation for a change](../../docs/development/testing-guide.md#choosing-validation-for-a-change).

## Needs live evidence or user approval

- Nothing beyond the tests above.

## Notes

Re-opened 2026-12-12 against branch `network-bytes-fixes-fef058474588-r1` (on top of 2029).

**Drift.** Both cited sites hold. The pull is started from `launch-activity-reconciler.ts:1122` (`noteProviderObserved` after `readActivityGroup`), and `http-bridge/change-evidence.ts:52-60` is the `GET /change-evidence` read. The pull itself is `ChangeTrackingService.pullEvidence` → `pullNow` (`change-tracking/service.ts`). Since #2131 an empty read no longer repeats its acknowledgment, so an idle sweep was two bridge requests (activity, empty evidence page), not three.

**What changed.**
- Protocol: `SessionActivityObservation.changeEvidence?: { epoch, cursor, gap? }` with a lenient `parseChangeEvidencePosition` (a malformed value drops the field, never the observation); `ChangeEvidenceSpool.position()` (epoch, last assigned sequence, pending gap) and `changeEvidencePositionField`, which never fails the activity read.
- Bridges: the one shared activity read of Claude, Codex, Cursor, Pi and ACP (Grok) adds the field, so the single and batch routes still answer from the same function. The read stays no-touch (it reads the process spool only) and an unknown session is still answered `missing` in band.
- Backend: the single-route and batch parsers carry the field into `ProviderActivityObservation`; the reconciler passes the position the group's answers agree on (`EvidencePositionAgreement`) to `noteProviderObserved`; `pullEvidence` skips the read while the ledger cursor is that epoch and cursor, its acknowledgment was accepted in this process, no acknowledgment is pending and no gap waits (`holdsEvidencePosition`). Missing, malformed or disagreeing positions pull as before.

**Measurement (test count).** `service-evidence-position.test.ts`, "bridge requests per idle sweep halve": 20 idle sweeps after settling cost 2 bridge requests each without the position and 1 with it. Reverting the skip makes 5 of its 7 tests fail.

**Tests.** New `change-tracking/service-evidence-position.test.ts` (idle → no evidence request; new evidence pulled next sweep; restart with a new epoch pulls; older bridge reads every sweep; an unsettled acknowledgment is retried; a pending gap pulls). Reconciler wiring in `service-activity-batch.test.ts` (batch and single routes); parsers in `http-bridge/activity-batch.test.ts`, `session-activity-batch.test.ts`, `evidence-spool.test.ts`; group agreement in `activity-reads.test.ts`. Bridge tests that compared whole activity answers now expect the field. The shared conformance scenario checks it parses when present.

**Decision.** The position rides on each observation, including every entry of a batch, rather than once per batch response, so the single and batch routes keep answering from one read function and an older backend ignores it as an unknown field. A batch of 64 sessions repeats about 70 bytes per entry on loopback; the saved read is an empty page with the capability list.
