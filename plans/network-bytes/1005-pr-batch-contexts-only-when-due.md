---
id: 1005
title: "GitHub: the pull request batch asks for check contexts only when a rollup is due"
phase: 1
plan: "X-1"
status: not-started
depends_on: []
blocked_by: ""
owner: ""
branch: ""
pr: ""
updated: 2026-12-11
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

- [ ] Re-open each cited site on the current tree and record drift in Notes.
- [ ] Build the query with two fragments: full contexts for members due a rollup, `statusCheckRollup { state }` for the rest.
- [ ] Keep fresh reads (an explicit refresh) carrying only their requester.

## Tests

- [ ] A batch with one due member and nine others asks for contexts once.
- [ ] A member's rollup is still read at least once per rollup interval, and an explicit refresh reads it at once.

## Invariants to keep

- Rate-limit cooldowns and the quiet-PR backoff are unchanged.
- A pull request's check state shown to the user is never older than it is today.

## Decisions

1. **How to cut the contexts.**
   - **Two fragments chosen per member (recommended)**. Pros: no member loses data it uses. Cons: the query text varies per round.
   - A smaller `first:` for everyone. Pros: one fragment. Cons: truncates pull requests with many checks.

## Done when

- [ ] A round with no member due a rollup selects no contexts.

## Validation

`mise run format:check`, `mise run lint`, `mise run typecheck`, and the owning tests through `mise run test:files`. No scenario suite applies. Review preparation runs `mise run test` once against the committed branch. Follow `AGENTS.md`, "Choosing validation for a change".

## Needs live evidence or user approval

- Response sizes against github.com were not measured; a check with a real account is the user's to run or approve.

## Notes

None yet.
