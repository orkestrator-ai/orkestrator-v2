---
id: 2022
title: "Renderer: merge chunks too small to be worth a request"
phase: 2
plan: "A-6"
status: done
depends_on: []
blocked_by: ""
owner: "pipeline 87be225a (renderer build)"
branch: "network-bytes-renderer-957f8feef21b-r1"
pr: "renderer build batch (opened by its pipeline)"
updated: 2026-12-12
---

# 2022 · Renderer: merge chunks too small to be worth a request

- **Report:** [A. What a client downloads](../../docs/reports/2026-12-11-network-bytes-review.md#a-what-a-client-downloads) (A-6)
- **Depends on:** none
- **Batch:** renderer build, with [2020](2020-split-terminal-font-text-and-icons.md), [2021](2021-settings-page-split-by-section.md), [2023](2023-highlight-worker-es-format.md), [3006](3006-stable-chunk-names-across-releases.md), [3012](3012-monaco-typescript-worker-on-demand.md). See the [index](0000-index.md#batches).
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

- [x] Re-open each cited site on the current tree and record drift in Notes.
- [x] Record the chunk count and the request count for the first project screen and for Settings as a baseline.
- [x] Merge chunks under a size floor into their importer, or group icons into one chunk.
- [x] Keep the startup closure within its request budget (six for 2022, seven after 3006).

## Tests

- [x] A build test pins the chunk count and the number of chunks under 10 KB.
- [x] The 2022 build keeps the startup closure at six script requests. The current limit is seven after 3006.

## Invariants to keep

- The startup closure does not grow: merged code goes into lazy chunks only.
- File names stay content-hashed so `immutable` caching remains correct.

## Decisions

1. **How to merge.**
   - **A minimum chunk size for lazy chunks (recommended)**. Pros: one setting, covers future small chunks. Cons: may duplicate a module into two importers.
   - Named groups for icons only. Pros: no duplication. Cons: misses other small chunks.

## Done when

- [x] Chunks under 10 KB fall below 60 and the first project screen's request count is in Notes, before and after.

## Validation

`mise run format:check`, `mise run lint`, `mise run typecheck`, and the owning tests through `mise run test:files`. Scenario suites this area adds: `mise run test:browser` (browser-visible renderer flow). Review preparation runs `mise run test` once against the committed branch. Follow [Choosing validation for a change](../../docs/development/testing-guide.md#choosing-validation-for-a-change).

## Needs live evidence or user approval

- Nothing beyond the tests above.

## Notes

2026-12-12 review follow-up: [ticket 3006](3006-stable-chunk-names-across-releases.md) accepted seven startup script requests to keep vendor chunk names stable across first-party releases. The measurements below describe the 2022 build.

### 2026-12-12, renderer build batch

**Drift.** On `ba5c2c8e3` the build had 318 chunks, 232 under 10 KB (the
report counted 323 and 231). After 2020 and 2021 it had 346 and 250: the
Settings sections became chunks of their own. The small chunks were 101
first-party modules, 15 protocol modules, 75 Monaco tokenizer grammars, 53
lucide icons, 6 worker wrappers and 2 other Monaco modules. Opening a project
(`ProjectWorkspace.tsx`, closure minus startup) took 124 requests on
`ba5c2c8e3` and 133 after 2021. The largest lazy closure took 135.

**What changed.** `apps/web/vite-plugin-lazy-chunks.ts` adds three Rolldown
groups after the startup groups:

- `monaco-languages`: Monaco's tokenizer grammars become one chunk.
- `lazy-small-vendor` and `lazy-small-app`: every shared on-demand chunk the
  default split makes under 10 KB, third-party and first-party apart.
  A chunk joins only when everything it imports is startup code or another
  merged chunk (checked to a fixed point). So loading a merged chunk never
  pulls in a large on-demand library.

The plan comes from the default-split reference build the startup plugin
already makes (`vite-plugin-startup-chunks.ts` now returns its chunks through
the plugin's `api.reference()`). Startup modules never join, and every
`import()` target other than a grammar is still a chunk of its own. File names
stay content-hashed. `ORKESTRATOR_LAZY_CHUNK_GROUPS=off` builds without the
groups, for measurement.

**Decision: merge from the reference split, not a size floor.** Rolldown's
group `minSize` and `entriesAware` options were tried first and rejected:

- An entries-aware group with recursive dependencies pulled Monaco into the
  Settings closure (1.66 MB brotli).
- Without recursive dependencies it made Settings 109 requests.
- `experimentalInlineCommonChunks` moved the runtime into a seventh startup
  chunk.
- A lucide-only group (the ticket's alternative) matched nothing, because the
  lucide barrel puts every icon in the static module graph.

The reference build gives the exact chunks the default split would emit,
tree-shaken, which is what a floor needs to act on.

**Sizes** (brotli quality 11; closures exclude the startup files):

| | `ba5c2c8e3` | After 2021 | After 2022 |
| --- | --- | --- | --- |
| Chunks / under 10 KB | 318 / 232 | 346 / 250 | 141 / 48 |
| Startup (files, brotli) | 7, 664,992 | 7, 665,409 | 7, 663,250 |
| Project screen (requests, brotli) | 124, 598,457 | 133, 599,837 | 44, 604,472 |
| Settings preload (requests, brotli) | 81, 498,633 | 43, 177,662 | 10, 216,639 |
| Largest lazy closure (requests) | | 135 | 44 |
| All 64 lazy closures (requests, summed) | | 1,683 | 659 |
| Idle preloads together (requests, brotli) | | 107, 500,690 | 32, 505,260 |
| Idle preloads and the project screen | | 169, 908,088 | 58, 890,678 |

The measured 2022 build used six startup script chunks plus the stylesheet.

**Trade-off.** A merged chunk carries modules that only some of its importers
need. A small lazy view that needed a few small modules now loads the whole
merged chunk. Examples: the pipeline tab closure grew from 5,933 to 73,827 B
brotli, and the Settings preload by 39 KB. The merged chunks are fetched once
and cached immutably, and the app's idle preloads load them anyway: the
idle preloads and the project screen together are 17 KB smaller and 111
requests fewer. The Settings budget in the 2021 build test moved from 200,000
to 235,000 B accordingly, still under half the original 498,633 B.

**Tests.**

- `src/lib/vite-plugin-lazy-chunks.test.ts`: the merge plan, which chunks
  are eligible and the fixed point.
- `src/lib/renderer-build-output.integration.test.ts`: under 170 chunks,
  under 60 below 10 KB, the three groups present, and no lazy closure at 55
  requests or more.
- `src/lib/vite-plugin-startup-chunks.integration.test.ts`: still checks the
  startup closure stays within the current seven-script budget. Its lazy-boundary check now expects
  exactly the grammars to leave the dynamic entries, merged into
  `monaco-languages`.
- A production build served on loopback and opened in headless Chromium: the
  app shell mounts, and `import()` of each of the 64 dynamic-entry chunks
  succeeds (no initialisation-order error from the merged chunks).
