---
id: 2022
title: "Renderer: merge chunks too small to be worth a request"
phase: 2
plan: "A-6"
status: not-started
depends_on: []
blocked_by: ""
owner: ""
branch: ""
pr: ""
updated: 2026-12-11
---

# 2022 · Renderer: merge chunks too small to be worth a request

- **Report:** [A. What a client downloads](../../docs/reports/2026-12-11-network-bytes-review.md#a-what-a-client-downloads) (A-6)
- **Depends on:** none
- **Batch:** renderer build, with [1004](1004-compress-ttf-static-files.md), [2020](2020-split-terminal-font-text-and-icons.md), [2021](2021-settings-page-split-by-section.md), [2023](2023-highlight-worker-es-format.md), [3006](3006-stable-chunk-names-across-releases.md), [3012](3012-monaco-typescript-worker-on-demand.md). See the [index](0000-index.md#batches).
- **Size:** M
- **Area:** `apps/web/vite.config.ts`, `apps/web/vite-plugin-startup-chunks.ts`. Read first: [remote-gateway.md](../../docs/architecture/remote-gateway.md), [remote-bandwidth.md](../../docs/development/remote-bandwidth.md).

## Goal

A lazy view loads in tens of requests, not over a hundred.

## Finding covered

| ID | What | Where | Size | Evidence |
| --- | --- | --- | --- | --- |
| A-6 | Lazy closures are over a hundred requests each; 231 of 323 chunks are under 10 KB, many of them single icons. | Build output of `apps/web` | 100 to 250 KB of header overhead on HTTP/1.1 after startup (estimate) | reported |

Evidence labels are the report's: *checked* means the code path was re-read for the report, *reported* means it rests on one sub-review. Sizes are *measured*, *computed* or *estimate* as stated.

## Work

- [ ] Re-open each cited site on the current tree and record drift in Notes.
- [ ] Record the chunk count and the request count for the first project screen and for Settings as a baseline.
- [ ] Merge chunks under a size floor into their importer, or group icons into one chunk.
- [ ] Keep the startup closure's request count at or under its present six.

## Tests

- [ ] A build test pins the chunk count and the number of chunks under 10 KB.
- [ ] The startup closure is still six requests.

## Invariants to keep

- The startup closure does not grow: merged code goes into lazy chunks only.
- File names stay content-hashed so `immutable` caching remains correct.

## Decisions

1. **How to merge.**
   - **A minimum chunk size for lazy chunks (recommended)**. Pros: one setting, covers future small chunks. Cons: may duplicate a module into two importers.
   - Named groups for icons only. Pros: no duplication. Cons: misses other small chunks.

## Done when

- [ ] Chunks under 10 KB fall below 60 and the first project screen's request count is in Notes, before and after.

## Validation

`mise run format:check`, `mise run lint`, `mise run typecheck`, and the owning tests through `mise run test:files`. Scenario suites this area adds: `mise run test:browser` (browser-visible renderer flow). Review preparation runs `mise run test` once against the committed branch. Follow `AGENTS.md`, "Choosing validation for a change".

## Needs live evidence or user approval

- Nothing beyond the tests above.

## Notes

None yet.
