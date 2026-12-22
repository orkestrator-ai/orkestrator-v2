---
id: 2029
title: "Pull requests: finished environments stop costing one `gh` call each"
phase: 2
plan: "X-4"
status: done
depends_on: []
blocked_by: ""
owner: ""
branch: "network-bytes-fixes-fef058474588-r1"
pr: "pull request from branch network-bytes-fixes-fef058474588-r1 (opened by the build pipeline)"
updated: 2026-12-12
---

# 2029 · Pull requests: finished environments stop costing one `gh` call each

- **Report:** [X. GitHub, git and npm](../../docs/reports/2026-12-11-network-bytes-review.md#x-github-git-and-npm) (X-4)
- **Depends on:** none
- **Batch:** backend polls and caches, with [2033](2033-change-evidence-pulled-when-it-moves.md), [2034](2034-idle-backoff-for-every-observed-bridge.md), [2035](2035-discovery-reads-follow-command-revision.md), [2036](2036-tools-list-cached-per-scope.md). See the [index](0000-index.md#batches).
- **Size:** M
- **Area:** `apps/backend/src/core/git/pr-monitor-policy.ts`, `apps/backend/src/core/commands/pr-monitor-batch.ts`. Read first: [github-pull-requests.md](../../docs/architecture/github-pull-requests.md), [recurring-work.md](../../docs/architecture/recurring-work.md), [github-cli.md](../../docs/architecture/github-cli.md).

## Goal

Merged and closed environments are rechecked in one query per host, or less often as they age.

## Finding covered

| ID | What | Where | Size | Evidence |
| --- | --- | --- | --- | --- |
| X-4 | One `gh pr list` every 5 min for each merged or closed environment, for as long as it exists. | `apps/backend/src/core/git/pr-monitor-policy.ts:106` | About 2.6 MB a day each with the TLS handshake (estimate) | reported; the interval is marked a trial value |

Evidence labels are the report's: *checked* means the code path was re-read for the report, *reported* means it rests on one sub-review. Sizes are *measured*, *computed* or *estimate* as stated.

## Work

- [x] Re-open each cited site on the current tree and record drift in Notes.
- [x] Count terminal-state environments and their discovery calls per hour on a fixture profile.
- [x] Fold terminal-state discovery into the existing batched query, one per host.
- [x] Lengthen the interval with the time since the pull request closed, up to a stated cap.
- [x] Update the cadence row in `recurring-work.md`.

## Tests

- [x] Ten merged environments on one host cause one query per interval.
- [x] A reopened pull request is noticed within the capped interval.
- [x] An explicit refresh is never slowed.

## Invariants to keep

- A user-requested refresh reads at once.
- Rate-limit and authentication failures are reported as today, not hidden by batching.

## Decisions

1. **Batch, back off, or both.**
   - **Both (recommended)**. Pros: request count stops growing with the number of old environments. Cons: two rules to explain in the cadence table.
   - Back off only. Pros: smallest change. Cons: still one process and handshake per environment.

## Done when

- [x] Discovery calls per hour for the fixture are in Notes, before and after.

## Validation

`mise run format:check`, `mise run lint`, `mise run typecheck`, and the owning tests through `mise run test:files`. No scenario suite applies. Review preparation runs `mise run test` once against the committed branch. Follow [Choosing validation for a change](../../docs/development/testing-guide.md#choosing-validation-for-a-change).

## Needs live evidence or user approval

- Real GitHub rate-limit behaviour is not exercised by fixtures.

## Notes

2026-12-12, branch `network-bytes-fixes-fef058474588-r1`.

**Drift.** `terminalDiscoveryIntervalMs: 5 * 60_000` is at `pr-monitor-policy.ts:106` as cited, still marked a trial value. Terminal discovery is `gh pr list --head <branch> --state all --limit 30` per environment (`commands/pr-monitor.ts`, `getPrMonitorDetectionRequest`), run in the worktree for a local environment and through `docker exec` for a container. The open pull request batch (`pr-monitor-batch.ts`) reads by URL only, so it could not answer a branch listing; it is left unchanged. Only container groups had a shared phase (`batchScheduleGroup`).

**Measurement.** Ten merged local environments on one host, driven through the real `PrMonitorService` (timers, admission, lifecycle) with the deterministic harness in `apps/backend/tests/pr-monitor-test-harness.ts` and a counting `gh` stub behind the real batch reader. A `dev:test` fixture profile has no GitHub pull requests to finish, so the count comes from the harness rather than a live profile.

| Hour after the merge | Before: `gh pr list` processes | After: batched queries | After: discoveries answered |
| --- | --- | --- | --- |
| 1 | 120 | 21 (12 rounds, plus the first round that registers each member) | 120 |
| 2 | 120 | 6 | 60 |
| 3 | 120 | 3 | 30 |
| 4 | 120 | 2 | 20 |
| 5 and later | 120 | 1 or 2 (every 40 min) | 10 or 20 |

Before, each of those 120 calls was its own `gh` process and TLS handshake; after, one query per round answers all ten.

**Change.**
- Backoff: `terminalDiscoveryInterval(age)` doubles the 5 min period for each `terminalDiscoveryBackoffStepMs` (1 h) since the monitor first scheduled the entry as `terminal-discovery`, capped at `terminalDiscoveryMaxIntervalMs` (40 min; 5 × 2³, so every period lands on the 5 min grid). The age lives on the entry (`terminalSince`) and resets when the PR leaves terminal discovery; a backend restart starts it again at 5 min.
- Batching: `terminalDiscoveryScheduleGroup` (the runtime passes `prMonitorCooldownScope`, `local-gh:<host>`) puts every grouped terminal entry on one grid per host (`alignedDelay`, `groupPhase`), without per-entry jitter. `detectEnvironmentPullRequest` gains `branchBatch`: a background (not fresh) discovery of a local environment whose stored PR is merged or closed asks `PrBranchDiscoveryBatchReader` (`commands/pr-branch-discovery-batch.ts`) for the branch's listing in `gh pr list --json` shape, read with an aliased `repository.pullRequests(headRefName:, states: [OPEN, CLOSED, MERGED], first: 30, orderBy: CREATED_AT DESC)` query on the checkout's unambiguous GitHub repository. Members ride along only when their own deadline is within the reading window and they have neither a fresh reading nor an in-flight query. A cached reading up to 60 s old answers the rest of the tick. Anything the batch cannot answer returns null and the old `gh pr list` runs. Rate limits and timeouts are rethrown, so the monitor's cooldowns apply as today. Bounds: 16 groups, 64 members per group, 25 branches per query, a 2 h member TTL.
- The existing open-PR phase alignment now uses the same `alignedDelay`/`groupPhase` helpers (same arithmetic).

**Not batched.** Container environments: their `gh` runs with the container's own credential, which cannot be proven equal across containers, so each keeps its own discovery (now at the lengthening period). The first round after a restart is not batched either: the reader learns its members from their first reads.

**Size note.** `apps/backend/src/core/git/pr-monitor.ts` was already 2,099 lines; this adds 21. Splitting it is outside this ticket.

**Decision 1** (batch, back off, or both): both, as recommended.
