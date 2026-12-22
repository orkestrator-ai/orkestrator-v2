---
id: 2021
title: "Renderer: split the Settings chunk by section"
phase: 2
plan: "A-3"
status: done
depends_on: []
blocked_by: ""
owner: "pipeline 87be225a (renderer build)"
branch: "network-bytes-renderer-957f8feef21b-r1"
pr: "renderer build batch (opened by its pipeline)"
updated: 2026-12-12
---

# 2021 · Renderer: split the Settings chunk by section

- **Report:** [A. What a client downloads](../../docs/reports/2026-12-11-network-bytes-review.md#a-what-a-client-downloads) (A-3)
- **Depends on:** none
- **Batch:** renderer build, with [2020](2020-split-terminal-font-text-and-icons.md), [2022](2022-merge-micro-chunks.md), [2023](2023-highlight-worker-es-format.md), [3006](3006-stable-chunk-names-across-releases.md), [3012](3012-monaco-typescript-worker-on-demand.md). See the [index](0000-index.md#batches).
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

- [x] Re-open each cited site on the current tree and record drift in Notes.
- [x] Make each section a lazy import behind the shell, with a skeleton shaped like the section.
- [x] Keep the search catalogue in the shell so search covers sections that are not loaded.
- [x] Preload the shell and the default section at idle, since the shortcut gives no warning.

## Tests

- [x] Settings search finds a field in a section that has not been loaded and opens it.
- [x] A deep link to a section loads that section only.
- [x] The shell chunk is under a pinned size.

## Invariants to keep

- The settings search contract in `settings-search.md` holds for every field.
- Loading states follow the `apps/web/AGENTS.md` rule: a skeleton, never an empty state before a load answers.

## Decisions

1. **What is preloaded at idle.**
   - **The shell and the default section (recommended)**. Pros: the shortcut still opens at once. Cons: other sections wait for one request.
   - Everything, as today. Pros: no wait anywhere. Cons: no saving on a cold cache.

## Done when

- [x] The idle preload for Settings is at least halved in brotli bytes, with figures in Notes, and screenshots of a section loading.

## Validation

`mise run format:check`, `mise run lint`, `mise run typecheck`, and the owning tests through `mise run test:files`. Scenario suites this area adds: `mise run test:browser` (browser-visible renderer flow). Review preparation runs `mise run test` once against the committed branch. Follow [Choosing validation for a change](../../docs/development/testing-guide.md#choosing-validation-for-a-change).

## Needs live evidence or user approval

- Nothing beyond the tests above.

## Notes

### 2026-12-12, renderer build batch

**Drift.** `preloadGlobalSettings` is still the eighth idle preload, now at
`startup-preloads.ts:42` (the report's line 41). `SettingsPage.tsx` imported
thirteen section components statically; `GlobalSettings` (the default
section) draws most of the remaining menu entries itself. The recorded
decision stands: Settings keeps an idle preload because ⌘, gives no warning.

**What changed.**

- `components/settings/lazy-settings-sections.tsx` loads the thirteen
  sections with a component of their own on demand (Machines, Disk usage,
  Usage, Capabilities, MCP, MCP servers, Messaging, Schedules,
  Self-improvement, Permissions, Credentials, Docker, Sounds), each behind a
  `LazyLoadBoundary` with a skeleton shaped like a section page and a scoped
  retry if the chunk fails. The shell, the search catalogue and the general
  form stay in the Settings chunk, so the idle preload is "the shell and the
  default section".
- Search opens a result in a section that has not loaded: the skeleton
  carries `data-settings-section-loading`, and `waitForSettingField` does not
  count polls against its two-second budget while it is shown (bounded at
  1,200 polls, one minute).
- The shell imported `@/stores` and `@/hooks` through their barrels
  (`SettingsPage.tsx`, `settings-config.tsx`, `GlobalSettings.tsx`,
  `agent/useSettingsModelCatalog.ts`), which pulled the graph designer, run
  and describe stores (about 74 KB brotli) into the preload. They now import
  the store and hook modules directly.
- `lazyWithPreload` gained `isLoaded()`, which the tests read.

**Sizes** (idle Settings preload: the Settings chunk and the chunks it imports
that startup has not loaded; brotli quality 11):

| | Requests | Bytes | Brotli |
| --- | --- | --- | --- |
| Before (`ba5c2c8e3`) | 81 | 1,940,492 | 498,633 |
| After | 43 | 670,683 | 177,662 (-64 %) |

The Settings chunk itself is 97,621 B brotli (188,802 B before).

**Tests.** `SettingsPage.lazy-sections.test.tsx` (the default section loads no
section code; a deep link loads that section only; a cold section shows its
skeleton; search opens a field in a section that has not loaded),
`search/field-navigation.test.ts`, the build test
`src/lib/renderer-build-output.integration.test.ts` (preload under
200,000 B brotli; every lazy section is its own dynamic chunk outside the
shell's static closure; [2022](2022-merge-micro-chunks.md) raised the budget
to 235,000 B, because its merged chunks put 39 KB of shared code in the
preload while cutting it to 10 requests) and `e2e/SettingsSearch.spec.ts` "a result in a
section whose code is still loading waits behind its skeleton, then opens",
which holds the Sounds chunk for longer than the navigator's budget.
Screenshots (not committed): `output/visual-previews/settings-section-loading-desktop.png`,
`settings-section-loaded-desktop.png` and their `-narrow` copies.
