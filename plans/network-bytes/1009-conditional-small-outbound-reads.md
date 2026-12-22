---
id: 1009
title: "Outbound: conditional update, range and dependency reads"
phase: 1
plan: "X-6"
status: done
depends_on: []
blocked_by: ""
owner: ""
branch: "network-bytes-fixes-fef058474588-r1"
pr: "pull request from branch network-bytes-fixes-fef058474588-r1 (opened by the build pipeline)"
updated: 2026-12-12
---

# 1009 · Outbound: conditional update, range and dependency reads

- **Report:** [X. GitHub, git and npm](../../docs/reports/2026-12-11-network-bytes-review.md#x-github-git-and-npm) (X-6)
- **Depends on:** none
- **Batch:** small backend fixes, with [1002](1002-node-summary-rows-without-opening-prompts.md), [1005](1005-pr-batch-contexts-only-when-due.md), [1006](1006-background-fetch-without-tags.md), [1007](1007-lean-tool-schemas.md), [1008](1008-lean-environment-naming-run.md), [1013](1013-identity-for-host-bridges.md), [1014](1014-watched-pr-sweep-only-when-notifying.md). See the [index](0000-index.md#batches).
- **Size:** S
- **Area:** `apps/backend/src/host-standalone-updater.ts`, `apps/backend/src/core/git/github-ranges-cache.ts`, `packages/protocol/src/node/standalone-service.ts`. Read first: [host-updates.md](../../docs/architecture/host-updates.md).

## Goal

Three small periodic downloads stop fetching what has not changed.

## Finding covered

| ID | What | Where | Size | Evidence |
| --- | --- | --- | --- | --- |
| X-6 | The standalone update check fetches the whole abbreviated packument every 6 h for its dist-tags; `api.github.com/meta` refreshes hourly with no validator though the consumer accepts a copy up to 24 h old; a standalone update downloads its dependency closure twice. | `apps/backend/src/host-standalone-updater.ts:93-96`; `apps/backend/src/core/git/github-ranges-cache.ts:51`; `packages/protocol/src/node/standalone-service.ts:368-421` | Small each; sizes not measured | reported |

Evidence labels are the report's: *checked* means the code path was re-read for the report, *reported* means it rests on one sub-review. Sizes are *measured*, *computed* or *estimate* as stated.

## Work

- [x] Re-open each cited site on the current tree and record drift in Notes.
- [x] Read dist-tags from the registry's dist-tags endpoint, or send `If-None-Match` with the packument's `ETag`.
- [x] Send `If-None-Match` on the GitHub ranges refresh and keep the cached copy on a `304`.
- [x] Find why a standalone update fetches its closure twice and reuse the first download.

## Tests

- [x] An unchanged packument or ranges document answers `304` and the cached value is kept, against a local stub server.
- [x] A standalone update against a stub registry downloads each package once.

## Invariants to keep

- The firewall still fails closed when no ranges copy under a week old exists.
- No request carries more identifying data than today.

## Decisions

1. **The ranges refresh cadence.**
   - **Keep hourly, make it conditional (recommended)**. Pros: freshness unchanged. Cons: one request an hour remains.
   - Refresh every 6 h. Pros: fewer requests. Cons: narrows the margin before the 24 h limit.

## Done when

- [x] Each of the three reads is conditional or single, shown against stub servers.

## Validation

`mise run format:check`, `mise run lint`, `mise run typecheck`, and the owning tests through `mise run test:files`. No scenario suite applies. Review preparation runs `mise run test` once against the committed branch. Follow [Choosing validation for a change](../../docs/development/testing-guide.md#choosing-validation-for-a-change).

## Needs live evidence or user approval

- Nothing beyond the tests above.

## Notes

- **2026-12-12, drift.** Sites as cited: `latestVersion` in `apps/backend/src/host-standalone-updater.ts` fetched `${registry}/orkestrator` (abbreviated packument) for its `dist-tags`; `refreshGithubRangesSeed` in `apps/backend/src/core/git/github-ranges-cache.ts` fetched `api.github.com/meta` with no validator; `installRelease` in `packages/protocol/src/node/standalone-service.ts` ran two `bun install`s, each with its own fresh cache. All three findings hold.
- **Dist-tags.** The check now reads `${registry}/-/package/orkestrator/dist-tags`, which answers with the tag map alone (the route `npm dist-tag ls` uses), so no packument is fetched and no `ETag` state is needed. The checklist's "unchanged packument answers 304" therefore has no packument to apply to; the new test shows only that route is requested.
- **Ranges.** The refresh sends `If-None-Match` with the last answer's `ETag` when a seed exists, and on a `304` rewrites the same ranges with the current time (the seed's age is what the firewall checks). The validator lives in memory (at most 16 entries, `ETag` at most 512 characters); a restarted backend's first refresh is unconditional. The hourly cadence is unchanged, as recommended. The failure, fallback and week-old fail-closed rules are untouched.
- **Why the closure came twice.** The fetch install resolves the release's dependencies afresh to get the package (and the lockfile inside it), and the frozen install then downloads the closure again from a fresh cache, because Bun does not re-check a cached tarball against a lockfile (`rejects a wrong hash even when fetch caches the locked version` guards exactly that). Now the frozen install reuses the fetch's cache only when every resolution both lockfiles share has the same integrity hash (`lockfileCacheReusable`); every cached tarball was checked against that hash on download, so it is the tarball the published lockfile names. Any unreadable lockfile or non-registry entry falls back to a fresh cache. The fetch install drops `--production` (its root has no devDependencies, so nothing installed changes) because `--production` stops Bun writing the lockfile the comparison needs.
- **Tests.** `packages/protocol/src/node/standalone-service-install.test.ts`: against the loopback registry each tarball is requested once (`mid` was requested twice before), and the existing wrong-hash, out-of-step and missing-lockfile refusals still hold. `apps/backend/src/core/git/github-ranges-cache.test.ts` (new): a loopback stub answers `304` to the stored `ETag`, the seed keeps its ranges and is re-dated; a changed document replaces it; no validator means no `If-None-Match`. `apps/backend/src/host-standalone-updater.test.ts`: a loopback registry sees only `/-/package/orkestrator/dist-tags`; the other tests answer the tag map the route returns.
- **Not changed.** `install.sh` (`apps/web-public/public/install.sh`) mirrors `installRelease` for a first install and still downloads the closure twice; it is a one-off per host and outside this ticket's area.
- **Doc.** `docs/architecture/host-updates.md` (check and install) and `docs/architecture/container-lifecycle.md` (the ranges seed).
