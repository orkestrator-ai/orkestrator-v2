---
id: 1001
title: "Lazy features: preload, quiet fallbacks and right-shaped skeletons"
phase: 1
plan: "LZ-1, LZ-2, LZ-4, LZ-5"
status: not-started
depends_on: []
blocked_by: ""
owner: ""
branch: ""
pr: ""
updated: 2026-12-07
---

# 1001 · Lazy features: preload, quiet fallbacks and right-shaped skeletons

- **Report:** [LZ. Lazy features and loading states](../../docs/reports/2026-12-07-ui-responsiveness.md#lz-lazy-features-and-loading-states)
- **Depends on:** none
- **Blocks:** [2002](2002-startup-surface.md), [2003](2003-remembered-views.md), [3003](3003-startup-shape.md) (shared files)
- **Parallel with:** 1002, 1003, 1004, 1005, 2007
- **Size:** S
- **Area:** `apps/web`

## Goal

The first Cmd+K, the first Cmd+, and the first "New environment" open without
a loading overlay, and when a lazy pane does have to wait it shows a
placeholder of its own shape. The startup closure does not grow.

## Findings covered

| ID | What | Where | Evidence | Payoff |
| --- | --- | --- | --- | --- |
| LZ-1 | Only the agent tab is preloaded. The command palette, create-environment dialog, settings, launch dialogs and terminal host each load on first use. `preloadActionBarDialogs` exists but only a test calls it. The idle hook does nothing where `requestIdleCallback` is missing. | `apps/web/src/components/pane-layout/PaneLeafContainer.tsx:80-84`, `:193`; `components/layout/ActionBar.view.tsx:114-128`; `components/sidebar/LazyProjectSearchBar.tsx:18`, `:96-103`; `components/environments/LazyCreateEnvironmentFlowDialog.tsx:5`, `:18`; `components/layout/GlobalSettingsHost.tsx:8`, `:54-55`; `components/layout/AppDialogHost.tsx:50-57`, `:152`, `:197` | re-checked (preload sites); traced (dialog hosts) | High |
| LZ-2 | The lazy-dialog fallback shows with no delay, moves focus to Cancel and intercepts only Escape and Tab, so keys typed before the dialog mounts are lost. | `apps/web/src/components/LazyLoadBoundary.tsx:245-300` | re-checked | Medium–High |
| LZ-4 | The terminal host and the project board render nothing while their chunk loads. | `apps/web/src/components/terminal/LazyTerminalPortalHost.tsx:7`, `:32`; `components/layout/WorkspaceContent.tsx:43`, `:418`; `components/pane-layout/TabLaunchShimmer.tsx:16-20` | traced | Low–Medium |
| LZ-5 | `renderTabFallback` always draws the agent-shaped skeleton, so file, browser and graph tabs flash a composer outline. | `apps/web/src/components/pane-layout/PaneLeafContainer.tsx:252-259` | re-checked | Low |

## Work

- [ ] Re-open each cited site on the current tree and record drift in Notes.
- [ ] **LZ-1, idle list.** After the first paint, when the window is idle, preload in this order: command palette, create-environment dialog, terminal host, launch and review dialogs (call the existing `preloadActionBarDialogs`), settings. Give the idle hook a timer fallback for hosts without `requestIdleCallback`. Load one chunk at a time so the list never competes with user work.
- [ ] **LZ-1, intent.** Preload on `pointerenter`, `focus` and `pointerdown` of each trigger, as `AgentInfoTrigger.tsx:39-40` already does for the agent info popover. For Cmd+K and Cmd+, the idle list is the only preload, since a shortcut gives no warning.
- [ ] **LZ-1, plain `lazy`.** Where a boundary uses plain `lazy()`, move it to `lazyWithPreload` (`components/lazy-with-preload.ts`) so a preloaded chunk does not suspend on first mount.
- [ ] **LZ-1, data saving.** Skip the idle list when the browser reports a data-saving or very slow connection; keep intent preload.
- [ ] **LZ-2, delay.** Show the overlay only after about 150 ms, so a load that finishes sooner shows nothing.
- [ ] **LZ-2, keys.** For the command palette, buffer printable keys typed while the chunk loads and replay them into the input when it mounts. While the overlay is up, do not let Space or Enter reach Cancel unless the user moved focus to it.
- [ ] **LZ-4.** Use the terminal surface of `TabLaunchShimmer` for the terminal host. Give the project board a column placeholder (use the shared skeleton from 1005 if it has merged; a local one otherwise).
- [ ] **LZ-5.** Pass the surface that matches the tab type to `renderTabFallback`.

## Tests

- [ ] The idle list requests each chunk once, in order, and requests nothing before the first paint.
- [ ] With no `requestIdleCallback`, the list still runs through the timer fallback.
- [ ] Hovering or focusing a trigger starts its chunk's load.
- [ ] A dialog whose chunk is already loaded opens with no fallback rendered.
- [ ] A load that settles inside the delay never renders the overlay; a slower one renders it after the delay.
- [ ] Keys typed while the palette loads appear in its input once it mounts.
- [ ] The existing focus-return tests for cancel still pass.
- [ ] A file tab's fallback is not the agent surface.
- [ ] `apps/web/src/startup-closure.test.ts` passes with its budget unchanged.

## Invariants to keep

- The startup closure budget is not raised. Preloading is a dynamic import after the first paint, never a static import.
- A chunk that fails to load still reaches the existing error fallback and its reload action.
- The overlay's cancel still returns focus to where it was.
- Preloading a chunk must not run any backend read. It loads code only.

## Decisions

1. **What starts the preload.**
   - Idle after first paint, plus intent on the trigger (recommended): covers keyboard shortcuts, which give no warning, and costs nothing during startup.
   - Intent only: no extra parse for features a user never opens. Con: Cmd+K and Cmd+, still pay on first use.
   - Preload at startup: simplest. Con: it undoes the startup-closure work of efficiency items 2003 and 2011.
2. **How long to hold back the overlay.**
   - About 150 ms (recommended): below what reads as a stall, long enough for a local file read and parse.
   - No delay, as today: the overlay flashes on every fast load.

## Done when

- [ ] On a warm desktop profile, the first Cmd+K, the first settings open and the first "New environment" show no loading overlay, recorded with before and after images.
- [ ] The startup closure figures (`apps/web/scripts/startup-closure.ts` over a manifest build) are recorded in Notes and are not larger than before.

## Validation

`mise run format:check`, `mise run lint`, `mise run typecheck`, the owning
tests through `mise run test:files`, and `mise run test:browser` because
renderer flows are touched. Follow the frontend-to-browser cycle in
`AGENTS.md` on an isolated `dev:test` profile with `--fixture`. Review
preparation runs `mise run test`.

## Notes

None yet.
