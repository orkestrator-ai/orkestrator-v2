---
id: 1001
title: "Lazy features: preload, quiet fallbacks and right-shaped skeletons"
phase: 1
plan: "LZ-1, LZ-2, LZ-4, LZ-5"
status: done
depends_on: []
blocked_by: ""
owner: "build pipeline"
branch: "ui-performance-5acb54a79df7-r1"
pr: "#2688"
updated: 2026-12-08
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
| LZ-1 | Only the agent tab is preloaded. The command palette, create-environment dialog, settings, launch dialogs and terminal host each load on first use. The baseline toolbar preload helper had only a test caller. The idle hook does nothing where `requestIdleCallback` is missing. | `apps/web/src/components/pane-layout/PaneLeafContainer.tsx:80-84`, `:193`; `components/layout/ActionBar.view.tsx:114-128`; `components/sidebar/LazyProjectSearchBar.tsx:18`, `:96-103`; `components/environments/LazyCreateEnvironmentFlowDialog.tsx:5`, `:18`; `components/layout/GlobalSettingsHost.tsx:8`, `:54-55`; `components/layout/AppDialogHost.tsx:50-57`, `:152`, `:197` | re-checked (preload sites); traced (dialog hosts) | High |
| LZ-2 | The lazy-dialog fallback shows with no delay, moves focus to Cancel and intercepts only Escape and Tab, so keys typed before the dialog mounts are lost. | `apps/web/src/components/LazyLoadBoundary.tsx:245-300` | re-checked | Medium–High |
| LZ-4 | The terminal host and the project board render nothing while their chunk loads. | `apps/web/src/components/terminal/LazyTerminalPortalHost.tsx:7`, `:32`; `components/layout/WorkspaceContent.tsx:43`, `:418`; `components/pane-layout/TabLaunchShimmer.tsx:16-20` | traced | Low–Medium |
| LZ-5 | `renderTabFallback` always draws the agent-shaped skeleton, so file, browser and graph tabs flash a composer outline. | `apps/web/src/components/pane-layout/PaneLeafContainer.tsx:252-259` | re-checked | Low |

## Work

- [x] Re-open each cited site on the current tree and record drift in Notes.
- [x] **LZ-1, idle list.** After the first paint, when the window is idle, preload in this order: command palette, create-environment dialog, terminal host, launch and review dialogs (one idle entry per import), Settings, then Open file. Give the idle hook a timer fallback for hosts without `requestIdleCallback`. Load one chunk at a time so the list never competes with user work.
- [x] **LZ-1, intent.** Preload on `pointerenter`, `focus` and `pointerdown` of each trigger, as `AgentInfoTrigger.tsx:39-40` already does for the agent info popover. For Cmd+K and Cmd+, the idle list is the only preload, since a shortcut gives no warning.
- [x] **LZ-1, plain `lazy`.** Where a boundary uses plain `lazy()`, move it to `lazyWithPreload` (`components/lazy-with-preload.ts`) so a preloaded chunk does not suspend on first mount.
- [x] **LZ-1, data saving.** Skip the idle list when the browser reports a data-saving or very slow connection; keep intent preload.
- [x] **LZ-2, delay.** Show the overlay only after about 150 ms, so a load that finishes sooner shows nothing.
- [x] **LZ-2, keys.** For the command palette, buffer printable keys typed while the chunk loads and replay them into the input when it mounts. While the overlay is up, do not let Space or Enter reach Cancel unless the user moved focus to it.
- [x] **LZ-4.** Use the terminal surface of `TabLaunchShimmer` for the terminal host. Give the project board a column placeholder (use the shared skeleton from 1005 if it has merged; a local one otherwise).
- [x] **LZ-5.** Pass the surface that matches the tab type to `renderTabFallback`.

## Tests

- [x] The idle list requests each chunk once, in order, and requests nothing before the first paint.
- [x] With no `requestIdleCallback`, the list still runs through the timer fallback.
- [x] Hovering or focusing a trigger starts its chunk's load.
- [x] A dialog whose chunk is already loaded opens with no fallback rendered.
- [x] A load that settles inside the delay never renders the overlay; a slower one renders it after the delay.
- [x] Keys typed while the palette loads appear in its input once it mounts.
- [x] The existing focus-return tests for cancel still pass.
- [x] A file tab's fallback is not the agent surface.
- [x] `apps/web/src/startup-closure.test.ts` passes with its budget unchanged.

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

- [x] On a warm desktop profile, the first Cmd+K, the first settings open and the first "New environment" show no loading overlay, recorded with before and after images.
- [x] The startup JavaScript bytes and gzip bytes (`apps/web/scripts/startup-closure.ts` over a manifest build) are recorded in Notes and are no larger than before.
- [x] Record the pull request in this item and its index row once it exists. Recorded 2026-12-08: #2688.

## Validation

`mise run format:check`, `mise run lint`, `mise run typecheck`, the owning
tests through `mise run test:files`, and `mise run test:browser` because
renderer flows are touched. Follow the frontend-to-browser cycle in
`AGENTS.md` on an isolated `dev:test` profile with `--fixture`. Review
preparation runs `mise run test`.

## Notes

### 2026-12-07, build

**Re-check of the cited sites.** Every site was re-opened on `main` at
`8c206a56f`; none had drifted. `preloadAgentNativeTab` was still at
`PaneLeafContainer.tsx:80-84` (returning early without
`requestIdleCallback`), the baseline toolbar preload helper at
`ActionBar.view.tsx:128` with only a test caller, the
plain `lazy()` boundaries at the cited lines, the fallback at
`LazyLoadBoundary.tsx:245-300`, and `renderTabFallback` at
`PaneLeafContainer.tsx:252-259` drawing `<TabLaunchShimmer />` (agent) for
every tab.

**What was built.**

- `lib/idle-preload.ts`: `whenIdle` (`requestIdleCallback`, else a
  1,000 ms timer), `runIdlePreloads` (waits for the next paint, then fetches
  one entry per idle period and only after the previous one settled; skipped
  when `navigator.connection` reports `saveData` or a `2g`/`slow-2g`
  connection; returns a stop), and `intentPreloadHandlers`
  (`pointerenter`, `focus`, `pointerdown`).
- `components/layout/startup-preloads.ts`: the idle list in the plan's order
  (palette, New environment, terminal host, `ACTION_BAR_DIALOGS` entries,
  Settings, then Open file). `AppShell` runs it from an effect, so it starts after the first
  commit and stops on unmount.
- Intent preload on the palette, New environment (including the project
  context menu), Settings, design and graph launchers, and the Code review,
  Multi Review, Run commands, PR and resolve toolbar buttons. Toolbar
  pointerdown also runs the existing long-press handler.
- `lazy()` to `lazyWithPreload` for every boundary this item touches: the
  palette, New environment, Settings (moved to `lazy-settings-page.ts` so
  its trigger can preload it without importing the host), environment and
  repository settings (both hosts), the design and graph launch dialogs,
  the terminal host, the project board and the pane tabs.
- `LazyDialogLoadingFallback` waits 150 ms and displays its loading status
  only if the import is still pending. It handles Escape and activation
  keys only while focus is inside. The command palette captures committed
  text through a temporary input and moves it into search when it mounts.
- `TabLaunchShimmer` gains `file`, `browser` and `graph` shapes;
  `renderTabFallback` takes the tab's shape (chat tabs keep the agent one;
  pull request, key information, Multi Review, auto pipeline and design
  tabs use `page`). The terminal host's fallback portals the terminal shape
  into each pane whose selected tab is a terminal. The project board gets
  a local `ProjectBoardPlaceholder` (columns of card outlines); 1005 had not
  merged.

**Startup closure.** Built from `apps/web` with
`bunx vite build --manifest --outDir <dir>` and measured from the repository root with
`bun ./apps/web/scripts/startup-closure.ts <dir>`, before on `8c206a56f` and after
on this branch:

| | Chunks | Bytes | Gzip | Source modules | Source bytes |
| --- | --- | --- | --- | --- | --- |
| Before | 127 | 2,780,276 | 881,260 | 946 | 8,110,077 |
| Reviewed build | 127 | 2,785,252 | 883,176 | 950 | 8,129,116 |

The budget in `startup-closure.test.ts` (965 modules, 8,230,000 source
bytes) is unchanged. The four new startup modules are `idle-preload.ts`,
`startup-preloads.ts`, `lazy-settings-page.ts` and
`ProjectBoardPlaceholder.tsx`; no on-demand module entered the graph.

**Review fixes.** The Merge PR dialog, non-target-branch confirmation and
file search contents now load on demand. The Merge PR button and the
auto-merge toggle preload on intent. The Open file shortcut remains
registered with the shell, and its dialog warms after Settings. The
source-graph guard covers all three deferred modules.

The review-fix manifest loads 132 chunks and 2,775,190 JavaScript bytes
(880,336 gzip), which is 5,086 fewer bytes and 924 fewer gzip bytes than
the recorded baseline. The chunk count rose by five. The source graph contains 947 modules and
8,100,883 source bytes. The item remains in
progress until the shipping pull request supplies its reference.

**Real-stack check** (isolated `dev:test` profile with `--fixture`, headless
Chromium, 1440×900). The idle list requested its chunks after first
contentful paint (776 ms) and in order: palette 1,155 ms, New environment
1,209 ms, terminal host 1,392 ms, the three launch dialogs 1,448 ms,
Settings 1,461 ms. The first ⌘K, ⌘, and New environment then rendered their
dialogs within 60 ms, and a DOM observer saw no loading overlay (not even
the pending sink) on any of them. With the palette's chunk held back by a
route, the overlay appeared after the delay, and `fix` typed while it
loaded was in the palette's field once the chunk arrived. Images are in the
pull request.

**Decisions.** Both follow the plan's recommended options: idle after first
paint plus intent on the trigger, and a 150 ms delay. The timer fallback
waits 1,000 ms per step so a host without `requestIdleCallback` leaves the
first second to startup work.

### 2026-12-08, close-out

The work merged to `main` in #2688 (`f30dc91ae`), so the item is done and
its `pr` field and index row name that pull request.
