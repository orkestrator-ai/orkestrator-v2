---
id: 1009
title: "Outbound: conditional update, range and dependency reads"
phase: 1
plan: "X-6"
status: not-started
depends_on: []
blocked_by: ""
owner: ""
branch: ""
pr: ""
updated: 2026-12-11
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

- [ ] Re-open each cited site on the current tree and record drift in Notes.
- [ ] Read dist-tags from the registry's dist-tags endpoint, or send `If-None-Match` with the packument's `ETag`.
- [ ] Send `If-None-Match` on the GitHub ranges refresh and keep the cached copy on a `304`.
- [ ] Find why a standalone update fetches its closure twice and reuse the first download.

## Tests

- [ ] An unchanged packument or ranges document answers `304` and the cached value is kept, against a local stub server.
- [ ] A standalone update against a stub registry downloads each package once.

## Invariants to keep

- The firewall still fails closed when no ranges copy under a week old exists.
- No request carries more identifying data than today.

## Decisions

1. **The ranges refresh cadence.**
   - **Keep hourly, make it conditional (recommended)**. Pros: freshness unchanged. Cons: one request an hour remains.
   - Refresh every 6 h. Pros: fewer requests. Cons: narrows the margin before the 24 h limit.

## Done when

- [ ] Each of the three reads is conditional or single, shown against stub servers.

## Validation

`mise run format:check`, `mise run lint`, `mise run typecheck`, and the owning tests through `mise run test:files`. No scenario suite applies. Review preparation runs `mise run test` once against the committed branch. Follow `AGENTS.md`, "Choosing validation for a change".

## Needs live evidence or user approval

- Nothing beyond the tests above.

## Notes

None yet.
