---
id: 3006
title: "Renderer: a release does not rename chunks whose bytes did not change"
phase: 3
plan: "R-2"
status: not-started
depends_on: []
blocked_by: ""
owner: ""
branch: ""
pr: ""
updated: 2026-12-11
---

# 3006 · Renderer: a release does not rename chunks whose bytes did not change

- **Report:** [R. Releases, toolchains and the container image](../../docs/reports/2026-12-11-network-bytes-review.md#r-releases-toolchains-and-the-container-image) (R-2)
- **Depends on:** none
- **Batch:** renderer build, with [1004](1004-compress-ttf-static-files.md), [2020](2020-split-terminal-font-text-and-icons.md), [2021](2021-settings-page-split-by-section.md), [2022](2022-merge-micro-chunks.md), [2023](2023-highlight-worker-es-format.md), [3012](3012-monaco-typescript-worker-on-demand.md). See the [index](0000-index.md#batches).
- **Size:** M
- **Area:** `apps/web/vite.config.ts`, `apps/web/vite-plugin-startup-chunks.ts`. Read first: [host-updates.md](../../docs/architecture/host-updates.md), [releasing.md](../../docs/development/releasing.md).

## Goal

After an update, a browser re-downloads the chunks that changed and keeps the rest.

## Finding covered

| ID | What | Where | Size | Evidence |
| --- | --- | --- | --- | --- |
| R-2 | 83 chunks were identical between two versions except for the hashed names they import. `startup-app` holds the version string and changes every release; `startup-shared`, `startup-vendor` and Monaco's `editor.api` (550,975 B) and `vs` (254,778 B) each import something from it, so their names change too. There were 66 release bumps in 60 days. | `apps/web/vite-plugin-startup-chunks.ts`; build output | 1,067,692 B brotli re-downloaded per release for no content change (measured between 2.40.2-beta and `69d101351`) | reported |

Evidence labels are the report's: *checked* means the code path was re-read for the report, *reported* means it rests on one sub-review. Sizes are *measured*, *computed* or *estimate* as stated.

## Work

- [ ] Re-open each cited site on the current tree and record drift in Notes.
- [ ] Script the comparison: build two commits that differ only in version and list chunks whose content is equal but whose name differs. This is the baseline and the test.
- [ ] Put the boot closure's third-party modules and the preload helper in a chunk with no first-party import.
- [ ] Give the lazy libraries (xterm, Tiptap, xyflow, Monaco) groups that import only vendor chunks.
- [ ] Keep the version string in the smallest chunk that needs it.

## Tests

- [ ] A version-only change renames at most the chunks that hold first-party code touched by it, pinned by count and bytes.
- [ ] The startup closure's request count is recorded and at most one above today's six.

## Invariants to keep

- File names stay content-hashed: a changed chunk always gets a new name.
- The startup closure's size does not grow by more than the new chunk's overhead.

## Decisions

1. **One more startup request for stable vendor names.**
   - **Accept it (recommended)**. Pros: about 1 MB less per release for every remote client, 66 times in 60 days. Cons: trades against the round-trip goal in the startup-chunks plugin.
   - Keep six requests. Pros: the plugin's goal stands. Cons: every release re-downloads Monaco and the vendor chunks.

## Done when

- [ ] The version-only comparison shows under 100 KB brotli of renamed-but-equal chunks, with the list in Notes.

## Validation

`mise run format:check`, `mise run lint`, `mise run typecheck`, and the owning tests through `mise run test:files`. Scenario suites this area adds: `mise run test:browser` (browser-visible renderer flow). Review preparation runs `mise run test` once against the committed branch. Follow `AGENTS.md`, "Choosing validation for a change".

## Needs live evidence or user approval

- Nothing beyond the tests above.

## Notes

None yet.
