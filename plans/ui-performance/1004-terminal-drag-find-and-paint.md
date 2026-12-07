---
id: 1004
title: "Terminal resize during drags, find index, overlay paint"
phase: 1
plan: "IN-2, IN-4, IN-6c"
status: done
depends_on: []
blocked_by: ""
owner: ""
branch: "20261207-203103-29e61dfb19cc"
pr: "pending: the pull request opened from this branch by its build pipeline"
updated: 2026-12-07
---

# 1004 · Terminal resize during drags, find index, overlay paint

- **Report:** [IN. Typing, resizing and streaming](../../docs/reports/2026-12-07-ui-responsiveness.md#in-typing-resizing-and-streaming)
- **Depends on:** none
- **Blocks:** [3001](3001-environment-keep-alive.md), [3004](3004-experiments.md) (shared files)
- **Parallel with:** 1001, 1002, 1003, 1005, 2007
- **Size:** S
- **Area:** `apps/web/src/components/terminal`, `components/chat`, `components/ui`

## Goal

Dragging a splitter, the sidebar edge or the window with a terminal visible
stays smooth, the first character typed into transcript find does not stall,
and opening a modal does not blur the whole window.

## Findings covered

| ID | What | Where | Evidence | Payoff |
| --- | --- | --- | --- | --- |
| IN-2 | The resize observer schedules a fit for the next frame; each frame calls `fit()` and publishes the geometry, which sends `terminal_resize`. Nothing on the renderer side checks that the columns and rows changed. The backend resizes its headless terminal and schedules a checkpoint per call. | `apps/web/src/components/terminal/PersistentTerminal.tsx:1326-1336`, `:1353-1364`, `:1775`; `apps/web/src/lib/terminal-geometry-owner.ts`; `apps/web/src/hooks/useTerminal.ts:1300-1325`; `apps/backend/src/core/terminals/history.ts:1406-1441` | re-checked (renderer); traced (backend) | Medium |
| IN-4 | Transcript find computes its matches in a render-time `useMemo` that indexes every row's text when the query first becomes non-empty, with no debounce or deferral. | `apps/web/src/components/chat/AgentChatFind.tsx:140-146`; `components/chat/agent-chat-search-index.ts:26-52`; `apps/web/src/lib/chat/rich-markdown/markdown-search.ts:256` | re-checked (the memo); traced (the index) | Low–Medium |
| IN-6c | Every modal overlay blurs the whole window under a 75% black layer. The working spinner animates a custom property feeding a conic gradient, and the shimmer animates `background-position`. That these cannot run on the compositor is inferred from general browser behaviour. | `apps/web/src/components/ui/modal-theme.ts:1`; `apps/web/src/index.css:738`, `:1005`, `:1063` | re-checked (the overlay); traced (the animations) | Low |

## Work

- [x] Re-open each cited site on the current tree and record drift in Notes.
- [x] **IN-2.** Remember the last columns and rows published for the session and skip the send when they are unchanged.
- [x] **IN-2.** While sizes keep changing, send the resize on a short trailing timer (about 100 ms) and always send the final size. The local `fit()` stays per frame so the terminal follows the drag.
- [x] **IN-2.** Confirm the size-claim path (`useTerminalSizeClaim`) still publishes on a click or input even when the size is unchanged, since a claim is about ownership, not size.
- [x] **IN-4.** Start building the search index in idle slices when the find bar opens, and pass the query through `useDeferredValue` so the input paints before the matches.
- [x] **IN-6c, overlay.** Remove `backdrop-blur-md` from the modal overlay class and compare the result with the current look.
- [x] **IN-6c, animations.** Where the look can be kept, drive the working spinner with a `transform` rotation and the shimmer with a translated pseudo-element. Leave either as it is if the look would change.

## Tests

- [x] A burst of resize observer callbacks with unchanged columns and rows sends no `terminal_resize`.
- [x] A drag that changes the size many times sends far fewer resizes than frames, and the last one carries the final size.
- [x] A terminal that is not the geometry owner still sends nothing, as today.
- [x] Claiming the size on input still publishes.
- [x] Typing the first find character renders the input before the matches are computed, and the matches are the same as before.
- [x] The owning terminal and find tests still pass.

## Invariants to keep

- The backend's terminal size is always the last size the owning window laid out. Throttling may delay a resize; it may not drop the final one.
- Background windows still do not fight over one shared PTY size (`terminal-geometry-owner.ts`).
- Find results are identical; only when they are computed changes.
- IN-6c is a visual change: before and after images of an open dialog and of the two animations, per `AGENTS.md`. Check `DESIGN.md` before changing either animation.

## Decisions

1. **IN-2, how to send resizes during a drag.**
   - Skip unchanged sizes and send changed ones on a trailing timer (recommended): the fewest backend resizes and redraws, with the final size guaranteed.
   - Skip unchanged sizes only: the smallest change. Con: a drag across many column widths still sends one resize per change.
2. **IN-6c, the overlay blur.**
   - Remove the blur and keep the 75% black layer (recommended): the layer already hides most of what the blur softens.
   - Keep the blur: no visual change, and the paint cost stays. Take this if the comparison images show a clear loss.

## Done when

- [x] The number of `terminal_resize` calls during a scripted splitter drag is recorded before and after in Notes.
- [x] The overlay and animation images are in the pull request.

## Validation

`mise run format:check`, `mise run lint`, `mise run typecheck`, the owning
tests through `mise run test:files`, and `mise run test:browser`. On a
`dev:test` profile with `--fixture`, drag a splitter with a terminal running a
full-screen program and confirm it settles at the right size, at desktop and
narrow viewport. Review preparation runs `mise run test`.

## Notes

### Re-check of the cited sites (2026-12-07, `main` at `8c206a56f`)

- **IN-2.** No drift. `PersistentTerminal.tsx` still published from
  `scheduleFit` (lines 1353-1364) through `publishTerminalGeometry`
  (1326-1336) for every resize observer, window `resize` and window `focus`
  callback (1767-1787), with no size comparison. `useTerminal.ts` sends
  `terminal_resize` / `local_terminal_resize` from `applyResize` (1300) and
  the backend's `resize` (`history.ts:1406`) resizes the headless terminal
  each call. Measured on a `dev:test` profile: one resize per frame in which
  the pane's width changed.
- **IN-4.** No drift. The matches were a render-time `useMemo`
  (`AgentChatFind.tsx:140-146`) keyed on the live query.
- **IN-6c.** Partly drifted. The overlay still carried `backdrop-blur-md`
  (`modal-theme.ts:1`). The working spinner already turned with a
  `transform` for the circle (a local environment); only the square (a
  container, and the coordinator's tab outline) animated the conic
  gradient's angle through `@property`. The shimmers animate
  `background-position` as reported (`index.css:738`).

### What was done

- **IN-2.** `lib/terminal-resize-coalescer.ts` sits between the per-frame fit
  and the PTY resize. It skips a size equal to the last one this view gave
  the PTY, sends the first change after a quiet period at once, and sends
  later changes on a trailing timer of 100 ms (`TERMINAL_RESIZE_INTERVAL_MS`)
  that always carries the latest size. The fit itself still runs every frame.
  Ownership is unchanged: the send goes through
  `publishTerminalGeometryIfOwned`, and only a size actually published is
  remembered, so a window that is not the owner sends nothing and keeps
  trying, as before. The visibility redraw's bounce reports its sizes to the
  coalescer and is not throttled. The remembered size is forgotten when the
  session or ownership changes and when the window regains focus, so those
  publish even an unchanged size, as they did. The size claim
  (`useTerminalSizeClaim`) is untouched and still publishes on a click or
  input at an unchanged size (tested).
- **IN-4.** The find bar reads the rows' search text into its index in idle
  slices from the moment it opens (`AgentChatSearchIndex.prepare`, driven by
  `requestIdleCallback`, or a 16 ms timeout where there is none). Rows with an
  artifact part are left to `texts()`, which tracks their body revision. The
  matches are computed from `useDeferredValue(query)`, so the keystroke
  renders first. The hook returns the deferred query as `searchQuery`; the
  highlighter, document find and result label use it, so they always describe
  the matches on screen. The idle-scheduling helper moved from
  `terminal-background-writes.ts` to `lib/idle-scheduling.ts` for both users.
- **IN-6c, overlay.** Decision 2, recommended option: `backdrop-blur-md` is
  removed from `MODAL_OVERLAY_CLASS_NAME` and the 75% black layer stays. The
  sheet's `backdrop-blur-none` override went with it. `DESIGN.md` and
  `.impeccable/design.json` no longer describe the scrim as blurred.
- **IN-6c, animations.** The square ring now clips a conic layer twice its
  width that turns with a `transform`; the ring keeps the frame mask and
  clips the rounded corners. Rotating a conic gradient about its centre is
  the same picture as moving its start angle: key frames at eight points of
  the 1.2 s loop, rendered in headless Chromium from the old and new rules,
  differ in at most 8 pixels per frame (anti-aliasing at the gradient's
  seam) for the 16 px marker, a 48 px marker and a 150 x 28 tab outline. The
  `@property --environment-working-angle` is gone. Because the square's
  animation now runs on `::before`, `useTimelineSyncedAnimations` reads
  `getAnimations({ subtree: true })` so square spinners still turn in step,
  and the `EnvironmentStatusMarker` and `CoordinatorActivity` browser specs
  read the pseudo-element's animation and check the ring's own clip. The
  shimmers were left as
  they are: their band is a gradient clipped to the glyphs
  (`background-clip: text`), which a translated pseudo-element cannot
  reproduce without painting the band between the letters too.

### `terminal_resize` count during a scripted drag

Profile `dev:test --fixture --headless --no-agent-credentials`, one local
environment running `top -d 1` in its terminal. Playwright drags the splitter
between the terminal and the file panel in 60 mouse steps over about 2 s and
counts `local_terminal_resize` commands at the gateway. "Before" is this
branch with `PersistentTerminal.tsx` reverted to `main`.

| Viewport | Drag | Frames where the pane width changed | Resizes before | Resizes after | Final size sent | `stty size` after the drag |
| --- | --- | --- | --- | --- | --- | --- |
| 1440 x 900 | 76 to 27 columns | 60 | 60 (two runs) | 21 (three runs) | 27 x 38 | 38 27 |
| 820 x 900, sidebar hidden | 60 to 34 columns | 60 | 60 | 20 (two runs) | 34 x 38 | 38 34 |

In every run the last resize carried the final size, `top` redrew at the new
width, and the shell's `stty size` matched it.
