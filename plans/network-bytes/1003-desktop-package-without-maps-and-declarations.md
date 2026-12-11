---
id: 1003
title: "Release: leave source maps and type declarations out of the desktop package"
phase: 1
plan: "R-1"
status: not-started
depends_on: []
blocked_by: ""
owner: ""
branch: ""
pr: ""
updated: 2026-12-11
---

# 1003 · Release: leave source maps and type declarations out of the desktop package

- **Report:** [R. Releases, toolchains and the container image](../../docs/reports/2026-12-11-network-bytes-review.md#r-releases-toolchains-and-the-container-image) (R-1)
- **Depends on:** none
- **Batch:** small client and package fixes, with [1001](1001-draft-saves-without-image-previews.md), [1004](1004-compress-ttf-static-files.md), [1010](1010-seed-annotation-asset-cache.md), [1011](1011-electron-languages.md), [1012](1012-narrower-small-reads.md), [2025](2025-hosted-landing-page-assets.md). See the [index](0000-index.md#batches).
- **Size:** S
- **Area:** `package.json` `build.extraResources`, `bridges/pi-bridge/scripts/vendor.ts`, `apps/backend/scripts/build.ts`. Read first: [releasing.md](../../docs/development/releasing.md).

## Goal

The desktop package and each update stop carrying files nothing loads at run time: third-party source maps, type declarations, and (if the decision allows) the backend's own map.

## Finding covered

| ID | What | Where | Size | Evidence |
| --- | --- | --- | --- | --- |
| R-1 | The installed 2.40.2-beta app holds `backend/main.js.map` (47.5 MB), 4,896 third-party `.map` files (34.5 MB) and 12,400 declaration files (28.7 MB). The backend map changes with every backend edit, so its 11 MB compressed is fetched on every update. | `apps/backend/scripts/build.ts:15`; `package.json` `build.extraResources`; `bridges/pi-bridge/scripts/vendor.ts` | About 26 MB of the 267.6 MB macOS update zip (measured, gzip as a proxy for zip) | checked for the build option; sizes reported |

Evidence labels are the report's: *checked* means the code path was re-read for the report, *reported* means it rests on one sub-review. Sizes are *measured*, *computed* or *estimate* as stated.

## Work

- [ ] Re-open each cited site on the current tree and record drift in Notes.
- [ ] Exclude `*.d.ts`, `*.d.mts`, `*.d.cts` and third-party `*.map` from the bridge `node_modules` copied into the package, in the `extraResources` filters or in the vendor step.
- [ ] Find out whether the packaged backend's Bun reads `main.js.map` to remap stack traces in logs and bug reports: throw from a packaged-test build with and without the map and compare the trace.
- [ ] Apply the backend map decision below.
- [ ] Record the package size before and after from a packaged-test build (`electron-builder.packaged-test.config.ts`), not a release.

## Tests

- [ ] A packaging test asserts the filters exclude declarations and third-party maps (beside `tests/unit/bridge-packaging.test.ts`).
- [ ] Every bridge still starts from the packaged layout.

## Invariants to keep

- Every bridge listed in `build.extraResources` still ships its runtime directory whole.
- Do not publish anything: measure with the packaged-test configuration only.

## Decisions

1. **The backend's own source map.**
   - **Ship it as a release asset and leave it out of the package (recommended)**. Pros: 11 MB less on every update. Cons: a stack trace in a user's log is in bundled positions unless the map is fetched.
   - Keep it in the package. Pros: readable traces everywhere. Cons: the largest single file that changes every release.
   - Keep it only if the trace check shows Bun uses it. Pros: decides on evidence. Cons: one more step before the change.

## Done when

- [ ] The packaged-test build is smaller by the declarations and third-party maps, with the figures in Notes.

## Validation

`mise run format:check`, `mise run lint`, `mise run typecheck`, and the owning tests through `mise run test:files`. Scenario suites this area adds: `mise run test:agent:electron` (Electron main, preload or IPC). Review preparation runs `mise run test` once against the committed branch. Follow `AGENTS.md`, "Choosing validation for a change".

## Needs live evidence or user approval

- Leaving the backend map out changes what a bug report shows: the maintainer decides, with the trace comparison in hand.
- The size of a real release artifact is seen only at the next release.

## Notes

None yet.
