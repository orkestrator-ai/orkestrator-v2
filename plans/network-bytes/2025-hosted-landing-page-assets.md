---
id: 2025
title: "Hosted site: a right-sized logo and its own stylesheet"
phase: 2
plan: "A-9"
status: done
depends_on: []
blocked_by: ""
owner: "build pipeline"
branch: "network-bytes-fixes-0ab6bb9ae73e-r1"
pr: "pending: the pull request this branch opens"
updated: 2026-12-12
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

- [x] Re-open each cited site on the current tree and record drift in Notes.
- [x] Build `apps/web-public` and record the transferred size of the logo and the CSS. Stop if both are under 20 KB compressed.
- [x] Serve the logo at the displayed size and its 2x, or as SVG.
- [x] Import only the stylesheet layers the page uses.

## Tests

- [x] A build test pins the landing page's CSS and logo sizes.

## Invariants to keep

- The page looks the same at desktop and narrow widths (screenshots before and after).

## Decisions

No material decisions: the change has one sensible form.

## Done when

- [x] Before and after sizes are in Notes with both screenshots.

## Validation

`mise run format:check`, `mise run lint`, `mise run typecheck`, and the owning tests through `mise run test:files`. No scenario suite applies. Review preparation runs `mise run test` once against the committed branch. Follow [Choosing validation for a change](../../docs/development/testing-guide.md#choosing-validation-for-a-change).

## Needs live evidence or user approval

- Deploying the site is the user's action; this ticket ends at the built output.

## Notes

2026-12-12, build pipeline (branch `network-bytes-fixes-0ab6bb9ae73e-r1`):

- **Drift.** As cited. `main.tsx` imported the renderer's whole stylesheet
  (`@/index.css`) and the connect page's `public.css` for every page, and
  `LandingPage.tsx`, `SiteChrome.tsx` and `PublicApp.tsx` all imported the
  512 px `logos/ork-logo2.png`, shown at 88, 36 and 46 px. The landing,
  Releases and mock-screen stylesheets use no Tailwind utility class and no
  renderer theme variable; they need only the reset and the `html`, `body`
  and `#root` rules.
- **Measured before** (`vite build`, files the landing page loads):
  stylesheet `index-*.css` 325,428 B raw, 48,237 B gzip, 37,922 B brotli;
  logo `ork-logo2-*.png` 40,158 B (36,564 B gzip). Both over the 20 KB stop
  line, so the work went ahead.
- **Change.** `src/site-base.css` takes Tailwind's preflight and the
  renderer's few base rules (body colours and font, focus ring, viewport
  lock, the connect placeholder) and is all `main.tsx` adds to the site's own
  stylesheets. `@/index.css` and `public.css` moved into `PublicApp.tsx`,
  which loads lazily with the connect page. The logo is
  `src/assets/ork-logo-176.webp`, a lossless 176 px WebP (twice the largest
  displayed size) made with
  `magick logos/ork-logo2.png -filter Lanczos -resize 176x176 -strip -define webp:lossless=true`.
- **Measured after:** stylesheet 36,999 B raw, 8,223 B gzip, 7,313 B brotli
  (−30.6 KB brotli); logo 7,376 B (−32.8 KB). The connect page's lazy
  stylesheet is 292,567 B raw (32,524 B brotli) and loads only on `/connect`.
- **Looks the same.** Screenshots of `/`, `/releases` and `/connect` at
  1440×900 and 390×844, before and after, differ in 19 to 41 pixels out of
  about 1.3 million per image (ImageMagick `compare -metric AE`), all in the
  resampled logo. Files: `output/visual-previews/site-{landing,releases,connect}-{before,after}-{1440,390}.png`
  in this worktree (git-ignored).
- **Test.** `src/landing-assets.test.ts` pins the entry's stylesheet imports,
  the base's single preflight import, the source size of what the entry
  loads (under 64 KB), and the logo's 176×176 lossless WebP under 12 KB.
- **Not done.** Deploying the hosted site is the user's step; this ticket ends at the built
  output and nothing was deployed.
