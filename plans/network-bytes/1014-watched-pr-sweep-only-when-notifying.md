---
id: 1014
title: "GitHub: the watched pull request sweep reads only when someone is notified"
phase: 1
plan: "X-3"
status: done
depends_on: []
blocked_by: ""
owner: ""
branch: "network-bytes-fixes-fef058474588-r1"
pr: "pull request from branch network-bytes-fixes-fef058474588-r1 (opened by the build pipeline)"
updated: 2026-12-12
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

- [x] Re-open each cited site on the current tree and record drift in Notes.
- [x] Skip the sweep for a watch whose notices are off, and read once when they are turned on.
- [x] Size the ETag cache to the watch count (four entries per watch) within a byte bound.

## Tests

- [x] A watch with notices off issues no request across three sweep intervals.
- [x] Sixty watched pull requests still revalidate with `If-None-Match`.

## Invariants to keep

- Every new cache, buffer, list and queue has a byte bound and a count bound.
- A watch that notifies still reports a change within the interval it does today.

## Decisions

1. **A quiet backoff for watches that notify but never change.**
   - **Not in this ticket (recommended)**. Pros: keeps the change plain. Cons: an idle watch still costs four `304`s per 2 min.
   - Back off unchanged watches. Pros: fewer requests. Cons: a slower first notice after a long quiet spell; needs a budget.

## Done when

- [x] No GitHub request is made for a watch nobody is notified about.

## Validation

`mise run format:check`, `mise run lint`, `mise run typecheck`, and the owning tests through `mise run test:files`. No scenario suite applies. Review preparation runs `mise run test` once against the committed branch. Follow [Choosing validation for a change](../../docs/development/testing-guide.md#choosing-validation-for-a-change).

## Needs live evidence or user approval

- Nothing beyond the tests above.

## Notes

2026-12-12, branch `network-bytes-fixes-fef058474588-r1`.

**Drift.** The cited sites matched `main` at `69d101351`: the interval and per-sweep constants at `pr-watches.ts:61-63`, the due scan and token read at `:339-347`, and `notify` gating only delivery inside `observe`. "Notices off" is not a per-watch setting: it is the global `agentMessaging` (`enabled: false`, or `coordinatorStatusWakes: "off"`, shown as *Finished work only*), so the sweep, not each watch, is what stops. The 200-entry cache is the shared conditional cache in `apps/backend/src/core/git/github-pull-requests.ts` (`DEFAULT_CONDITIONAL_CACHE_LIMITS`), which every REST pull request reader shares; at four entries per reading (pull request, check runs, commit status, reviews) the sweep alone outgrew it at 50 watches.

**Change.**
- `sweepOnce` reads the messaging settings first and returns before listing watches or resolving a token when notices are off, so a quiet sweep makes no GitHub request.
- It remembers in memory when notices went off. When they come back, each watch last read at or before that moment is read once as a fresh baseline: the stored reading is up to the whole quiet spell old, and the old sweep recorded changes in that spell silently, so they stay silent. Those watches are due at once, since their `checkedAt` did not move. A restart during the quiet spell loses that memory; its first sweep then compares against the old reading but, as before, starts no conversation for it.
- The sweep has its own conditional cache (`createGitHubConditionalCache`, now `ResizableGitHubConditionalCache` with `setMaxEntries`). Each sweep sizes it to four entries per watch, at least 32 and at most 2,000 (the store keeps 100 watches per project), with a 16 MiB byte bound and the existing 1 MiB per-entry bound. The shared cache's limits are unchanged.

**Tests.** `pr-watches.test.ts`: disabled messaging reads nothing across three intervals; status updates `off` issue no request across three sweep intervals; turning them back on reads once at once as a baseline (no notice for the quiet-spell change), then reports the next change. The two tests that pinned "records readings while off" were replaced by these. New `pr-watches-cache.test.ts`: 60 watches through the real `getGitHubPullRequestStatus` on a stub `fetch` (each pull request with its own head commit); the second round sends `If-None-Match` on all 240 requests. With the cache capped at 200 the same test fails. A unit test covers `setMaxEntries` eviction and the byte bound.

**Decision 1** (quiet backoff for unchanged watches): not in this ticket, as recommended.
