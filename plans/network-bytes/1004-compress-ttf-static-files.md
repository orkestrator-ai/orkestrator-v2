---
id: 1004
title: "Static files: compress TrueType fonts"
phase: 1
plan: "A-5"
status: not-started
depends_on: []
blocked_by: ""
owner: ""
branch: ""
pr: ""
updated: 2026-12-11
---

# 1004 · Static files: compress TrueType fonts

- **Report:** [A. What a client downloads](../../docs/reports/2026-12-11-network-bytes-review.md#a-what-a-client-downloads) (A-5)
- **Depends on:** none
- **Batch:** small client and package fixes, with [1001](1001-draft-saves-without-image-previews.md), [1003](1003-desktop-package-without-maps-and-declarations.md), [1010](1010-seed-annotation-asset-cache.md), [1011](1011-electron-languages.md), [1012](1012-narrower-small-reads.md), [2025](2025-hosted-landing-page-assets.md). See the [index](0000-index.md#batches).
- **Size:** S
- **Area:** `apps/web/scripts/precompress.ts`, `apps/backend/src/gateway-support-core.ts`. Read first: [remote-gateway.md](../../docs/architecture/remote-gateway.md).

## Goal

Monaco's icon font is served compressed. TTF is not a compressed format, unlike WOFF2.

## Finding covered

| ID | What | Where | Size | Evidence |
| --- | --- | --- | --- | --- |
| A-5 | `codicon-*.ttf` is skipped by the precompressor and `font/ttf` is not a compressible type, so it is served at full size. | `apps/web/scripts/precompress.ts:35-45`; `apps/backend/src/gateway-support-core.ts:1584-1598` | 153,228 B against 67,162 B with brotli (measured), once per cache for a browser that opens the editor | checked for the type list |

Evidence labels are the report's: *checked* means the code path was re-read for the report, *reported* means it rests on one sub-review. Sizes are *measured*, *computed* or *estimate* as stated.

## Work

- [ ] Re-open each cited site on the current tree and record drift in Notes.
- [ ] Precompress `.ttf` and `.otf` files with the other static files.
- [ ] Add `font/ttf` and `font/otf` to the compressible content types (static and fallback).

## Tests

- [ ] A `.ttf` request with `Accept-Encoding: br` is answered with the precompressed sibling and `Vary: Accept-Encoding`.
- [ ] A `.woff2` request is still answered as identity.

## Invariants to keep

- Never compress a response the client did not ask for, and never send a `content-encoding` that does not describe the bytes.

## Decisions

No material decisions: the change has one sensible form.

## Done when

- [ ] The built renderer holds `.br` and `.gz` siblings for its `.ttf` file and the gateway serves them.

## Validation

`mise run format:check`, `mise run lint`, `mise run typecheck`, and the owning tests through `mise run test:files`. No scenario suite applies. Review preparation runs `mise run test` once against the committed branch. Follow `AGENTS.md`, "Choosing validation for a change".

## Needs live evidence or user approval

- Nothing beyond the tests above.

## Notes

None yet.
