---
id: 1010
title: "Annotations: the window that uploads a capture does not download it again"
phase: 1
plan: "V-5"
status: done
depends_on: []
blocked_by: ""
owner: "build pipeline"
branch: "network-bytes-fixes-0ab6bb9ae73e-r1"
pr: "pending: the pull request this branch opens"
updated: 2026-12-12
---

# 1010 · Annotations: the window that uploads a capture does not download it again

- **Report:** [V. Service previews](../../docs/reports/2026-12-11-network-bytes-review.md#v-service-previews) (V-5)
- **Depends on:** none
- **Batch:** small client and package fixes, with [1001](1001-draft-saves-without-image-previews.md), [1003](1003-desktop-package-without-maps-and-declarations.md), [1004](1004-compress-ttf-static-files.md), [1011](1011-electron-languages.md), [1012](1012-narrower-small-reads.md), [2025](2025-hosted-landing-page-assets.md). See the [index](0000-index.md#batches).
- **Size:** S
- **Area:** `apps/web/src/lib/web-annotations/`. Read first: [web-page-annotations.md](../../docs/architecture/web-page-annotations.md).

## Goal

A capture a window just staged is shown from the bytes it already holds.

## Finding covered

| ID | What | Where | Size | Evidence |
| --- | --- | --- | --- | --- |
| V-5 | The asset cache is filled only from `web_annotation_asset_get`, so the window that staged a PNG fetches it back. | `apps/web/src/lib/web-annotations/assets.ts:54-88`; `apps/web/src/lib/web-annotations/capture-commit.ts:252-271` | One image per capture, two for a region, up to 8 MiB each | reported |

Evidence labels are the report's: *checked* means the code path was re-read for the report, *reported* means it rests on one sub-review. Sizes are *measured*, *computed* or *estimate* as stated.

## Work

- [x] Re-open each cited site on the current tree and record drift in Notes.
- [x] Seed the asset cache with the uploaded bytes when the commit succeeds, under the cache's existing 48-entry bound.

## Tests

- [x] After a capture commit the asset renders with no `web_annotation_asset_get` call.
- [x] Another window still fetches the asset.

## Invariants to keep

- Every new cache, buffer, list and queue has a byte bound and a count bound.
- A seeded entry is keyed by the id the backend returned, never by a client guess.

## Decisions

No material decisions: the change has one sensible form.

## Done when

- [x] A capture's own window issues no asset read for it.

## Validation

`mise run format:check`, `mise run lint`, `mise run typecheck`, and the owning tests through `mise run test:files`. Scenario suites this area adds: `mise run test:browser` (browser-visible renderer flow). Review preparation runs `mise run test` once against the committed branch. Follow [Choosing validation for a change](../../docs/development/testing-guide.md#choosing-validation-for-a-change).

## Needs live evidence or user approval

- Nothing beyond the tests above.

## Notes

- **2026-12-12, drift.** Re-read on `main` at `ba5c2c8e3`: `loadWebAnnotationAsset` (`assets.ts:43-100`) was still the only writer of a `ready` asset, and `commitPendingCapture` (`capture-commit.ts:252-271`) staged the screenshot and, for a region, the crop without keeping their bytes. The finding holds.
- **2026-12-12, what was done.** `seedWebAnnotationAsset` (`assets.ts`) installs a `ready` entry from base64 the window already holds, keyed by the id `web_annotation_asset_stage` returned, through the store's `setAsset`, so the existing per-environment bound (`WEB_ANNOTATION_CACHE_LIMITS.assets`, 48 entries, object URLs revoked on eviction) applies; each entry is one staged PNG, which the backend already bounds at 8 MiB. `commitPendingCapture` keeps each staged asset's id and bytes and seeds them only once the create, replace or result command has succeeded; a commit replayed from an existing receipt uploads nothing and seeds nothing. No new cache, list or queue.

