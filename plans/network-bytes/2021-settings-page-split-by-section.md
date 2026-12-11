---
id: 2021
title: "Renderer: split the Settings chunk by section"
phase: 2
plan: "A-3"
status: not-started
depends_on: []
blocked_by: ""
owner: ""
branch: ""
pr: ""
updated: 2026-12-11
---

# 2021 · Renderer: split the Settings chunk by section

- **Report:** [A. What a client downloads](../../docs/reports/2026-12-11-network-bytes-review.md#a-what-a-client-downloads) (A-3)
- **Depends on:** none
- **Batch:** renderer build, with [1004](1004-compress-ttf-static-files.md), [2020](2020-split-terminal-font-text-and-icons.md), [2022](2022-merge-micro-chunks.md), [2023](2023-highlight-worker-es-format.md), [3006](3006-stable-chunk-names-across-releases.md), [3012](3012-monaco-typescript-worker-on-demand.md). See the [index](0000-index.md#batches).
- **Size:** M
- **Area:** `apps/web/src/components/settings/`, `apps/web/src/lib/settings-catalog/`, `startup-preloads.ts`. Read first: [settings-search.md](../../docs/architecture/settings-search.md).

## Goal

Opening Settings downloads its shell and the section shown, not every section.

## Finding covered

| ID | What | Where | Size | Evidence |
| --- | --- | --- | --- | --- |
| A-3 | The Settings page is one 879 KB chunk, preloaded at idle. | `apps/web/src/components/layout/startup-preloads.ts:41` | 188,404 B brotli; 246 KB of it is used by nothing else (measured) | reported; the preload is a recorded decision |

Evidence labels are the report's: *checked* means the code path was re-read for the report, *reported* means it rests on one sub-review. Sizes are *measured*, *computed* or *estimate* as stated.

## Work

- [ ] Re-open each cited site on the current tree and record drift in Notes.
- [ ] Make each section a lazy import behind the shell, with a skeleton shaped like the section.
- [ ] Keep the search catalogue in the shell so search covers sections that are not loaded.
- [ ] Preload the shell and the default section at idle, since the shortcut gives no warning.

## Tests

- [ ] Settings search finds a field in a section that has not been loaded and opens it.
- [ ] A deep link to a section loads that section only.
- [ ] The shell chunk is under a pinned size.

## Invariants to keep

- The settings search contract in `settings-search.md` holds for every field.
- Loading states follow the `AGENTS.md` rule: a skeleton, never an empty state before a load answers.

## Decisions

1. **What is preloaded at idle.**
   - **The shell and the default section (recommended)**. Pros: the shortcut still opens at once. Cons: other sections wait for one request.
   - Everything, as today. Pros: no wait anywhere. Cons: no saving on a cold cache.

## Done when

- [ ] The idle preload for Settings is at least halved in brotli bytes, with figures in Notes, and screenshots of a section loading.

## Validation

`mise run format:check`, `mise run lint`, `mise run typecheck`, and the owning tests through `mise run test:files`. Scenario suites this area adds: `mise run test:browser` (browser-visible renderer flow). Review preparation runs `mise run test` once against the committed branch. Follow `AGENTS.md`, "Choosing validation for a change".

## Needs live evidence or user approval

- Nothing beyond the tests above.

## Notes

None yet.
