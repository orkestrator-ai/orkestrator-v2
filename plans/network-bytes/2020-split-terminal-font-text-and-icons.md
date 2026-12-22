---
id: 2020
title: "Renderer: split the terminal font into text and icon files"
phase: 2
plan: "A-2"
status: done
depends_on: []
blocked_by: ""
owner: "pipeline 87be225a (renderer build)"
branch: "network-bytes-renderer-957f8feef21b-r1"
pr: "renderer build batch (opened by its pipeline)"
updated: 2026-12-12
---

# 2020 · Renderer: split the terminal font into text and icon files

- **Report:** [A. What a client downloads](../../docs/reports/2026-12-11-network-bytes-review.md#a-what-a-client-downloads) (A-2)
- **Depends on:** none
- **Batch:** renderer build, with [2021](2021-settings-page-split-by-section.md), [2022](2022-merge-micro-chunks.md), [2023](2023-highlight-worker-es-format.md), [3006](3006-stable-chunk-names-across-releases.md), [3012](3012-monaco-typescript-worker-on-demand.md). See the [index](0000-index.md#batches).
- **Size:** M
- **Area:** `apps/web/src/index.css`, `apps/web/src/components/layout/startup-preloads.ts`, the font files under `apps/web`, terminal components. Read first: [terminal-latency.md](../../docs/development/terminal-latency.md), [renderer-security.md](../../docs/architecture/renderer-security.md).

## Goal

A cold cache downloads a few hundred kilobytes of terminal font, and the icon glyphs arrive only when one is drawn.

## Finding covered

| ID | What | Where | Size | Evidence |
| --- | --- | --- | --- | --- |
| A-2 | Two FiraCode Nerd Font faces of 1,068,980 and 1,073,488 B are declared and both are loaded at idle on every cold cache, whether or not a terminal opens. Of 11,969 codepoints 10,402 are private-use icons holding 91.7 % of the glyph bytes; the outlines are the same in both weights. | `apps/web/src/index.css:95-109`; `apps/web/src/components/layout/startup-preloads.ts:16-19` | 2.14 MB today; 100 to 150 KB per text face after the split (estimate) | checked for the declarations and file sizes |

Evidence labels are the report's: *checked* means the code path was re-read for the report, *reported* means it rests on one sub-review. Sizes are *measured*, *computed* or *estimate* as stated.

## Work

- [x] Re-open each cited site on the current tree and record drift in Notes.
- [x] Subset each face into a text file and one icon file shared by both weights, with `unicode-range` on each `@font-face`.
- [x] Put `local("FiraCode Nerd Font")` first in each `src`.
- [x] Preload the text faces at idle; let the icon face load when a glyph in its range is first drawn.
- [x] Check xterm's cell measurement and glyph atlas when the icon face arrives after the first paint, in the DOM and WebGL renderers.
- [x] Record the subsetting command and the font licence file beside the outputs, so the split can be repeated on a font update.

## Tests

- [x] A build test: the declared files exist, the ranges do not overlap, and their total is under a pinned size.
- [x] A browser check that a prompt with a Nerd Font icon renders the icon at the right cell width after a cold load.

## Invariants to keep

- Terminal cell metrics are the same before and after the icon face loads.
- The content security policy's font sources are unchanged.

## Decisions

1. **When the icon file loads.**
   - **On first use, through `unicode-range` (recommended)**. Pros: a session that draws no icon never fetches it. Cons: the first icon may draw a frame late.
   - At idle with the text faces. Pros: no late glyph. Cons: keeps most of the 2 MB on every cold cache.

## Done when

- [x] The idle font download on a cold cache is under 400 KB, with the file sizes in Notes, and screenshots of a terminal with icons before and after.

## Validation

`mise run format:check`, `mise run lint`, `mise run typecheck`, and the owning tests through `mise run test:files`. Scenario suites this area adds: `mise run test:browser` (browser-visible renderer flow). Review preparation runs `mise run test` once against the committed branch. Follow [Choosing validation for a change](../../docs/development/testing-guide.md#choosing-validation-for-a-change).

## Needs live evidence or user approval

- Rendering on iOS WebKit and in the packaged Electron window should be looked at once by a person.

## Notes

### 2026-12-12, renderer build batch

**Drift.** The faces are still declared at `apps/web/src/index.css:94-109` and
preloaded through `startTerminalFontPreload` in
`apps/web/src/components/layout/startup-preloads.ts:16-19`; sizes as reported
(1,068,980 and 1,073,488 B). The repository also holds the full TTFs
(`FiraCodeNerdFont-{Regular,Bold}.ttf`), unused by the build; they are now the
subsetting source. The cmap has 11,969 codepoints, 10,396 of them in the
private-use planes (the report's 10,402 counts a few more). No WebGL or canvas
renderer is installed (`@xterm/addon-webgl` is absent), so every terminal uses
xterm's DOM renderer.

**What changed.**

- `apps/web/scripts/subset-terminal-font.sh` makes three files from the TTFs
  with fontTools 4.69.1: a text file per weight (`U+0000-DFFF, U+EE00-EE0B,
  U+F900-EFFFF`) and one icon file (`U+E000-EDFF, U+EE0C-F8FF,
  U+F0000-10FFFF`) taken from the regular weight. 10,390 of the 10,396
  private-use outlines are the same in both weights; the other six are Fira
  Code's own spinner glyphs (U+EE06-EE0B), so U+EE00-EE0B stays in each text
  file. Vertical metrics, `head` bounds, tables and all 68 GSUB features
  (ligatures) are unchanged. The OFL licence is at
  `apps/web/src/assets/fonts/LICENSE`.
- `index.css` declares the text face per weight and the icon file once per
  weight, each with `unicode-range`. A single `font-weight: 400 700` icon face
  was tried first and failed in Chromium: it picks one weight group per
  request and combines `unicode-range` faces only when their other descriptors
  are equal, so `document.fonts.load("400 …")` returned no face and the
  regular text file was never fetched (the existing StartupShape test caught
  it). Both icon rules name one URL, fetched once.
- Each `src` lists the installed face first by its full and PostScript names
  (`local("FiraCode Nerd Font Reg"), local("FiraCodeNF-Reg")`, and the bold
  pair) rather than the family name the ticket gave: `local()` matches a face's
  full or PostScript name, so the family name matches no face in Chromium and
  could map the bold rule to the regular face elsewhere.
- The idle preload is unchanged: `document.fonts.load` with no text asks only
  for the faces covering a space, so it fetches the two text files.

**Sizes** (build-size baseline taken at `ba5c2c8e3`, before this batch):

| File | Before | After |
| --- | --- | --- |
| Regular | 1,068,980 B | 91,216 B (text) |
| Bold | 1,073,488 B | 95,956 B (text) |
| Icons | in both | 980,988 B, on first use only |
| Idle download on a cold cache | 2,142,468 B | 187,172 B |

**xterm.** Cell metrics come from the text face, and every icon has the same
1,200-unit advance as the text, so the grid does not change when the icon face
arrives; the DOM renderer redraws the row through `font-display: swap`. The
browser test checks the column count before and after, and that the two icons
and the text after them sit one cell apart.

**Tests.** `apps/web/src/lib/terminal-font-files.test.ts` (files exist,
ranges do not overlap within a weight, the script's ranges equal the
stylesheet's, text faces under 200,000 B, icon face under 1,000,000 B) and
`e2e/StartupShape.spec.ts` "a Nerd Font icon fetches the icon face on first
use and draws in one cell". Screenshots (not committed; `output/` is ignored):
`output/visual-previews/terminal-font-icons-before.png`,
`terminal-font-icons-after.png` and `terminal-xterm-nerd-icons-after.png`.

**Not checked here.** iOS WebKit and the packaged Electron window (listed
under *Needs live evidence*).
