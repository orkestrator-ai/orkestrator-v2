# UI responsiveness review: making the app feel faster

Date: 2026-12-07. Checked against `main` at `12ea98d9a` (release 2.40.0 plus
the efficiency work merged since).

Work items: [`plans/ui-performance/`](../../plans/ui-performance/0000-index.md),
16 items in 3 phases. Every finding below is assigned to one of them.

This review asks one question: **where does a user wait, and could they see
something sooner?** It covers the time from launch to a usable window, the
time from a click to the new view, the time from an action to its first
acknowledgement, what lazy features show while they load, how the app responds
while the user types or drags, and how much data the backend sends for a
screen that shows little of it.

It is a companion to the
[efficiency review of 2026-12-05](2026-12-05-efficiency.md), not a repeat of
it. That review measured cost: CPU, I/O, process spawns, re-renders, bundle
size. Almost all of its work items have merged
([board](../../plans/efficiency/0000-index.md)). This review looks at what
those items did not: ordering, feedback, placeholders and payload shape. Where
a finding here touches one of that report's findings, it says so.

Nothing in this report reduces functionality or moves authority out of the
backend. Every proposal changes when something is shown, or how much is sent,
and keeps what is finally shown the same.

## Contents

- [Scope and method](#scope-and-method)
- [Summary](#summary)
- [Top opportunities](#top-opportunities)
- [Findings](#findings)
  - [LA. Launch and first screen](#la-launch-and-first-screen)
  - [NV. Navigation: environments, projects, tabs and panels](#nv-navigation-environments-projects-tabs-and-panels)
  - [FB. Feedback on user actions](#fb-feedback-on-user-actions)
  - [LZ. Lazy features and loading states](#lz-lazy-features-and-loading-states)
  - [IN. Typing, resizing and streaming](#in-typing-resizing-and-streaming)
  - [PL. Data sent from the backend](#pl-data-sent-from-the-backend)
- [Already done well](#already-done-well)
- [Suggested order of work](#suggested-order-of-work)
- [Rules every change must keep](#rules-every-change-must-keep)
- [Measuring before and after](#measuring-before-and-after)
- [Not covered](#not-covered)

## Scope and method

Six areas were read in parallel, one reader each: launch and first paint;
navigation; feedback on actions; lazy boundaries and loading states;
main-thread responsiveness during interaction; and backend-to-renderer
payloads. Each reader was given the efficiency review and its work items, told
not to re-report merged work, and required to cite code it had opened and to
look for the mitigation that would make a finding false.

**Nothing was run, built or profiled for this review.** There are no launch
timings, frame timings or payload sizes taken by it. The few figures quoted
come from the repository's own documents and are cited where used. Every
"what the user feels" statement is reasoned from the code, so treat the
ratings as an order for measurement, not as measured gains.

Evidence labels:

- **[re-checked]**: after the reader reported it, the cited code was opened a
  second time for this report and the mechanism confirmed.
- No label: traced by one reader with file and line citations, not opened a
  second time.
- **Inferred** is written out wherever a step was reasoned and not read.

Ratings:

- **Payoff.** High: felt on every launch or on the most common interactions.
  Medium: felt often, or strongly but only on some paths (first open, remote
  clients, long transcripts). Low: occasional or slight.
- **Size.** Small: one or two files. Medium: several files or a small new
  mechanism. Large: a structural change that needs a measurement first.

Finding IDs use two letters per area (`LA-1`, `NV-1`, …) so they cannot be
confused with the efficiency review's one-letter IDs (`R-1`, `U-2`, …).

Paths are relative to the repository root. The renderer is `apps/web/src/`.
A "round trip" is one request to the backend: an IPC call for the desktop
window on its own machine, and an HTTP request for a browser client or a
window viewing another machine, where it can take 50 to 300 ms.

## Summary

The renderer already does the hard parts well. Chat transcripts are shown from
memory and then revalidated, selection changes are synchronous, pane layout
actions are local-first, hashed assets are cached for ever, and the sidebar
paints from a saved snapshot. The waits that remain fall into six groups.

1. **The shell is painted, then covered.** On every launch a full-screen
   overlay ("Checking Docker availability…", and on macOS "Checking macOS file
   access…" before it) sits over a sidebar that has already painted from its
   snapshot. The first React render also waits up to 2 s for a model catalogue
   it does not need, and the main window has no background colour or static
   frame, so the first thing drawn is an empty window (LA-1 to LA-4).
2. **Only one environment is mounted.** Switching to another environment and
   back rebuilds every agent tab, replays every terminal from a snapshot and
   reloads every file tab behind a spinner. A first visit to an environment
   waits on two reads in series before any tab appears, and nothing is
   prefetched when the pointer shows intent (NV-1, NV-3, NV-4, NV-6).
3. **Some actions wait for the backend before acknowledging.** A sent prompt
   appears in the transcript at once, but the composer keeps the text and
   locks until the dispatch is accepted. Stop, the model and mode pickers,
   closing a tab, creating an environment and creating a Kanban ticket all
   show nothing until a round trip returns (FB-1 to FB-7).
4. **Lazy features pay on first open.** The efficiency work moved the command
   palette, the create-environment dialog, settings and the launch dialogs
   behind lazy imports. Only the agent tab is preloaded, so the first
   Cmd+K, the first Cmd+, and the first "New environment" each show a blurred
   overlay, and keys typed during it are lost. Opening a file passes through
   four loading stages in series (LZ-1 to LZ-3).
5. **Typing and dragging share the main thread with everything else.** Each
   keystroke in the composer re-renders the 5,304-line tab controller. Each
   animation frame of a splitter drag refits the terminal and sends a resize
   to the backend. The renderer has no `startTransition` anywhere (IN-1, IN-2,
   IN-5).
6. **Some reads send more than the screen needs.** Ten list commands can
   answer "unchanged" but the renderer never asks them to, so a reload
   re-downloads lists its snapshot already holds. The build-pipeline list
   sends full records (122 to 212 KB each, by the repository's own
   measurement) for every project at mount. One Kanban ticket change re-reads
   the whole board (PL-1 to PL-3).

The loading states themselves are uneven: 206 renderer files use a spinner,
three use a skeleton, and there is no shared skeleton or delayed-spinner
primitive (counted for this review with `rg`, tests excluded).

## Top opportunities

Ordered by expected payoff for the effort.

| # | Finding | Payoff | Size | What the user gains |
| --- | --- | --- | --- | --- |
| 1 | LA-1: replace the full-screen startup checks with a non-blocking indicator | High | Medium | The sidebar is visible and clickable at the first frame of every launch. |
| 2 | LZ-1, LZ-2: preload lazy dialogs when idle and on intent; stop the overlay swallowing keys | High | Small | First Cmd+K, settings and "New environment" open without an overlay. |
| 3 | FB-1, FB-2: clear and unlock the composer at send | High | Small–Medium | The next prompt can be typed while the first is dispatched. |
| 4 | NV-1: keep the last few environments mounted, or make re-attach cheap | High | Medium–Large | Switching back to an environment shows it as it was left. |
| 5 | IN-1: give the composer its own component | High | Medium | Typing stays smooth while a turn streams. |
| 6 | FB-3, FB-4: acknowledge Stop; make the model and mode pickers optimistic | Medium–High | Small | Stop and picker changes respond in the same frame. |
| 7 | NV-2: show the Coordinator's last snapshot | Medium–High | Small–Medium | The default project tab stops opening on a spinner. |
| 8 | LA-2, LA-3: static frame in `index.html`; window background colour | Medium | Small | No empty or white window at launch; the browser client shows the app frame at once. |
| 9 | PL-1: send known revisions on boot reads | Medium–High for reloads and remote clients | Medium | A reload confirms its snapshot and downloads only what changed. |
| 10 | NV-3, NV-4, NV-6: prefetch on hover; read the transcript beside the adopt; select on pointer-down | Medium | Small–Medium | A first visit to an environment or tab is one wait shorter. |
| 11 | IN-2: send a terminal resize only when the size changed | Medium | Small | Splitter and window drags stop stuttering with a terminal visible. |
| 12 | PL-2: list build pipelines without their detail | Medium | Small | Less to download and decode at mount, per project. |
| 13 | LZ-3: start Monaco with the file read | Medium | Small–Medium | A file opens through one placeholder, not four. |
| 14 | FB-5, FB-6, FB-7: close tabs, close the create dialog and add Kanban tickets optimistically | Medium | Small each | These actions respond in the same frame. |
| 15 | NV-5, LZ-4, LZ-5, LZ-6: keep the file tree; fix blank and wrong-shaped fallbacks; gate empty states on "loaded" | Medium | Small each | No flicker of spinner, empty state or wrong skeleton. |
| 16 | LA-4: do not wait for the model catalogue before the first render | Medium | Small | One round trip fewer before the first paint. |
| 17 | PL-3: per-ticket Kanban reads | Medium | Medium | A ticket edit updates one card. |
| 18 | LZ-7: shared skeleton and delayed-spinner primitives | Medium, cumulative | Small | Fast loads stop flashing spinners; slow ones hold their layout. |

## Findings

### LA. Launch and first screen

What the user sees today, in order. Desktop: (1) a window with no background
colour set; (2) centred text, "Starting Orkestrator… Connecting to your
workspace…", once the entry chunk and stylesheet have loaded; (3) the same
text again after the document is loaded a second time when the backend is
ready; (4) the React shell, covered by one to three full-screen checks; (5)
the sidebar from its snapshot with a project-list preview in the main area;
(6) the real workspace. Browser client: the sign-in form, then an empty dark
page, then steps 4 to 6.

Efficiency item 3005 moved the first window earlier by about 0.8 to 1 s. Its
notes record that the workspace still mounts about 1.4 to 1.9 s after the
connection initialises, and that this was outside its scope
(`plans/efficiency/3005-window-during-backend-start.md:173-175`). The findings
below are about that remaining gap.

#### LA-1 Full-screen startup checks cover a shell that has already painted **[re-checked]**

- **Where:** `apps/web/src/App.tsx:268-273` (`dockerAvailable` starts `null`,
  the check status starts `"checking"`), `:556-563`, `:1000-1026` (opaque
  permission blocker), `:1192-1205` (blurred Docker overlay), `:1208-1215`
  (blurred CLI overlay);
  `apps/backend/src/core/commands/registry-docker.ts:146-161`, `:195-199`.
- **Today:** from the first React render until `check_docker` answers, a
  `fixed inset-0` overlay with a spinner covers the window. `check_docker`
  runs `docker info` with a 10 s timeout and no cache. On macOS the Docker
  check does not start until the renderer has repeated the file-access probe
  that the main process already ran before it started the backend
  (`apps/desktop/electron/main.ts:1559-1587`, not re-checked), and that probe
  has its own opaque full-screen state. A third overlay can follow for the CLI
  check.
- **What the user feels:** the sidebar and the snapshot preview are ready, but
  nothing can be read clearly or clicked until Docker has answered. On a host
  where the Docker daemon is slow to respond this is the longest wait of the
  launch.
- **Change:** show the shell at once. Pass the main process's probe result to
  the renderer so it is not repeated when every permission is granted. Replace
  the Docker and CLI overlays with a small status in the title bar or sidebar
  footer, and keep a blocking surface only for the cases that need a decision:
  a missing permission, Docker not installed, a CLI not installed.
- **Keep:** the permission gate when something is missing; the not-installed
  confirmations; container starts must stay refused while availability is
  unknown (today only `false` refuses, at
  `apps/web/src/components/layout/WorkspaceContent.tsx:205`, so `null` needs
  the same treatment); the order of the environment sync that follows the
  Docker answer (`App.tsx:530-540`).
- **Payoff / Size:** High / Medium.

#### LA-2 `index.html` has no static frame

- **Where:** `apps/web/index.html:11-13` (an empty `#root`) **[re-checked]**;
  `apps/web/src/lib/desktop-startup.ts:97-123`, `:153-172`.
- **Today:** nothing is drawn until JavaScript has loaded and run. The desktop
  then shows a text-only starting screen, twice. The browser client shows
  nothing between sign-in and the React shell.
- **Change:** put a static frame in `index.html` with inline CSS: the title
  bar, the sidebar column and the main area in their real sizes and colours,
  with a muted "Starting…" line. React replaces it on mount. The renderer's
  Content Security Policy allows inline style and forbids inline script
  (`packages/protocol/src/renderer-content-security-policy.ts:19-21`, not
  re-checked), so the frame must be HTML and CSS only.
- **Keep:** the failure screen, and the `[DesktopStartup] mounted` marker,
  which watches `#root`'s children (`desktop-startup.ts:132-142`): the static
  frame must not be mistaken for a mounted app.
- **Payoff / Size:** Medium / Small. See
  [`docs/architecture/renderer-security.md`](../architecture/renderer-security.md)
  before editing.

#### LA-3 The main window sets no background colour **[re-checked]**

- **Where:** `apps/desktop/electron/window.ts:139-157`. The splash windows do
  set one (`apps/desktop/electron/toolchain-bootstrap-window.ts:127`, `:229`).
- **Today:** the window is created with no `backgroundColor`, so Electron's
  default is used until the document paints. That the default is a visible
  white flash on this app is inferred from Electron's documented default, not
  observed.
- **Change:** set the app background (`#0e1014`, from
  `apps/web/src/index.css:173`).
- **Payoff / Size:** Low–Medium / Small. No risk found.

#### LA-4 The first render waits up to 2 s for the model catalogue **[re-checked]**

- **Where:** `apps/web/src/lib/app-startup.ts:39-75`;
  `apps/web/src/renderer-entry.tsx:68-74`.
- **Today:** `startApp` awaits `get_agent_model_catalog_cache`, with a 2 s
  timeout, before it calls `render()`. The stores have bundled fallbacks and a
  late answer still fills them (the code's own comment at `:47-48`). The
  reader found every consumer of that catalogue in an on-demand module.
- **A coupling to respect:** the snapshot read is started without being
  awaited (`apps/web/src/lib/node-snapshots.ts:748-751`) and is dropped if it
  has not settled when the services start (`:776-780`). Today the catalogue
  wait is what gives it time (not re-checked).
- **Change:** render after the local snapshot read settles (with a short
  budget), and let the catalogue arrive afterwards. Storing the catalogue with
  the snapshot would make the fallback the last real one.
- **Keep:** a model picker must not offer a stale default as if it were
  current.
- **Payoff / Size:** Medium / Small.

#### LA-5 The renderer chunk starts loading only after two round trips

- **Where:** `apps/web/src/lib/desktop-startup.ts:58`, `:75-77`
  **[re-checked]**; `apps/web/src/lib/renderer-bootstrap.ts:72-77`.
- **Today:** the startup document awaits `connections.list`, then awaits
  `get_config` and discards the result, and only then imports
  `renderer-entry`. The efficiency review listed that `get_config` as unused
  (its D-4); it is still there.
- **Change:** add `modulepreload` links for the renderer entry's closure so
  the browser fetches and compiles it during the round trips without running
  it. Running it early is not allowed: the entry must stay independent of
  `App` until the preload is ready (`apps/web/src/main.tsx:11-12`). Drop the
  `get_config` await if nothing depends on its side effect.
- **Payoff / Size:** Medium / Small. That the closure is not preloaded today
  is inferred from Vite's defaults; no build was inspected.

#### LA-6 The snapshot preview is a different screen from the workspace

- **Where:** `apps/web/src/components/federation/NodeSnapshotPreview.tsx:54-140`;
  `apps/web/src/components/federation/ScopeSnapshotGate.tsx:8-13`;
  `apps/web/src/lib/node-snapshots.ts:333-372`, `:481-483`.
- **Today:** the snapshot holds projects, environments, a subset of the
  configuration, the selection and the tab ids of each pane. While live data
  loads, the main area shows a list of project cards. When projects,
  configuration and environments are authoritative it is swapped for the real
  tabs and panes. The snapshot holds no tab titles, tab types or split
  geometry.
- **What the user feels:** the layout changes under the pointer a moment after
  launch.
- **Change:** add tab titles, types and the pane shape to the snapshot and
  draw a disabled copy of the real layout (tab bar and pane frames, with
  placeholders inside) so the swap changes content, not layout.
- **Keep:** real views still mount only on authoritative data; the snapshot's
  allow-list of what may be stored.
- **Payoff / Size:** Medium / Medium.

#### LA-7 Features still loaded with the shell

- **Where:** `apps/web/src/startup-closure.test.ts:60-70` **[re-checked]**
  (budget 965 modules and 8.23 MB of source; item 2011 left 946 and 8.10 MB).
- **Today:** the reader's walk of the import graph found these in the startup
  closure although none is needed for the first screen: the files panel (21
  modules, from `apps/web/src/components/layout/AppShell.tsx:9`) and
  `useFilesPanel` (60 KB, through
  `apps/web/src/hooks/useProjectHomeActivation.ts:7`); the bug-report sheet
  (`AppShell.tsx:35`); the federation, host-path and GitHub dialogs
  (`apps/web/src/App.tsx:22-24`, `:74-80`); and the protocol modules
  `web-annotations.ts` (68 KB) and `mcp-management.ts` (60 KB), reached
  through `contract/domains/events.ts`.
- **Change:** load these on demand, with the preload from LZ-1 so that the
  move does not add a first-open delay, and lower the budget in the same
  change.
- **Payoff / Size:** Low–Medium / Medium. This continues the efficiency
  review's U-2.

#### LA-8 Smaller items

| ID | Finding | Where | Change |
| --- | --- | --- | --- |
| LA-8a | A cold remote load makes many small requests over HTTP/1.1; item 2011 records 128 chunks (2.78 MB, 880 KB gzip) in the startup closure (`plans/efficiency/2011-efficiency-follow-ups.md:145-149`, re-checked) and there is no service worker | `apps/backend/src/gateway-lifecycle.ts:1`, `:235` | Group the startup closure into a few chunks, or add a service worker. Item 2003's decision 3 rejected `manualChunks`, so this needs that decision revisited with a measurement on a remote link. |
| LA-8b | Two 1.07 MB terminal font files load with `font-display: swap`, and the first terminal refits when they arrive; the xyflow stylesheet is in the blocking CSS | `apps/web/src/index.css:9`, `:98-112`; `apps/web/src/components/terminal/PersistentTerminal.tsx:1418-1430` | Start the font load when idle after the first paint; move the xyflow stylesheet into the graph chunk. |

### NV. Navigation: environments, projects, tabs and panels

#### NV-1 Only the selected environment is mounted, so returning to one rebuilds it **[re-checked]**

- **Where:** `apps/web/src/components/layout/WorkspaceContent.tsx:377-414`
  (one `TerminalContainer` for the selected environment; no hidden copies and
  no cache of recent ones).
- **Today:** within an environment every tab stays mounted and hidden, which
  is why tab switches are instant. Across environments nothing is kept
  mounted, so a switch costs:
  - **Agent tabs:** every agent tab in every pane remounts
    (`apps/web/src/components/pane-layout/PaneLeafContainer.tsx:275`,
    `:366-515`). Their rows come back from the projection cache, so this is a
    render cost, not a wait.
  - **Terminals:** the xterm instances survive in a store, but each terminal
    component unmounts and drops its listener
    (`apps/web/src/hooks/useTerminal.ts:505-520`). On return the old buffer is
    re-appended, then a fresh attach has no cursor (`:621-623`) and takes a
    full state snapshot (`:712-744`), which resets, replays and scrolls to the
    bottom (`apps/web/src/components/terminal/PersistentTerminal.tsx:692-703`).
  - **File and diff tabs:** each file tab reloads behind "Loading file…"
    although its buffer is still held in a store
    (`apps/web/src/components/terminal/FileViewerTab.tsx:604-609`, `:648`,
    `:812-826`); diff tabs show "Loading diff…"
    (`apps/web/src/components/terminal/DiffViewerTab.tsx:887-896`).
- **What the user feels:** flipping between two environments, the most common
  navigation in the app, is the one that pays a full rebuild each time, and
  terminals lose their scroll position.
- **Change, in order of cost:**
  1. Render a retained file buffer at once and revalidate it from disk.
  2. Keep each terminal's cursor in the store that already keeps its xterm
     instance, so a re-attach takes the existing delta path
     (`useTerminal.ts:725-735`) and not a full snapshot.
  3. Keep the last two or three environments' containers mounted and hidden
     with `isActive={false}`, with a small least-recently-used limit.
- **Keep:** background work never depends on a mounted view; the backend
  snapshot stays authoritative for terminals; hidden agent tabs must issue no
  reads (`apps/web/src/hooks/useNativeAgentSession.ts:2769-2780`); state stays
  isolated per environment. Step 3 raises memory and DOM size, so it needs a
  measurement and a limit.
- **Payoff / Size:** High / Small for step 1, Medium for step 2, Large for
  step 3.

#### NV-2 The Coordinator, the default project tab, opens on a spinner every time **[re-checked]**

- **Where:** `apps/web/src/components/projects/useCoordinatorPanelData.ts:110-113`
  (the snapshot is component state and starts `null` with `loading: true`);
  `apps/web/src/components/projects/CoordinatorPanel.tsx:267-280`.
- **Today:** a project opens on its Coordinator. The panel's data lives in the
  panel, so it is lost whenever another board tab or an environment is shown,
  and the panel shows a centred spinner until the ensure call resolves.
- **Change:** keep the last snapshot per project in a node-scoped store, draw
  it at once and run the same ensure and conditional read behind it.
- **Keep:** the project fencing and revision stamps the hook already uses
  (`useCoordinatorPanelData.ts:78-80`), so a late answer for another project
  is still dropped.
- **Payoff / Size:** Medium–High / Small–Medium.

#### NV-3 A first visit to an environment waits on reads in series before any tab appears

- **Where:** `apps/web/src/components/terminal/TerminalContainer.view.tsx:901-921`,
  `:2255`, `:2301-2313`; `apps/web/src/lib/pane-layout-authoritative.ts:705-741`.
- **Today:** pane-layout hydration starts only when the container mounts. It
  awaits `get_pane_layout` and a per-environment Multi Review list that boot
  hydration has already loaded
  (`apps/web/src/components/layout/WorkspaceContent.tsx:116-126`), then the
  pane dependencies, and only then do the tabs start their own reads. A tab
  shimmer shows meanwhile. Layouts are fetched once per environment per
  session, so this is a first-visit cost.
- **Change:** drop the duplicate list read from the gate; fetch the layout
  when the pointer enters or presses a sidebar row, and for the few most
  recent environments when the window is idle after boot.
- **Keep:** the reconcile and `finishHydration` contract and the layout's
  compare-and-swap revisions.
- **Payoff / Size:** Medium / Small–Medium. PL-5 proposes the larger version:
  one "open environment" read.

#### NV-4 A chat tab not yet opened this session adopts, then reads, in series **[re-checked]**

- **Where:** `apps/web/src/hooks/useNativeAgentSession.ts:2510-2519`,
  `:2541-2551`.
- **Today:** when a cached projection matches, the transcript read starts
  beside the adopt call; the code comment says this is so "the common path
  pays the slower operation once, not both in series". Without a cached
  projection the adopt is awaited first and the read follows. The pane shows a
  "Connecting…" state meanwhile
  (`apps/web/src/components/chat/NativeChatShell.tsx:564-577`).
- **Change:** start the transcript read beside the adopt for any tab that has
  a persisted provider session id. That this is safe without a cached
  projection is inferred from the comment at `:2516-2518` (the mapping is
  durable); it needs a check against the establishment-failure handling at
  `:2500-2509`.
- **Payoff / Size:** Medium / Small–Medium.

#### NV-5 The files tree is replaced by a spinner on every open and every switch **[re-checked]**

- **Where:** `apps/web/src/hooks/useFilesPanel.ts:457-465` (the tree and the
  changes are cleared when the environment changes);
  `apps/web/src/components/files-panel/AllFilesView.tsx:349-356` (a centred
  spinner whenever the tree is loading).
- **Today:** the loading flag is set on every panel open, every switch to "All
  files" and every environment change (`useFilesPanel.ts:746-756`, not
  re-checked), and the panel unmounts when closed. The backend often answers
  that the tree is unchanged.
- **Change:** keep the tree per environment key and show the spinner only when
  there is no tree for that key. Refresh behind the content.
- **Keep:** the store holds one tree today, and the clear is what stops the
  previous environment's tree being shown. The cache must be keyed by
  environment before the clear is removed.
- **Payoff / Size:** Medium / Small–Medium.

#### NV-6 Selection fires on mouse-up and nothing is prefetched on intent **[re-checked]**

- **Where:** `apps/web/src/components/pane-layout/DraggableTab.tsx:444`
  (`onClick`); `apps/web/src/components/environments/EnvironmentRow.tsx:655`
  (`onClick`).
- **Today:** tabs and sidebar rows act when the button is released. Hover only
  opens tooltips. The reader found no data prefetch in the renderer.
- **Change:** select on `pointerdown` for the primary button with no modifier
  held, which moves the response earlier by the length of the press. Use
  `pointerenter` to start the reads in NV-3 and NV-4.
- **Keep:** dragging a tab (which already needs 8 px of movement,
  `TerminalContainer.view.tsx:864-869`), modifier multi-select and context
  menus. The sidebar's drag threshold was not checked.
- **Payoff / Size:** Low–Medium / Small.

#### NV-7 The Kanban board is empty for a moment on every open **[re-checked]**

- **Where:** `apps/web/src/stores/kanbanStore.ts:201-226`;
  `apps/web/src/components/kanban/KanbanBoard.tsx` (does not read `isLoading`
  at all).
- **Today:** the store holds one project's tasks and reloads them on every
  mount. The board renders no loading state, so each column shows its "Drop
  tasks here" empty state until the cards arrive.
- **Change:** keep tasks per project for a few recent projects and revalidate;
  render a column skeleton when there is nothing cached.
- **Payoff / Size:** Medium / Small.

#### NV-8 Navigation renders are not split from the click

- **Today:** selection is a synchronous store write
  (`apps/web/src/stores/uiStore.ts:392-409`), so the sidebar row's highlight
  cannot paint until the whole incoming environment has rendered. The renderer
  has no `startTransition` or `useTransition`, one `useDeferredValue`
  (`apps/web/src/components/layout/OpenFileSearchDialog.tsx:45`) and `Suspense` in
  two files, one of them the shared lazy-load boundary (counted for this
  review, tests excluded). That the highlight is visibly late is inferred.
- **Change:** feed the workspace a deferred selected-environment id so the
  highlight and the tab bar paint first and the panes follow.
- **Payoff / Size:** Medium / Small, after a profile confirms the render is
  long enough to matter.

### FB. Feedback on user actions

#### FB-1 Sending a prompt: the row is instant, but the composer keeps the text and locks **[re-checked]**

- **Where:** `apps/web/src/components/native-agent/AgentNativeTab.controller.tsx:2710-2724`
  (the optimistic row is placed before the await), `:2787-2795` (the draft is
  cleared only on `accepted` or on the transcript echo), `:2828-2831`
  (`isSubmitting` clears in the `finally`).
- **Today:** the user's message appears in the transcript at once. The
  composer still shows the same text, disabled, until the dispatch is accepted
  and a refresh has returned (`apps/web/src/hooks/useNativeAgentSession.ts:2996`,
  `:3026`, not re-checked). A test pins this
  (`AgentNativeTab.test.tsx:4687-4745`). A tab's first dispatch takes longer
  because it may start the agent process.
- **What the user feels:** the message looks sent and unsent at the same time,
  and the next thought cannot be typed.
- **Change:** an existing mechanism hides the draft while it is "shown in the
  transcript" (`apps/web/src/components/native-agent/sent-prompt-composer.ts:22-27`),
  but it applies only to tabs with a `beforeSend` step
  (`AgentNativeTab.controller.tsx:2563-2564`). Use it for ordinary sends, and
  release the input before the trailing refresh.
- **Keep:** the draft stays in the store until accepted or echoed, so a
  rejected send restores the text (`:2843-2856`); a retry uses the same
  request id; one dispatch in flight at a time. A dispatch is at-most-once and
  is never re-sent on the UI's own initiative.
- **Payoff / Size:** High / Small–Medium.

#### FB-2 Queueing a message while a turn runs draws it twice and holds the input

- **Where:** `AgentNativeTab.controller.tsx:2710`, `:2748-2751`, `:2762-2777`;
  `apps/web/src/hooks/useNativeAgentSession.ts:3177`, `:3198`.
- **Today:** the message is drawn as a sent row, then removed and redrawn in
  the queue after the enqueue and a refresh. With auto-steer the input stays
  locked through the steer and a second refresh: two to four round trips.
- **Change:** draw a provisional queue chip under the client's id at once,
  clear the composer, and run the steer outside the submitting window.
- **Keep:** the queue is owned by the backend; a failed enqueue restores the
  text; never re-send after an unconfirmed steer (`:2769-2774`).
- **Payoff / Size:** Medium–High / Medium.

#### FB-3 Stop has no acknowledgement **[re-checked]**

- **Where:** `AgentNativeTab.controller.tsx:3064-3070`;
  `apps/web/src/components/chat/NativeComposeBar.tsx:364-378`.
- **Today:** `stopSafely` awaits `stop()` and sets no local state. The button
  and the working indicator look the same until the projection changes, which
  takes a round trip plus the provider's own interrupt.
- **What the user feels:** an unanswered click on the one control that is
  pressed in a hurry, which invites a second press.
- **Change:** a local "Stopping…" state on the button and indicator, cleared
  by the projection or by an error.
- **Keep:** the turn is marked stopped only when the backend says so; Escape
  keeps working.
- **Payoff / Size:** Medium–High / Small.

#### FB-4 The model, reasoning, mode and approval pickers wait for the backend **[re-checked]**

- **Where:** `apps/web/src/hooks/useNativeAgentSession.ts:3094-3105`
  (`updateControls` awaits and then applies the returned projection);
  `AgentNativeTab.controller.tsx:3038-3045`.
- **Today:** a picker shows the old value until the round trip returns.
  Shift+Tab computes the next mode from the projected value, so two quick
  presses choose the same mode twice.
- **Change:** show `pending ?? projected`, roll back with a toast on failure,
  and compute the next mode from the pending value.
- **Payoff / Size:** Medium / Small.

#### FB-5 Closing an agent or file tab waits for a draft delete **[re-checked]**

- **Where:** `apps/web/src/components/pane-layout/DraggableTabBar.tsx:260`,
  `:288-292`.
- **Today:** `closeTabs` awaits `discardTabDraft` for every tab before it
  removes any. For an agent tab that is a backend delete with retries
  (`apps/web/src/lib/compose-draft-persistence.ts:258-281`, not re-checked),
  queued behind any pending draft saves. Terminal tabs resolve at once.
- **Change:** hide the tab at once and bring it back if the delete reports a
  draft revision conflict.
- **Keep:** the conflict rule (`DraggableTabBar.tsx:96-100`) and the
  unsaved-file confirmation (`:242-258`). Closing a tab never deletes the
  conversation; this changes only when the tab disappears.
- **Payoff / Size:** Medium / Small.

#### FB-6 Creating an environment keeps the dialog open through two or three calls

- **Where:** `apps/web/src/components/environments/CreateEnvironmentFlowDialog.tsx:354-398`,
  `:440`, `:482-490`; `apps/web/src/hooks/useEnvironments.ts:1068`.
- **Today:** the dialog stays open with a stage label through
  `createEnvironment`, then `updateEnvironmentAgentSettings`, plus a GitHub
  credential check for containers. The sidebar row is added only when the
  response arrives; there is no placeholder row.
- **Change:** close the dialog at once and show a "Creating…" row in the
  sidebar; on failure reopen the dialog with its draft, which is already
  deleted only on success
  (`apps/web/src/components/environments/CreateEnvironmentDialog.tsx:1917-1921`).
  The backend's create command already accepts `agentSettings` and
  `pendingAgentLaunch`
  (`apps/backend/src/core/commands/registry-environments.ts:328-333`,
  `:452-454`), so the second call may fold into the first. Whether
  attachments and the interaction mode can fold in too was not established.
- **Payoff / Size:** Medium / Medium.

#### FB-7 Kanban create, delete and comment wait; failures are silent **[re-checked for create]**

- **Where:** `apps/web/src/stores/kanbanStore.ts:231-238`, `:314-318`,
  `:371-379`.
- **Today:** the dialog closes, but the card appears only after the round
  trip, and a failed create or comment is only logged. Drag and drop in the
  same store is already optimistic with rollback (`:333-367`).
- **Change:** use the drag-and-drop pattern: insert at once under a temporary
  id, replace it with the backend's record, and roll back with a toast on
  failure.
- **Payoff / Size:** Medium / Small.

#### FB-8 The pipeline message composer wipes text typed while sending

- **Where:** `apps/web/src/components/build-pipeline/PipelineMessageComposer.tsx:230-248`.
- **Today:** the draft is cleared when the acknowledgement arrives, and the
  textarea stays enabled meanwhile, so anything typed in between is lost.
- **Change:** clear at once, show a "sending" chip, and restore on failure
  without re-sending.
- **Payoff / Size:** Medium / Small. This is a correctness fix as much as a
  speed one.

#### FB-9 Tooltips wait 500 ms and each one has its own provider **[re-checked]**

- **Where:** `apps/web/src/components/ui/tooltip.tsx:8-27`.
- **Today:** `delayDuration` is 500 ms and every `Tooltip` wraps itself in a
  new provider. With Radix, the shorter delay when moving between neighbouring
  triggers is tracked by a shared provider, so a provider per tooltip is
  likely to defeat it. That consequence is inferred from Radix's documented
  behaviour, not observed.
- **Change:** one provider at the root and a delay of about 300 ms.
- **Payoff / Size:** Low–Medium / Small. Icon-only toolbars rely on tooltips,
  so this is felt often.

#### FB-10 Smaller items (traced by one reader, not re-checked)

| ID | Finding | Where | Change |
| --- | --- | --- | --- |
| FB-10a | Global settings controls flip at once, but their effect on the app waits for a 400 ms debounce plus the save | `apps/web/src/components/settings/GlobalSettings.tsx:84`, `:1020`, `:1470` | Skip the debounce for switches and selects, as `SoundsSettings.tsx:60-90` does; keep it for text. |
| FB-10b | Pull-request label and reviewer toggles wait on GitHub with the menu disabled | `apps/web/src/stores/pullRequestsStore.ts:616-638` | Optimistic toggle with rollback, as resolve-thread already is. |
| FB-10c | Reverting or deleting a file waits for the mutation and a full refresh | `apps/web/src/hooks/useFilesPanel.ts:811-856` | Remove the row at once; restore on failure. |
| FB-10d | Agent-mail banner buttons have no busy state, so a double press sends twice | `apps/web/src/components/agent-mail/AgentMailBanner.tsx:153-203` | A synchronous busy flag. |
| FB-10e | The review and pull-request dialogs await an uncached repository configuration read before they open | `apps/web/src/components/layout/useActionBarController.ts:828-830` | Open at once and fill in. |
| FB-10f | Approval and question cards stay busy through the resolve and an awaited refresh | `apps/web/src/hooks/useNativeAgentSession.ts:3125-3131` | Keep the resolve pessimistic (approvals deny by default); stop awaiting the refresh. |
| FB-10g | Saving environment settings always writes the allowed domains, even for a rename | `apps/web/src/components/environments/EnvironmentSettingsDialog.tsx:814-818` | Write only what changed. |

### LZ. Lazy features and loading states

The efficiency work made the startup closure smaller by moving features behind
lazy imports. That is the right trade, but each lazy feature now has a
first-open delay, and only one of them is preloaded.

| Boundary | Fallback today | Preloaded |
| --- | --- | --- |
| Agent tab (transcript, markdown, composer) | Skeleton with a composer outline | Yes, when idle and when the create dialog opens |
| Other pane tabs (file viewer, graph designer and run, pull request, browser, pipelines, reviews) | The same agent-shaped skeleton | No |
| Terminal host (xterm) | Nothing, unless a launch shimmer is active | No |
| Monaco, diff, markdown editor | Centred spinner with a label | No |
| Project board (Kanban, Coordinator) | Nothing | No |
| Settings (all sections in one chunk) | Full-window blur and spinner | No |
| Command palette | Full-window blur, spinner, Cancel | No |
| Create environment | Full-window blur, spinner, Cancel | No |
| Launch and review dialogs | Full-window blur, spinner, Cancel | A preload function exists; only tests call it |
| Agent info popover | Busy trigger | Yes, on hover and focus |
| Code highlighting (worker) | Plain code in the same line boxes | No warm-up |

#### LZ-1 Only the agent tab is preloaded **[re-checked]**

- **Where:** `apps/web/src/components/pane-layout/PaneLeafContainer.tsx:80-84`,
  `:193`; the baseline toolbar preload helper was at
  `ActionBar.view.tsx:128`. Its current replacements are the individual
  launch preloads in `components/layout/startup-preloads.ts`.
- **Today:** the first Cmd+K, the first Cmd+, and the first "New environment"
  each show a blurred overlay while their chunk loads. On the desktop that is
  a file read and a parse; through a remote gateway it is one or more network
  round trips.
- **Change:** after the first paint, when the window is idle, preload in
  order: command palette, create-environment dialog, terminal host, launch
  dialogs (wire up the existing function), settings. Also preload on
  `pointerenter`, `focus` and `pointerdown` of each trigger, as the agent info
  button already does
  (`apps/web/src/components/layout/AgentInfoTrigger.tsx:39-40`). The idle hook
  returns without doing anything where `requestIdleCallback` is missing
  (`PaneLeafContainer.tsx:82`), so it needs a timer fallback.
- **Keep:** the startup closure budget: preloading must happen after the first
  paint, not by importing statically. On a metered or slow connection the idle
  list should be skipped and only intent preload used.
- **Payoff / Size:** High / Small.

#### LZ-2 The lazy-dialog overlay appears at once, takes focus and drops typed keys **[re-checked]**

- **Where:** `apps/web/src/components/LazyLoadBoundary.tsx:245-300`.
- **Today:** the fallback is shown with no delay, moves focus to its Cancel
  button, and intercepts only Escape and Tab. Characters typed after Cmd+K
  and before the palette mounts are lost. Because Cancel has focus, Space or
  Enter typed in that window would press it; that consequence is inferred
  from button behaviour, not observed.
- **Change:** delay the overlay by about 150 ms so a fast load shows nothing;
  for the palette, buffer printable keys and replay them into the input when
  it mounts. With LZ-1 in place the overlay should rarely appear at all.
- **Keep:** the focus-return behaviour on cancel, which has tests.
- **Payoff / Size:** Medium–High / Small.

#### LZ-3 Opening a file passes through four loading stages in series

- **Where:** `apps/web/src/components/terminal/FileViewerTab.tsx:41-59`,
  `:562-575`, `:812-823`, `:973-977`;
  `apps/web/src/components/terminal/MonacoFileEditor.tsx:98-112`, `:137-141`;
  `apps/web/src/lib/monaco-loader.ts:91-98`.
- **Today:** the user sees the agent-shaped tab skeleton, then "Loading
  file...", then "Loading editor...", then a bare Monaco spinner. Each stage
  starts only when the previous one has finished.
- **Change:** start the editor chunk and the Monaco configuration when the tab
  mounts (or when a file row is hovered), in parallel with the file read, and
  show one editor-shaped placeholder throughout.
- **Keep:** do not fetch Monaco for image or diff tabs; gate on the viewer
  kind.
- **Payoff / Size:** Medium / Small–Medium.

#### LZ-4 Blank fallbacks for the terminal and the project board

- **Where:** `apps/web/src/components/terminal/LazyTerminalPortalHost.tsx:7`,
  `:32`; `apps/web/src/components/layout/WorkspaceContent.tsx:43`, `:418`.
- **Today:** both render nothing while their chunk loads.
- **Change:** use the terminal surface of the existing shimmer
  (`apps/web/src/components/pane-layout/TabLaunchShimmer.tsx:16-20`) and a
  column skeleton for the board.
- **Payoff / Size:** Low–Medium / Small.

#### LZ-5 Non-agent tabs flash an agent-shaped skeleton **[re-checked]**

- **Where:** `apps/web/src/components/pane-layout/PaneLeafContainer.tsx:252-259`
  (`renderTabFallback` always renders `<TabLaunchShimmer />` with its default
  surface).
- **Today:** a file, browser or graph tab shows a composer outline that then
  disappears.
- **Change:** pass the surface that matches the tab type.
- **Payoff / Size:** Low / Small.

#### LZ-6 Empty states shown while the first load is still in flight **[re-checked]**

- **Where:** `apps/web/src/components/sidebar/HierarchicalSidebar.tsx:995-999`
  with `apps/web/src/stores/projectStore.ts:67-68`;
  `apps/web/src/components/sidebar/ActivityEnvironmentList.tsx:227-230`;
  `apps/web/src/components/kanban/KanbanBoard.tsx`.
- **Today:** the sidebar shows "add your first project" whenever there are no
  projects and `isLoading` is false, and the store starts with `isLoading:
  false` and `hasLoaded: false`. So there is a window before the first load
  starts in which the empty state can show; how long that window is, and
  whether the snapshot always fills it first, was not established. The
  activity list's "No environments yet" has no gate. The Kanban case is NV-7.
- **Change:** gate every first-run empty state on `hasLoaded`, and show
  skeleton rows before it.
- **Payoff / Size:** Low–Medium / Small.

#### LZ-7 There are no shared loading primitives

- **Today:** `apps/web/src/components/ui/` has no skeleton component. Counted
  for this review, tests excluded: 206 files use `animate-spin`, 16 use
  `animate-pulse`, 3 mention a skeleton. The only delayed-loading helper is
  private to one dialog
  (`apps/web/src/components/environments/CreateEnvironmentDialog.tsx:294`).
  So a load that takes 40 ms flashes a spinner, and a slow one shows a spinner
  that says nothing about what is coming.
- **Change:** add a `ui/skeleton` and a `useDelayedFlag(loading, { delayMs,
  minVisibleMs })` hook. Adopt them view by view, starting with the views
  named in this report. The rule to apply: show the last known content if
  there is any; else a skeleton shaped like the content; show a spinner only
  for an action in progress, and only after about 150 ms.
- **Payoff / Size:** Medium, cumulative / Small for the primitives.

#### LZ-8 Smaller items

| ID | Finding | Where | Change |
| --- | --- | --- | --- |
| LZ-8a | With no cached projection, an established chat tab opens in the centred "new conversation" layout and the composer jumps to the bottom when history arrives (inferred from the derivations) | `apps/web/src/components/native-agent/AgentNativeTab.controller.tsx:4076-4079`, `:4541-4547` | Use the bottom layout with a transcript skeleton when the session exists but has not been read. |
| LZ-8b | A transcript image's placeholder is a fixed 10 rem box that changes to the image's size when the bytes arrive | `apps/web/src/components/chat/rich/MediaBlock.tsx:343-345`, `:359-362`, `:379` | Size the placeholder from the known dimensions. |

### IN. Typing, resizing and streaming

The repository's own harness gives one relevant figure. Taken on 2026-11-20,
before efficiency item 2004: a visible streaming agent beside a terminal adds
about 40 ms to the terminal's echo at the 95th percentile, with about a second
of long tasks per run
(`docs/development/terminal-latency.md:314-320` **[re-checked]**). It has not
been re-taken since item 2004 merged.

#### IN-1 Every composer keystroke re-renders the whole agent tab controller **[re-checked]**

- **Where:** `apps/web/src/components/native-agent/AgentNativeTab.controller.tsx:577-579`
  (the controller subscribes to the whole draft), `:4738-4742` (each input
  event writes the draft). The file is 5,304 lines.
- **Today:** a keystroke writes the draft to the store, the controller
  re-renders, and with it the composer, the blocking cards, the toolbar and
  the bodies of the chat shell and the virtual list, which are not memoised
  (`apps/web/src/components/chat/NativeChatShell.tsx:223`,
  `VirtualizedMessageList.tsx:413`, not re-checked). Transcript rows are
  spared by their own memo. The same controller owns the `/` and `@` menu
  highlight and the scroll snapshot, so an arrow key in a menu costs the same
  render.
- **What the user feels:** input lag, worst while a turn is streaming, because
  the stream's commits and the keystrokes are all synchronous updates on one
  thread.
- **Change:** move the composer into its own component that subscribes to the
  draft. The controller reads the text through `getState()` in its handlers
  and subscribes only to the booleans it derives from it (empty or not,
  pending or not).
- **Risk:** medium. Submit, held-send and queue-edit all read the draft.
- **Payoff / Size:** High / Medium. The size of the cost is unmeasured; the
  efficiency work did not look at typing. The React Compiler decision
  ([item 3002](../../plans/efficiency/3002-react-compiler-decision.md), in
  progress) may change how much of this is needed.

#### IN-2 A terminal refits and sends a resize on every animation frame of a drag **[re-checked]**

- **Where:** `apps/web/src/components/terminal/PersistentTerminal.tsx:1326-1336`,
  `:1353-1364`; `apps/web/src/lib/terminal-geometry-owner.ts`;
  `apps/web/src/hooks/useTerminal.ts:1300-1325`.
- **Today:** the resize observer schedules a fit for the next frame. Each
  frame calls `fit()` and then publishes the geometry, which sends
  `terminal_resize`. No step on the renderer side checks whether the columns
  and rows changed. The backend resizes its headless terminal and schedules a
  checkpoint for each call
  (`apps/backend/src/core/terminals/history.ts:1406-1441`, not re-checked).
- **What the user feels:** a stuttering splitter, sidebar or window drag when
  a terminal is visible, and a burst of redraws from full-screen terminal
  programs.
- **Change:** skip the send when the columns and rows are unchanged, and send
  the resize on a short trailing timer (about 100 ms) while the drag is in
  progress. The local fit can stay per frame.
- **Payoff / Size:** Medium / Small.

#### IN-3 xterm uses its default renderer **[re-checked]**

- **Where:** `apps/web/src/lib/terminal-xterm.ts:104-110` (fit, serialize and
  web-links add-ons only); `docs/development/terminal-latency.md:180-186`
  describes the default as xterm.js's DOM renderer.
- **Change:** try `@xterm/addon-webgl` for visible terminals, falling back on
  context loss. Look up its current documentation first.
- **Risk:** browsers limit the number of WebGL contexts, so it cannot be used
  for every mounted terminal.
- **Payoff / Size:** unknown until measured with the terminal-latency harness
  / Medium. Treat this as an experiment, not a finding.

#### IN-4 Transcript find builds its whole index on the first character **[re-checked]**

- **Where:** `apps/web/src/components/chat/AgentChatFind.tsx:140-146`.
- **Today:** the matches are a render-time `useMemo` that indexes every row's
  text when the query first becomes non-empty. There is no debounce and no
  deferral.
- **What the user feels:** a pause on the first character typed into find in a
  long transcript.
- **Change:** build the index in idle slices when the find bar opens, and pass
  the query through `useDeferredValue` so the input stays responsive.
- **Payoff / Size:** Low–Medium / Small.

#### IN-5 Nothing separates urgent updates from the rest

- **Today:** no `startTransition`, one `useDeferredValue`, no
  `content-visibility`. Stream frames arrive at most every 150 ms or 500 ms
  (`apps/backend/src/core/push/native-session-push-topic.ts:40`, `:56-63`, not
  re-checked) and each is a synchronous commit.
- **Change:** re-run the terminal-latency harness's "agent visible" case on
  the current tree first. If the long tasks remain after IN-1, mark the
  projection's commit as a transition so keystrokes and clicks interrupt it.
- **Payoff / Size:** Medium / Medium, measure first.

#### IN-6 Smaller items (traced by one reader, not re-checked unless marked)

| ID | Finding | Where | Change |
| --- | --- | --- | --- |
| IN-6a | When a streamed answer settles, the whole part (up to 32,000 characters) is parsed again and the incremental cache is reset; a 1.5 s pause mid-answer triggers it too | `apps/web/src/components/chat/MessageMarkdown.tsx:426-428`, `:450-453`; `apps/web/src/lib/chat/rich-markdown/streaming-text.ts:19`, `:92-101` | Run the settle parse in an idle callback, or keep the incremental cache across pauses. The final full parse is a deliberate correctness step and must still happen. |
| IN-6b | Each composer input walks the editor's DOM and clones the range before the caret; each mounted tab's persistence listener rebuilds about ten Maps over all drafts per store write | `apps/web/src/components/chat/MentionableInput.tsx:112-131`, `:518`, `:528`, `:555`; `apps/web/src/stores/nativeComposeStore.ts:441-461`, `:496-502` | Compute the offset without cloning; compare only the listener's own draft. Felt only on very long drafts. |
| IN-6c | Every modal overlay blurs the whole window under a 75% black layer **[re-checked]**; the working spinner animates a conic gradient and the shimmer animates `background-position` | `apps/web/src/components/ui/modal-theme.ts:1`; `apps/web/src/index.css:738`, `:1005`, `:1063` | Drop the blur under the dark overlay; animate `transform` where possible. Visual changes, so they need screenshots. That these cannot run on the compositor is inferred from general browser behaviour. |
| IN-6d | Lists that are not windowed: Kanban columns, the changes list, the resume-sessions dialog, the model picker | `apps/web/src/components/kanban/KanbanBoard.tsx:150`; `components/files-panel/ChangesView.tsx:128`, `:179`; `components/chat/NativeResumeSessionDialog.tsx:285`; `components/chat/AgentModelPicker.tsx:514`, `:591` | Memoise rows first; window only the ones that reach hundreds of rows in real use. |

### PL. Data sent from the backend

#### PL-1 Boot reads never ask "has this changed?" **[re-checked]**

- **Where:** `apps/backend/src/core/commands/registry.ts:174-198`
  (`conditionalManifestSnapshot`: a list command given
  `knownManifestGeneration` and `knownResourceRevision` can answer without the
  body). A search of the repository's non-test source finds those two
  arguments in the backend and the contract definitions only; nothing in
  `apps/web/src` sends them.
- **Today:** the renderer paints from its snapshot and then reads projects,
  each project's environments and each project's build pipelines in full, one
  request per command, up to six at a time
  (`apps/web/src/lib/hydration-request-limiter.ts:12`, not re-checked). The
  snapshot stores no revisions, so it cannot ask for "unchanged".
- **What the user feels:** on a reload, and most on a remote connection, the
  snapshot view stays provisional for longer than it needs to.
- **Change:** store each list's generation and revision in the snapshot and
  send them on the boot reads. Consider `get_scoped_resource_snapshots` (up to
  32 resources per call,
  `apps/backend/src/core/commands/registry-projects.ts:352-479`, not
  re-checked) as the single boot request.
- **Compatibility:** the commands and arguments already exist.
- **Payoff / Size:** Medium–High for reloads and remote clients / Medium.

#### PL-2 The build-pipeline list sends full records for every project at mount **[re-checked]**

- **Where:** `apps/web/src/components/layout/WorkspaceContent.tsx:139-146`;
  `apps/backend/src/core/commands/registry-build.ts:406-423` (only transcript
  bodies are stripped); `packages/protocol/src/build-pipeline-detail.ts:6-18`.
- **Today:** the protocol's own comment records that completed pipeline
  records measured 122 to 212 KB on 2026-11-14, that 75 to 85% of each was
  detail (review reports, the validation run, key information, the task
  snapshot), and that list summaries "keep receiving the full record". The
  handler does accept `knownRevisions` and then returns only changed records,
  so a renderer that holds revisions already avoids the repeat; the first read
  of a session, and every reload, pays in full.
- **What the screen needs:** phase and delivery policy, for the sidebar and
  the cards.
- **Change:** an optional `omitDetail` argument on the list. A build tab
  already fetches detail by fingerprint through `get_build_pipeline`.
- **Compatibility:** an additive argument; see
  [`docs/architecture/version-compatibility.md`](../architecture/version-compatibility.md#domain-contracts).
- **Payoff / Size:** Medium / Small.

#### PL-3 One Kanban ticket change re-reads the whole board **[re-checked]**

- **Where:** `apps/web/src/lib/workflow-resource-handlers.ts:227-232` (the
  change event carries the project id and triggers `loadTasks`). There is no
  per-ticket read command in the contract or the renderer.
- **Today:** every task in the board is re-sent, each with its sections, both
  text forms and every comment
  (`packages/protocol/src/contract/domains/kanban/schemas.ts:74-91`, not
  re-checked). The efficiency review's S-2 fixed the write side of this; the
  read side remains. Feature plans follow the same pattern.
- **Change:** name the ticket in the event, add a per-ticket read, and give
  the board a summary shape (title, column, labels, counts) with the body
  fetched when a ticket is opened.
- **Compatibility:** additive.
- **Payoff / Size:** Medium / Medium.

#### PL-4 Most responses are fully schema-decoded in production **[re-checked]**

- **Where:** `packages/protocol/src/contract/client.ts:416-423`;
  `apps/web/src/lib/node-scope/domains/domain-api.ts:59-66`.
- **Today:** every command result is decoded against its schema unless the
  command is marked as a hot path, and hot-path decoding is skipped only
  outside development and tests. The reader counted 11 hot-path commands, all
  terminal and tmux. So the file tree (up to 5,000 nodes), the pipeline list
  and the environment list are validated on every read. Transcript rows are
  typed as unknown, so they are cheap.
- **Change:** measure the decode time of the three largest list reads first.
  If it is material, mark them as hot paths in production. Validation would
  remain in development, tests and the backend.
- **Compatibility:** renderer-only. The version handshake is untouched.
- **Payoff / Size:** unknown until measured / Small.

#### PL-5 Opening an environment is a waterfall with a fixed first window **[re-checked for the window]**

- **Where:** `apps/backend/src/core/commands/registry-native.ts:70-76` (the
  backend rejects any live window other than 100 messages and 512 KiB);
  `apps/web/src/hooks/useNativeAgentSession.ts:2076-2083`; and NV-3's
  citations.
- **Today:** layout, then pane dependencies, then each tab's transcript and
  state reads. The first transcript read is always the full live window, of
  which the screen shows the last few messages.
- **Change:** one "open environment" read that returns the layout and the
  focused tab's state together; and a negotiated smaller first window (the
  last screenful) that then fills to the full window.
- **Compatibility:** a new command and a capability for the window size. This
  is the largest change in this section and should follow NV-3 and NV-4, which
  take most of the gain with less.
- **Payoff / Size:** Medium / Large.

#### PL-6 Smaller items (traced by one reader, not re-checked unless marked)

| ID | Finding | Where | Change |
| --- | --- | --- | --- |
| PL-6a | The pull-request list (every 120 s) and detail (every 60 s) polls return full bodies; there is no push topic for pull requests | `apps/web/src/stores/pullRequestsStore.ts:44-45`, `:706`, `:719` | An optional `knownFingerprint` argument that answers `unchanged`. |
| PL-6b | The title bar reads `get_system_usage` every 5 s **[re-checked]**; `remote-bandwidth.md` puts it at most of the roughly 17 KiB a minute idle cost | `apps/web/src/components/layout/SystemUsageIndicator.tsx:28`; `docs/development/remote-bandwidth.md:91-95` | A push topic, or a slower cadence while the popover is closed. |
| PL-6c | The files tree is sent whole (up to 5,000 nodes) and re-sent in full when any file is added or removed | `apps/backend/src/core/commands/files.ts:101`; `apps/web/src/hooks/useFilesPanel.ts:589-604`, `:649-664` | Send the root and the expanded directories; `get_file_subtree` already exists. |
| PL-6d | The Changes tab re-reads its first page (up to 200 rows) on each change event | `apps/web/src/components/files-panel/useEnvironmentChangeRows.ts:41-55`, `:91-98` | A row delta, or the page in the event for subscribed viewers. |
| PL-6e | Environment list rows carry `initialPrompt` for the life of the environment | `packages/protocol/src/contract/domains/environments/models.ts:532`; `apps/web/src/components/environments/EnvironmentItem.tsx:131`, `:191-198` | Send it only while a launch is pending; otherwise a `hasInitialPrompt` flag and a read on "copy". |
| PL-6f | Transcript images travel as base64 inside JSON and are cached in memory only (32 entries) | `apps/backend/src/core/commands/registry-transcript-media.ts:109-117`; `apps/web/src/lib/chat/image-preview-cache.ts:26` | Already tracked: [to-do 5800](../todo/cross-cutting/5800-file-read-streaming-leftovers.md), task 3. |
| PL-6g | Multi Review lists return whole records for every environment at boot | `apps/backend/src/core/commands/registry-reviews.ts:138-144` | A summary shape, as PL-2. |

## Already done well

Found while looking for problems, and worth keeping as the pattern for the
rest:

- **Chat is stale-while-revalidate.** A projection cache (128 sessions,
  32 MiB) shows rows before the read returns, and no loading gate hides cached
  rows. Transcript answers are `unchanged`, `delta`, `snapshot` or `cached`,
  with tool output, diffs and reasoning behind detail references.
- **Selection and layout are local-first.** Selecting an environment is a
  synchronous store write. Split, move, focus and tab selection are
  synchronous; splitter drags use local state and debounce the store write.
- **Many actions are already optimistic.** The sent-prompt row; environment
  delete, stop, start and reorder; Kanban drag and drop; resolving a review
  thread and marking a file viewed; approval buttons' busy flag; the
  placeholder for a newly launched tab.
- **Within an environment, tabs stay mounted**, so tab switches are instant
  and have no transition to wait for.
- **Dialogs, menus and popovers open with no animation delay**, and lazy
  dialogs stay mounted after their first open.
- **Streaming is batched.** Text updates are coalesced to one per animation
  frame and at most 20 a second; only the unfinished tail of the markdown is
  re-parsed; highlighting runs in a worker and keeps line heights fixed, so
  code does not jump when colours arrive.
- **Scroll listeners are passive** and the transcript's layout reads are
  coalesced per frame.
- **Assets are cached properly.** Hashed chunks are immutable with brotli and
  gzip siblings; `index.html` revalidates with an ETag; the document is
  dark-only, so there is no theme flash.
- **Some views already use the target pattern:** the pull-request list and
  view use skeletons and gate their empty state on data; the diff viewer keeps
  its content with a small refresh indicator; the Changes view gates its empty
  state on loading.
- **One changed environment reads one record**, and attachment bodies are
  stripped from lists.

## Suggested order of work

The work is tracked on the board at
[`plans/ui-performance/`](../../plans/ui-performance/0000-index.md). The board
is the source of truth for status, dependencies and which items must not run
in parallel; the tables below list its items. Related changes share one item
so that they share one pull request and one validation run, as the
repository's rules ask.

### Phase 1: small, local, no measurement needed

| Item | Findings | Main files |
| --- | --- | --- |
| [1001](../../plans/ui-performance/1001-lazy-first-open.md), first-open delay | LZ-1, LZ-2, LZ-4, LZ-5 | `PaneLeafContainer.tsx`, `LazyLoadBoundary.tsx`, `ActionBar.view.tsx`, the lazy dialog hosts |
| [1002](../../plans/ui-performance/1002-acknowledge-actions.md), instant acknowledgement | FB-3, FB-4, FB-8, FB-9, FB-10d, FB-10f | `AgentNativeTab.controller.tsx` (shared with 2001), `tooltip.tsx` |
| [1003](../../plans/ui-performance/1003-launch-polish.md), launch polish | LA-3, LA-4, LA-5 | `window.ts`, `app-startup.ts`, `desktop-startup.ts` |
| [1004](../../plans/ui-performance/1004-terminal-drag-find-and-paint.md), terminal drag, find and paint | IN-2, IN-4, IN-6c | `PersistentTerminal.tsx`, `useTerminal.ts` |
| [1005](../../plans/ui-performance/1005-loading-primitives-and-empty-states.md), loading primitives and empty states | LZ-6, LZ-7, LZ-8b, NV-7, FB-7 | `components/ui/`, the sidebar, `kanbanStore.ts`, `KanbanBoard.tsx` |

### Phase 2: medium projects

| Item | Findings | Notes |
| --- | --- | --- |
| [2001](../../plans/ui-performance/2001-composer.md), composer | FB-1, FB-2, IN-1, IN-6b, LZ-8a | One change: they rework how the composer relates to the controller. Read the at-most-once dispatch rules in [`bridges/AGENTS.md`](../../bridges/AGENTS.md) first. |
| [2002](../../plans/ui-performance/2002-startup-surface.md), startup surface | LA-1, LA-2 | Changes what blocks at launch. Needs the Electron agent suite. |
| [2003](../../plans/ui-performance/2003-remembered-views.md), remembered views | NV-1 step 1, NV-2, NV-5, LZ-3 | Coordinator snapshot, per-environment file tree, retained file buffers, one-stage file open. |
| [2004](../../plans/ui-performance/2004-first-visit-reads.md), first-visit reads | NV-3, NV-4, NV-6, FB-5 | Prefetch on intent, parallel adopt and read, pointer-down selection, instant tab close. |
| [2005](../../plans/ui-performance/2005-lighter-lists-and-polls.md), lighter lists and polls | PL-1, PL-2, PL-3, PL-6a to PL-6e, PL-6g | Contract changes, all additive. Run `mise run contract:check`. |
| [2006](../../plans/ui-performance/2006-other-action-feedback.md), other action feedback | FB-6, FB-10a, FB-10b, FB-10c, FB-10e, FB-10g | Create-environment flow and the smaller items. |
| [2007](../../plans/ui-performance/2007-interaction-timing-harness.md), interaction timing harness | none | Builds the click-to-paint measurement that [Measuring before and after](#measuring-before-and-after) says is missing. Every Phase 3 item needs it. |

### Phase 3: structural, measure first

| Item | Findings | What to measure before starting |
| --- | --- | --- |
| [3001](../../plans/ui-performance/3001-environment-keep-alive.md), environment keep-alive | NV-1 steps 2 and 3, NV-8 | Switch time today for a typical environment (click to last paint), reads per switch, and memory with two or three environments mounted. |
| [3002](../../plans/ui-performance/3002-urgent-and-deferred-updates.md), urgent and deferred updates | IN-5, IN-6a, IN-6d | The terminal-latency harness's "agent visible" case on the current tree, after item 2001. |
| [3003](../../plans/ui-performance/3003-startup-shape.md), startup shape | LA-6, LA-7, LA-8a, LA-8b | The startup closure, launch time, a cold load on a slow link, and the layout shift from a recording of a launch. |
| [3004](../../plans/ui-performance/3004-experiments.md), experiments | IN-3, PL-4, PL-5 | Each needs its own before-and-after figure; drop any that shows no gain. |

PL-6f has no item: [to-do 5800](../todo/cross-cutting/5800-file-read-streaming-leftovers.md)
already tracks it.

## Rules every change must keep

From `AGENTS.md` ("Background Work and Transport Invariants") and the area
documents. An optimistic or cached view is acceptable only if all of these
still hold:

- **The backend stays authoritative.** Anything shown early (a snapshot, a
  cached tree, an optimistic row) is replaced by the authoritative answer when
  it arrives, and a failure rolls the view back and tells the user.
- **Unmount is not cancel.** Keeping a view mounted, or unmounting it sooner,
  must not start or stop background work.
- **A prompt dispatch is at-most-once.** The UI may show a prompt as sent
  before the backend answers; it must never send it again on its own, and a
  retry uses the same request id.
- **Approvals deny by default.** Approval and question cards stay pessimistic:
  nothing is shown as approved before the backend confirms it.
- **Closing a tab never deletes the conversation.**
- **Hidden views issue no reads.** A kept-alive or prefetched view must not
  poll, and a prefetch must be a read that does not touch liveness or hydrate
  a session (the bridges' `/activity` rule).
- **Every cache has a bound.** A per-environment tree cache, a kept-alive
  environment list and a Coordinator snapshot store each need a count limit
  and an eviction rule.
- **The renderer's security rules stand.** No inline script in `index.html`;
  preloads stay sandboxed.
- **The startup closure budget is not raised** to admit a feature that could
  load on demand; preloading happens after the first paint.
- **Contract changes are additive** and follow the version-compatibility
  rules.
- **Every visible change ships with screenshots**, before and after, as
  `AGENTS.md` requires.

## Measuring before and after

What exists already:

- **Launch:** `apps/desktop/scripts/measure-launch.ts`, written for efficiency
  item 3001, records the first window and the mounted workspace on a throwaway
  `dev:test` profile. Use it for LA-1 to LA-6.
- **Typing under load:** the browser harness described in
  [`docs/development/terminal-latency.md`](../development/terminal-latency.md#in-a-real-browser).
  Use it for IN-1, IN-2, IN-3 and IN-5.
- **Request counts and bytes:** `mise run efficiency:baseline`
  ([`efficiency-harness.md`](../development/efficiency-harness.md)) and
  [`remote-bandwidth.md`](../development/remote-bandwidth.md). Use them for the
  PL findings.
- **Startup closure:** `apps/web/src/startup-closure.test.ts` and
  `apps/web/scripts/startup-closure.ts`.

What is missing, and would make this kind of work routine:

- **Interaction timing.** There is no measure of click-to-paint. A small
  Playwright harness against a `dev:test` profile with the fixture project
  could record, for a fixed list of interactions (switch environment, switch
  back, open the palette, open settings, open a file, send a prompt against a
  loopback model, press Stop), the time from the input event to the frame that
  shows the result. The browser's Event Timing entries give this without
  instrumenting the app. It must use fake or loopback models only.
- **A slow-link run.** The same harness with the browser's network throttled
  would show what a remote client sees, which is where the PL findings and the
  optimistic changes matter most.

All measurement belongs on an isolated `dev:test` profile with `--fixture`,
never on the production installation.

## Not covered

- **Nothing was measured.** Every payoff rating is an estimate from the code.
- **Not read:** most of `components/settings/` beyond the two controls cited,
  the graph designer and graph run canvases, the design canvas, the Linear and
  GitHub boards, browser preview tabs across an environment switch, the iOS
  application and `apps/web-public/`.
- **Not re-checked:** findings without the **[re-checked]** label were traced
  by one reader. Their first step, as with the efficiency plan, is to open the
  cited lines again.
- **The backend's own latency** (how long a command takes to answer) is the
  efficiency review's subject and is not repeated here. The one backend-side
  item is `docker info` in LA-1.
- **No to-dos were created.** The work items are on the board at
  [`plans/ui-performance/`](../../plans/ui-performance/0000-index.md); none
  has been started.
