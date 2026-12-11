---
id: 2029
title: "Pull requests: finished environments stop costing one `gh` call each"
phase: 2
plan: "X-4"
status: not-started
depends_on: []
blocked_by: ""
owner: ""
branch: ""
pr: ""
updated: 2026-12-11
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

- [ ] Re-open each cited site on the current tree and record drift in Notes.
- [ ] Count terminal-state environments and their discovery calls per hour on a fixture profile.
- [ ] Fold terminal-state discovery into the existing batched query, one per host.
- [ ] Lengthen the interval with the time since the pull request closed, up to a stated cap.
- [ ] Update the cadence row in `recurring-work.md`.

## Tests

- [ ] Ten merged environments on one host cause one query per interval.
- [ ] A reopened pull request is noticed within the capped interval.
- [ ] An explicit refresh is never slowed.

## Invariants to keep

- A user-requested refresh reads at once.
- Rate-limit and authentication failures are reported as today, not hidden by batching.

## Decisions

1. **Batch, back off, or both.**
   - **Both (recommended)**. Pros: request count stops growing with the number of old environments. Cons: two rules to explain in the cadence table.
   - Back off only. Pros: smallest change. Cons: still one process and handshake per environment.

## Done when

- [ ] Discovery calls per hour for the fixture are in Notes, before and after.

## Validation

`mise run format:check`, `mise run lint`, `mise run typecheck`, and the owning tests through `mise run test:files`. No scenario suite applies. Review preparation runs `mise run test` once against the committed branch. Follow `AGENTS.md`, "Choosing validation for a change".

## Needs live evidence or user approval

- Real GitHub rate-limit behaviour is not exercised by fixtures.

## Notes

None yet.
