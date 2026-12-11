---
id: 2020
title: "Renderer: split the terminal font into text and icon files"
phase: 2
plan: "A-2"
status: not-started
depends_on: []
blocked_by: ""
owner: ""
branch: ""
pr: ""
updated: 2026-12-11
---

# 2020 · Renderer: split the terminal font into text and icon files

- **Report:** [A. What a client downloads](../../docs/reports/2026-12-11-network-bytes-review.md#a-what-a-client-downloads) (A-2)
- **Depends on:** none
- **Batch:** renderer build, with [1004](1004-compress-ttf-static-files.md), [2021](2021-settings-page-split-by-section.md), [2022](2022-merge-micro-chunks.md), [2023](2023-highlight-worker-es-format.md), [3006](3006-stable-chunk-names-across-releases.md), [3012](3012-monaco-typescript-worker-on-demand.md). See the [index](0000-index.md#batches).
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

- [ ] Re-open each cited site on the current tree and record drift in Notes.
- [ ] Subset each face into a text file and one icon file shared by both weights, with `unicode-range` on each `@font-face`.
- [ ] Put `local("FiraCode Nerd Font")` first in each `src`.
- [ ] Preload the text faces at idle; let the icon face load when a glyph in its range is first drawn.
- [ ] Check xterm's cell measurement and glyph atlas when the icon face arrives after the first paint, in the DOM and WebGL renderers.
- [ ] Record the subsetting command and the font licence file beside the outputs, so the split can be repeated on a font update.

## Tests

- [ ] A build test: the declared files exist, the ranges do not overlap, and their total is under a pinned size.
- [ ] A browser check that a prompt with a Nerd Font icon renders the icon at the right cell width after a cold load.

## Invariants to keep

- Terminal cell metrics are the same before and after the icon face loads.
- The content security policy's font sources are unchanged.

## Decisions

1. **When the icon file loads.**
   - **On first use, through `unicode-range` (recommended)**. Pros: a session that draws no icon never fetches it. Cons: the first icon may draw a frame late.
   - At idle with the text faces. Pros: no late glyph. Cons: keeps most of the 2 MB on every cold cache.

## Done when

- [ ] The idle font download on a cold cache is under 400 KB, with the file sizes in Notes, and screenshots of a terminal with icons before and after.

## Validation

`mise run format:check`, `mise run lint`, `mise run typecheck`, and the owning tests through `mise run test:files`. Scenario suites this area adds: `mise run test:browser` (browser-visible renderer flow). Review preparation runs `mise run test` once against the committed branch. Follow `AGENTS.md`, "Choosing validation for a change".

## Needs live evidence or user approval

- Rendering on iOS WebKit and in the packaged Electron window should be looked at once by a person.

## Notes

None yet.
