---
id: 2025
title: "Hosted site: a right-sized logo and its own stylesheet"
phase: 2
plan: "A-9"
status: not-started
depends_on: []
blocked_by: ""
owner: ""
branch: ""
pr: ""
updated: 2026-12-11
---

# 2025 · Hosted site: a right-sized logo and its own stylesheet

- **Report:** [A. What a client downloads](../../docs/reports/2026-12-11-network-bytes-review.md#a-what-a-client-downloads) (A-9)
- **Depends on:** none
- **Batch:** small client and package fixes, with [1001](1001-draft-saves-without-image-previews.md), [1003](1003-desktop-package-without-maps-and-declarations.md), [1004](1004-compress-ttf-static-files.md), [1010](1010-seed-annotation-asset-cache.md), [1011](1011-electron-languages.md), [1012](1012-narrower-small-reads.md). See the [index](0000-index.md#batches).
- **Size:** S
- **Area:** `apps/web-public`.

## Goal

The landing page downloads an image and a stylesheet sized for what it shows.

## Finding covered

| ID | What | Where | Size | Evidence |
| --- | --- | --- | --- | --- |
| A-9 | The hosted landing page shows a 512 px logo at 88 px and imports the renderer's whole stylesheet. | `apps/web-public` | Not built for the report, so no size is given | reported |

Evidence labels are the report's: *checked* means the code path was re-read for the report, *reported* means it rests on one sub-review. Sizes are *measured*, *computed* or *estimate* as stated.

## Work

- [ ] Re-open each cited site on the current tree and record drift in Notes.
- [ ] Build `apps/web-public` and record the transferred size of the logo and the CSS. Stop if both are under 20 KB compressed.
- [ ] Serve the logo at the displayed size and its 2x, or as SVG.
- [ ] Import only the stylesheet layers the page uses.

## Tests

- [ ] A build test pins the landing page's CSS and logo sizes.

## Invariants to keep

- The page looks the same at desktop and narrow widths (screenshots before and after).

## Decisions

No material decisions: the change has one sensible form.

## Done when

- [ ] Before and after sizes are in Notes with both screenshots.

## Validation

`mise run format:check`, `mise run lint`, `mise run typecheck`, and the owning tests through `mise run test:files`. No scenario suite applies. Review preparation runs `mise run test` once against the committed branch. Follow `AGENTS.md`, "Choosing validation for a change".

## Needs live evidence or user approval

- Deploying the site is the user's action; this ticket ends at the built output.

## Notes

None yet.
