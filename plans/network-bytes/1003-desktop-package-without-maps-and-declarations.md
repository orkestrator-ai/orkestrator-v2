---
id: 1003
title: "Release: leave source maps and type declarations out of the desktop package"
phase: 1
plan: "R-1"
status: done
depends_on: []
blocked_by: ""
owner: "build pipeline"
branch: "network-bytes-fixes-0ab6bb9ae73e-r1"
pr: "pending: the pull request this branch opens"
updated: 2026-12-12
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

- [x] Re-open each cited site on the current tree and record drift in Notes.
- [x] Exclude `*.d.ts`, `*.d.mts`, `*.d.cts` and third-party `*.map` from the bridge `node_modules` copied into the package, in the `extraResources` filters or in the vendor step.
- [x] Find out whether the packaged backend's Bun reads `main.js.map` to remap stack traces in logs and bug reports: throw from a packaged-test build with and without the map and compare the trace.
- [x] Apply the backend map decision below.
- [x] Record the package size before and after from a packaged-test build (`electron-builder.packaged-test.config.ts`), not a release.

## Tests

- [x] A packaging test asserts the filters exclude declarations and third-party maps (beside `tests/unit/bridge-packaging.test.ts`).
- [x] Every bridge still starts from the packaged layout.

## Invariants to keep

- Every bridge listed in `build.extraResources` still ships its runtime directory whole.
- Do not publish anything: measure with the packaged-test configuration only.

## Decisions

1. **The backend's own source map.**
   - **Ship it as a release asset and leave it out of the package (recommended)**. Pros: 11 MB less on every update. Cons: a stack trace in a user's log is in bundled positions unless the map is fetched.
   - Keep it in the package. Pros: readable traces everywhere. Cons: the largest single file that changes every release.
   - Keep it only if the trace check shows Bun uses it. Pros: decides on evidence. Cons: one more step before the change.

## Done when

- [x] The packaged-test build is smaller by the declarations and third-party maps, with the figures in Notes.

## Validation

`mise run format:check`, `mise run lint`, `mise run typecheck`, and the owning tests through `mise run test:files`. Scenario suites this area adds: `mise run test:agent:electron` (Electron main, preload or IPC). Review preparation runs `mise run test` once against the committed branch. Follow [Choosing validation for a change](../../docs/development/testing-guide.md#choosing-validation-for-a-change).

## Needs live evidence or user approval

- Leaving the backend map out changes what a bug report shows: the maintainer decides, with the trace comparison in hand.
- The size of a real release artifact is seen only at the next release.

## Notes

- **2026-12-12, drift.** `apps/backend/scripts/build.ts:15` still builds with `sourcemap: "external"`. `build.extraResources` was as the report describes: every bridge packed `node_modules/**` and `dist/**` whole, and the backend's `dist` and `dist/node_modules` were packed with `**/*`. `bridges/pi-bridge/scripts/vendor.ts` copies whole package directories; the filters are the simpler place, so the vendor step is unchanged (the container image keeps its own copy; this ticket is the desktop package only).
- **2026-12-12, does Bun read the map?** Yes. A file built with `Bun.build({ sourcemap: "external" })` that throws reports `src/main.ts:2:26` with the map beside it and `out/main.js:5:20` without it (Bun 1.4.4, the pinned version). So the backend map is what makes stack traces in logs and bug reports readable.
- **2026-12-12, backend map decision.** The third option, decided on that evidence: `backend/main.js.map` stays in the package. Leaving it out would turn every backend trace into bundled positions; publishing it as a release asset would need a way to fetch it on demand, which does not exist. The maintainer may still choose to move it out (see *Needs live evidence*); the figures below exclude it.
- **2026-12-12, what was done.** Each bridge's `extraResources` filter adds `!**/node_modules/**/*.map`, `*.d.ts`, `*.d.mts` and `*.d.cts`, as does `apps/backend/dist` (whose `node_modules` holds sharp); the `apps/backend/dist/node_modules` entry, rooted inside `node_modules`, uses `!**/*.map` and the three declaration patterns. electron-builder matches with `dot: true`, so the patterns also reach Pi's `.bun` store. No pattern starts with `!dist/node_modules`, so the vendored modules themselves still ship.
- **2026-12-12, sizes (Linux packaged-test build, `electron-builder --linux --dir --config electron-builder.packaged-test.config.ts`, same `build:all:test` output for both).** Before: 783,850,708 B unpacked, with 4,932 third-party maps (36,425,574 B) and 6,481 declarations (30,027,202 B). After: 717,397,932 B, no declarations and one map (`backend/main.js.map`, 50,099,535 B). Saved: 66,452,776 B raw. By resource: `pi-bridge` 142,974,879 → 81,519,344 B, `cursor-bridge` 48,454,860 → 46,593,079 B, `claude-bridge` 6,548,478 → 5,688,107 B, `backend` 140,001,530 → 137,726,441 B. The compressed size of a release zip was not measured (*Needs live evidence*).
- **2026-12-12, bridges start.** From the after build, with its packaged `bin/bun`, every bridge (`acp`, `claude`, `codex`, `cursor`, `pi`) printed `Orkestrator bridge listening` (the ACP bridge on a spare port; its `/health` answered 401 without a token), and the backend's sharp still loads.

