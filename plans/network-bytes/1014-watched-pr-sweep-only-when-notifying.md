---
id: 1014
title: "GitHub: the watched pull request sweep reads only when someone is notified"
phase: 1
plan: "X-3"
status: not-started
depends_on: []
blocked_by: ""
owner: ""
branch: ""
pr: ""
updated: 2026-12-11
---

# 1014 · GitHub: the watched pull request sweep reads only when someone is notified

- **Report:** [X. GitHub, git and npm](../../docs/reports/2026-12-11-network-bytes-review.md#x-github-git-and-npm) (X-3)
- **Depends on:** none
- **Batch:** small backend fixes, with [1002](1002-node-summary-rows-without-opening-prompts.md), [1005](1005-pr-batch-contexts-only-when-due.md), [1006](1006-background-fetch-without-tags.md), [1007](1007-lean-tool-schemas.md), [1008](1008-lean-environment-naming-run.md), [1009](1009-conditional-small-outbound-reads.md), [1013](1013-identity-for-host-bridges.md). See the [index](0000-index.md#batches).
- **Size:** S
- **Area:** `apps/backend/src/core/coordinator/pr-watches.ts`. Read first: [coordinator.md](../../docs/architecture/coordinator.md) (GitHub).

## Goal

A watch with notices off costs no GitHub requests, and a large watch list keeps its conditional requests.

## Finding covered

| ID | What | Where | Size | Evidence |
| --- | --- | --- | --- | --- |
| X-3 | Four REST reads per watched pull request every 2 min; `notify` gates delivery only, not the read. The 200-entry ETag cache evicts above about 50 watched pull requests, turning `304`s into full bodies. | `apps/backend/src/core/coordinator/pr-watches.ts:61-63`, `:339`, `:346-347`, `:412` | Four requests per watch per 2 min; full bodies once the cache evicts | reported |

Evidence labels are the report's: *checked* means the code path was re-read for the report, *reported* means it rests on one sub-review. Sizes are *measured*, *computed* or *estimate* as stated.

## Work

- [ ] Re-open each cited site on the current tree and record drift in Notes.
- [ ] Skip the sweep for a watch whose notices are off, and read once when they are turned on.
- [ ] Size the ETag cache to the watch count (four entries per watch) within a byte bound.

## Tests

- [ ] A watch with notices off issues no request across three sweep intervals.
- [ ] Sixty watched pull requests still revalidate with `If-None-Match`.

## Invariants to keep

- Every new cache, buffer, list and queue has a byte bound and a count bound.
- A watch that notifies still reports a change within the interval it does today.

## Decisions

1. **A quiet backoff for watches that notify but never change.**
   - **Not in this ticket (recommended)**. Pros: keeps the change plain. Cons: an idle watch still costs four `304`s per 2 min.
   - Back off unchanged watches. Pros: fewer requests. Cons: a slower first notice after a long quiet spell; needs a budget.

## Done when

- [ ] No GitHub request is made for a watch nobody is notified about.

## Validation

`mise run format:check`, `mise run lint`, `mise run typecheck`, and the owning tests through `mise run test:files`. No scenario suite applies. Review preparation runs `mise run test` once against the committed branch. Follow `AGENTS.md`, "Choosing validation for a change".

## Needs live evidence or user approval

- Nothing beyond the tests above.

## Notes

None yet.
