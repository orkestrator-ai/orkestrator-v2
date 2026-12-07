---
id: 1004
title: "Terminal resize during drags, find index, overlay paint"
phase: 1
plan: "IN-2, IN-4, IN-6c"
status: not-started
depends_on: []
blocked_by: ""
owner: ""
branch: ""
pr: ""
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

- [ ] Re-open each cited site on the current tree and record drift in Notes.
- [ ] **IN-2.** Remember the last columns and rows published for the session and skip the send when they are unchanged.
- [ ] **IN-2.** While sizes keep changing, send the resize on a short trailing timer (about 100 ms) and always send the final size. The local `fit()` stays per frame so the terminal follows the drag.
- [ ] **IN-2.** Confirm the size-claim path (`useTerminalSizeClaim`) still publishes on a click or input even when the size is unchanged, since a claim is about ownership, not size.
- [ ] **IN-4.** Start building the search index in idle slices when the find bar opens, and pass the query through `useDeferredValue` so the input paints before the matches.
- [ ] **IN-6c, overlay.** Remove `backdrop-blur-md` from the modal overlay class and compare the result with the current look.
- [ ] **IN-6c, animations.** Where the look can be kept, drive the working spinner with a `transform` rotation and the shimmer with a translated pseudo-element. Leave either as it is if the look would change.

## Tests

- [ ] A burst of resize observer callbacks with unchanged columns and rows sends no `terminal_resize`.
- [ ] A drag that changes the size many times sends far fewer resizes than frames, and the last one carries the final size.
- [ ] A terminal that is not the geometry owner still sends nothing, as today.
- [ ] Claiming the size on input still publishes.
- [ ] Typing the first find character renders the input before the matches are computed, and the matches are the same as before.
- [ ] The owning terminal and find tests still pass.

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

- [ ] The number of `terminal_resize` calls during a scripted splitter drag is recorded before and after in Notes.
- [ ] The overlay and animation images are in the pull request.

## Validation

`mise run format:check`, `mise run lint`, `mise run typecheck`, the owning
tests through `mise run test:files`, and `mise run test:browser`. On a
`dev:test` profile with `--fixture`, drag a splitter with a terminal running a
full-screen program and confirm it settles at the right size, at desktop and
narrow viewport. Review preparation runs `mise run test`.

## Notes

None yet.
