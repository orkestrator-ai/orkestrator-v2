---
id: 2033
title: "Bridges: pull change evidence only when its cursor moved"
phase: 2
plan: "B-1"
status: not-started
depends_on: []
blocked_by: ""
owner: ""
branch: ""
pr: ""
updated: 2026-12-11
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

- [ ] Re-open each cited site on the current tree and record drift in Notes.
- [ ] Carry the evidence spool's epoch and cursor in the activity answer, single and batch.
- [ ] Pull evidence only when either differs from what the backend holds.
- [ ] Treat an older bridge whose answer lacks the fields as today: always pull.

## Tests

- [ ] An idle session causes no evidence request.
- [ ] New evidence is pulled on the next sweep.
- [ ] A bridge restart (new epoch) causes a pull.

## Invariants to keep

- The activity route stays a no-touch read: no liveness refresh, no hydration, no re-attach.
- An unknown session is still answered in band, never 404.
- Older clients, older backends and older nodes keep working: a new field or answer form is negotiated or ignored when unknown. Follow [version-compatibility.md](../../docs/architecture/version-compatibility.md#domain-contracts) for any command or contract change.

## Decisions

No material decisions: the change has one sensible form.

## Done when

- [ ] Bridge requests per sweep for an idle session halve, shown by a test count.

## Validation

`mise run format:check`, `mise run lint`, `mise run typecheck`, and the owning tests through `mise run test:files`. No scenario suite applies. Review preparation runs `mise run test` once against the committed branch. Follow `AGENTS.md`, "Choosing validation for a change".

## Needs live evidence or user approval

- Nothing beyond the tests above.

## Notes

None yet.
