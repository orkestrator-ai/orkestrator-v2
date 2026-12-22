---
id: 1005
title: "GitHub: the pull request batch asks for check contexts only when a rollup is due"
phase: 1
plan: "X-1"
status: done
depends_on: []
blocked_by: ""
owner: ""
branch: "network-bytes-fixes-fef058474588-r1"
pr: "pull request from branch network-bytes-fixes-fef058474588-r1 (opened by the build pipeline)"
updated: 2026-12-12
---

# 1005 · GitHub: the pull request batch asks for check contexts only when a rollup is due

- **Report:** [X. GitHub, git and npm](../../docs/reports/2026-12-11-network-bytes-review.md#x-github-git-and-npm) (X-1)
- **Depends on:** none
- **Batch:** small backend fixes, with [1002](1002-node-summary-rows-without-opening-prompts.md), [1006](1006-background-fetch-without-tags.md), [1007](1007-lean-tool-schemas.md), [1008](1008-lean-environment-naming-run.md), [1009](1009-conditional-small-outbound-reads.md), [1013](1013-identity-for-host-bridges.md), [1014](1014-watched-pr-sweep-only-when-notifying.md). See the [index](0000-index.md#batches).
- **Size:** S
- **Area:** `apps/backend/src/core/commands/pr-monitor-batch.ts`. Read first: [github-pull-requests.md](../../docs/architecture/github-pull-requests.md).

## Goal

The 20 s pull request batch stops downloading up to 100 check contexts per pull request on queries that will not use them.

## Finding covered

| ID | What | Where | Size | Evidence |
| --- | --- | --- | --- | --- |
| X-1 | The fragment always selects `contexts(first: 100)` for every pull request, every 20 s for up to 25 pull requests, while the rollup is consumed at most once per 60 s. | `apps/backend/src/core/commands/pr-monitor-batch.ts:129-141` | About 45 KB per query for 10 pull requests with 30 checks each (estimate) | checked for the query |

Evidence labels are the report's: *checked* means the code path was re-read for the report, *reported* means it rests on one sub-review. Sizes are *measured*, *computed* or *estimate* as stated.

## Work

- [x] Re-open each cited site on the current tree and record drift in Notes.
- [x] Build the query with two fragments: full contexts for members due a rollup, `statusCheckRollup { state }` for the rest.
- [x] Keep fresh reads (an explicit refresh) carrying only their requester.

## Tests

- [x] A batch with one due member and nine others asks for contexts once.
- [x] A member's rollup is still read at least once per rollup interval, and an explicit refresh reads it at once.

## Invariants to keep

- Rate-limit cooldowns and the quiet-PR backoff are unchanged.
- A pull request's check state shown to the user is never older than it is today.

## Decisions

1. **How to cut the contexts.**
   - **Two fragments chosen per member (recommended)**. Pros: no member loses data it uses. Cons: the query text varies per round.
   - A smaller `first:` for everyone. Pros: one fragment. Cons: truncates pull requests with many checks.

## Done when

- [x] A round with no member due a rollup selects no contexts.

## Validation

`mise run format:check`, `mise run lint`, `mise run typecheck`, and the owning tests through `mise run test:files`. No scenario suite applies. Review preparation runs `mise run test` once against the committed branch. Follow [Choosing validation for a change](../../docs/development/testing-guide.md#choosing-validation-for-a-change).

## Needs live evidence or user approval

- Response sizes against github.com were not measured; a check with a real account is the user's to run or approve.

## Notes

- **2026-12-12, drift.** The fragment had moved to `pr-monitor-batch.ts:112-139` (`PULL_REQUEST_FRAGMENT`, still `contexts(first: 100)` for every alias). The callers that consume the rollup are `commands/pr-monitor.ts` (`detectEnvironmentPullRequest` for local and container PRs, through `containerPrBatchReading`); the monitor asks for a rollup at most once per `PR_CHECK_SUMMARY_REFRESH_INTERVAL_MS` (60 s) unless a wake or refresh forces it (`git/pr-monitor.ts`, `includeCheckSummary`). No other code reads `PrBatchReading.rollup`.
- **What changed.** `read()` takes `rollup`. The query uses two fragments: `pr` (the pull request fields only) and `prc` (`...pr` plus the head's contexts). `prc` is defined only when some alias uses it, because GraphQL refuses an unused fragment. A member's contexts are selected when it is the requester and asked for a rollup, or when it has asked for one before and its last contexts reading is at least `PR_BATCH_ROLLUP_DUE_MS` (60 s less the 10 s a shared reading stays usable) old, so its next rollup-due poll finds them in the shared reading. A cached or in-flight reading that did not select a member's contexts never answers a rollup request (`rollupRead`). A lean reading leaves the check fingerprint alone, so it never announces a check change it did not read.
- **Lean fragment.** The ticket suggested `statusCheckRollup { state }` for the other members; nothing reads that field, so the lean fragment omits `commits` entirely.
- **Fresh reads.** Read as "a fresh read forces contexts for its requester only": other members ride along with theirs only when due, as in any round. A fresh read still skips cached and in-flight readings and reads at once.
- **Tests.** `commands/pr-monitor-batch.test.ts`: "a round with no member due a rollup selects no contexts", "a batch with one due member and nine others asks for contexts once", "a reading without contexts never answers a rollup request", "a member's rollup rides along once per rollup interval, and a fresh read reads it at once", "a lean reading does not announce a check change it never read", and the pin of `PR_BATCH_ROLLUP_DUE_MS` against the monitor's interval. Existing boundary tests now register members with their rollup asks and advance a rollup interval (`git/pr-monitor-container-batch.test.ts`, `rollupRound`).
- **Doc.** `docs/architecture/github-pull-requests.md` ("When GitHub rate-limits the monitor") describes the rule.
- **Not measured.** Response sizes against github.com; that needs a real account and stays under *Needs live evidence or user approval*.
