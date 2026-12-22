---
id: 1011
title: "Release: ship only the Electron locales the app uses"
phase: 1
plan: "R-6"
status: done
depends_on: []
blocked_by: ""
owner: "build pipeline"
branch: "network-bytes-fixes-0ab6bb9ae73e-r1"
pr: "pending: the pull request this branch opens"
updated: 2026-12-12
---

# 1011 · Release: ship only the Electron locales the app uses

- **Report:** [R. Releases, toolchains and the container image](../../docs/reports/2026-12-11-network-bytes-review.md#r-releases-toolchains-and-the-container-image) (R-6)
- **Depends on:** none
- **Batch:** small client and package fixes, with [1001](1001-draft-saves-without-image-previews.md), [1003](1003-desktop-package-without-maps-and-declarations.md), [1004](1004-compress-ttf-static-files.md), [1010](1010-seed-annotation-asset-cache.md), [1012](1012-narrower-small-reads.md), [2025](2025-hosted-landing-page-assets.md). See the [index](0000-index.md#batches).
- **Size:** S
- **Area:** `electron-builder.release.config.ts`, `electron-builder.release.linux.config.ts`. Read first: [releasing.md](../../docs/development/releasing.md).

## Goal

Full installer downloads stop carrying 55 Chromium locale directories.

## Finding covered

| ID | What | Where | Size | Evidence |
| --- | --- | --- | --- | --- |
| R-6 | `electronLanguages` is unset, so every Chromium locale ships. They are stable across releases, so they cost full downloads only. | `electron-builder.release.config.ts` | 8.9 MB raw inside the Electron framework (measured) | reported |

Evidence labels are the report's: *checked* means the code path was re-read for the report, *reported* means it rests on one sub-review. Sizes are *measured*, *computed* or *estimate* as stated.

## Work

- [x] Re-open each cited site on the current tree and record drift in Notes.
- [x] Set `electronLanguages` in the release configurations per the decision.
- [x] Record the installer size before and after from a packaged-test build.

## Tests

- [x] The packaged-test build contains only the chosen locale directories and still starts.

## Invariants to keep

- Do not publish anything: measure with the packaged-test configuration only.

## Decisions

1. **Which locales stay.**
   - **English only (recommended)**. Pros: the whole saving; the app's own text is English. Cons: Chromium's built-in strings (context menu, spell-check labels) fall back to English for other system languages.
   - English plus a short list. Pros: native strings for the commonest languages. Cons: a list to maintain for a small gain.
   - Leave as is. Pros: no behaviour change. Cons: 8.9 MB in every full download.

## Done when

- [x] The packaged-test build holds the chosen locales only.

## Validation

`mise run format:check`, `mise run lint`, `mise run typecheck`, and the owning tests through `mise run test:files`. Scenario suites this area adds: `mise run test:agent:electron` (Electron main, preload or IPC). Review preparation runs `mise run test` once against the committed branch. Follow [Choosing validation for a change](../../docs/development/testing-guide.md#choosing-validation-for-a-change).

## Needs live evidence or user approval

- Removing locales changes Chromium's built-in strings for non-English systems: the maintainer decides.

## Notes

- **2026-12-12, drift.** `electronLanguages` was unset in `package.json`'s `build` and in all three electron-builder configurations, each of which spreads that `build` (`electron-builder.release.config.ts`, `electron-builder.release.linux.config.ts`, `electron-builder.packaged-test.config.ts`). The finding holds.
- **2026-12-12, decision.** English only (the recommended option), set once as `build.electronLanguages: ["en"]` in `package.json` so the macOS and Linux releases and the packaged-test build all get it. electron-builder keeps every locale that starts with `en-` (`en-GB` and `en-US` on Linux, `en.lproj` and `en_GB.lproj` on macOS). The maintainer may still widen the list (*Needs live evidence*): Chromium's own strings (context menu, spell-check labels) fall back to English elsewhere.
- **2026-12-12, sizes (Linux packaged-test build, back to back, same inputs).** Without the setting: 55 locale files, 8,007,881 B, and 717,515,684 B for the whole unpacked app. With it: `en-GB.pak` and `en-US.pak`, 189,808 B, and 709,697,611 B. Saved: 7,818,073 B raw on Linux; the macOS `.lproj` saving (the report's 8.9 MB) was not measured here. An installer was not built (the packaged-test build is unpacked).
- **2026-12-12, still starts.** `exit-marker-packaged-electron.spec.ts` (`playwright.packaged-electron.config.ts`, headless, disposable profile) passed against the English-only build: three launches, a clean quit and a killed start.

