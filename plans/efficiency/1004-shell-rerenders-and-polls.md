---
id: 1004
title: "Renderer: shell re-renders, broad subscriptions and ungated polls"
phase: 1
plan: "R-1, R-2, R-5, R-6, R-8, R-9, R-10, R-11, R-12, U-4, U-6, U-9, U-10"
status: done
depends_on: []
blocked_by: ""
owner: "build pipeline (efficiency 1004)"
branch: "shell-render-polling-d20dc7312765-r1"
pr: "opened by this branch's pipeline"
updated: 2026-12-06
---

# 1004 · Renderer: shell re-renders, broad subscriptions and ungated polls

- **Report:** [R. Renderer state and shell re-renders](../../docs/reports/2026-12-05-efficiency.md#r-renderer-state-and-shell-re-renders), [U. Renderer rendering and bundle](../../docs/reports/2026-12-05-efficiency.md#u-renderer-rendering-and-bundle) (U-4, U-6, U-9, U-10)
- **Depends on:** none
- **Blocks:** [2003](2003-startup-bundle-and-cli-load.md), [2004](2004-transcript-row-identity.md) (shared files)
- **Parallel with:** 1001, 1002, 1003, 1005, 2002, 2006, 2009, 3001
- **Size:** S–M (thirteen small changes; R-1 is the largest)
- **Area:** `apps/web`

## Goal

A field change on one environment no longer re-renders the whole shell. The
React Compiler is not applied in the build (see
[3002](3002-react-compiler-decision.md)), so every boundary here is written by
hand.

## Findings covered

| ID | What | Where | Evidence | Impact |
| --- | --- | --- | --- | --- |
| R-1 | The root `ConnectedApp` re-renders the whole shell on every environment record change: hooks under it subscribe to the whole `state.environments` array. | `apps/web/src/App.tsx:262`, `:281`; `hooks/useGlobalActivityMonitor.ts:11`; `hooks/useUnreadEnvironmentSync.ts:52`; `components/layout/WorkspaceContent.tsx:103`, `:182` | re-checked | High |
| R-2 | Sidebar: the row memo is defeated (`handleSelectEnvironment` depends on `allEnvironments`), the activity snapshot is always replaced with fresh objects, the activity sort runs in project mode, and a per-row `find` makes each render O(rows × environments). | `components/sidebar/HierarchicalSidebar.tsx:445-468`, `:721-757`, `:828-848`, `:999-1011`, `:1089-1106`; `stores/agentActivityStore.ts:46-55` | re-checked | High |
| R-5 | `useEnvironments` subscribes four action-only callers to the whole environments array. | `hooks/useEnvironments.ts:808-840`; callers `WorkspaceContent.tsx:187`, `useActionBarController.ts:419`, `AppDialogHost.tsx:215`, `CreateEnvironmentFlowDialog.tsx:269` | traced | Medium |
| R-6 | `buildPipelineStore` rebuilds both environment-id Sets on every pipeline write. | `stores/buildPipelineStore.ts:72-96`, `:117-150` | traced | Medium |
| R-8 | The native session activity poll is a raw 10 s interval with no visibility gate. | `stores/nativeSessionActivityStore.ts:20`, `:82-92` | traced | Low–Medium |
| R-9 | `useNodeDockerAvailability` polls per node while hidden and sets a new object on unchanged answers. | `hooks/useNodeDockerAvailability.ts:12`, `:33-57` | traced | Low |
| R-10 | Two Kanban ticket-sync hooks poll ungated every 30 s and re-read on every board change. | `components/kanban/TicketSyncStrip.tsx:64-90`, `:160-176`; `KanbanBoard.tsx:296-298` | traced | Low |
| R-11 | Broad subscriptions in always-mounted components; `AgentInfoButton` subscribes to the active session's whole projection at streaming rate while its popover is closed. | `components/pane-layout/DraggableTab.tsx:125-126`; `PaneLeafContainer.tsx:169-175`; `components/kanban/KanbanBoard.tsx:280`; `KanbanCard.tsx:226-236`; `components/layout/AgentInfoButton.tsx:435-442`; `components/environments/useAgentRegistryRead.ts:180` | traced | Low–Medium |
| R-12 | The node snapshot writer captures and stringifies the whole snapshot every 30 s per scope. | `lib/node-snapshots.ts:85-87`, `:572-610` | traced | Low |
| U-4 | Message parts are not memoised; `ToolPart` pretty-prints its arguments while collapsed; `TextPart` splits the whole text for a line count. | `components/chat/NativeMessage.renderer.tsx:57-168`, `:214`, `:250`; `NativeMessage.basic-parts.tsx:457`, `:624-637`; `NativeMessage.file-parts.tsx:539`, `:588-593` | traced | Medium |
| U-6 | Every file tree node subscribes to the whole expanded-folder array and receives unstable callbacks. | `components/files-panel/FileTreeNode.tsx:115`, `:134-136`, `:225-272`; `AllFilesView.tsx:179`, `:220`, `:423-446` | traced | Low–Medium |
| U-9 | The diff viewer re-renders every loaded line on hunk navigation. | `components/changes/ChangeHunksView.tsx:133`, `:178-192`, `:205-240`; `components/terminal/DiffViewerTab.tsx:568`, `:610-615`, `:889-921` | traced | Low–Medium |
| U-10 | The transcript list body runs twice per update and re-invokes item content for all mounted rows. | `components/chat/VirtualizedMessageList.tsx:183-196`, `:342-407`, `:1142-1178`; `lib/transcript-scroll/arrivals.ts:100-119` | traced | Low |

## Work

- [x] Re-open each cited site on the current tree and record drift in Notes.
- [x] **Baseline.** Before changing anything, record React Profiler commit counts for one fixture action (change one field of one environment with ten environments in the sidebar) so the result can be stated. This is a plain small fix, so the baseline is for the record, not a gate.
- [x] **R-1.** Move the effect-only services (`useNodeWorkspaceServices`, `useNodeBootHydration` and what they call) into a component that renders `null` beside `AppShell`. Where a hook needs only ids, select a shallow id list (`useShallow`).
- [x] **R-2.** Read environments through `getState()` inside `handleSelectEnvironment` and its sibling handler so their identities are stable; return the existing state from `replaceActivitySnapshot` when both records are shallow-equal; sort by activity only in activity mode; build one id-to-environment map per render.
- [x] **R-5.** Export an actions-only hook (`useEnvironmentActions`) and move the four callers to it.
- [x] **R-6.** Keep the previous Set when membership is unchanged.
- [x] **R-8, R-9, R-10.** Move the three polls to `startCoordinatedPoll` with one read on becoming visible; compare before setting state.
- [x] **R-11.** Select by id in the tab and pane components; in `AgentInfoButton`, select only the fields shown while the popover is closed.
- [x] **R-11 (added 2026-12-06).** `GraphLaunchDialog`, which the Kanban board keeps mounted, subscribed to the whole environment list while closed; it now reads the list only while open.
- [x] **R-12.** Capture only when a subscribed store has changed since the last write (a dirty flag).
- [x] **U-4.** `memo` on the three part components; format tool arguments only when expanded; compute the line count only when it is used.
- [x] **U-6.** Use a boolean selector per node, as the neighbouring lines already do, and stabilise the callbacks.
- [x] **U-9.** `memo` the hunk and line components; pass the active hunk only to the file that owns it.
- [ ] ~~**U-10.** Read `messages` through a ref inside `itemContent` so the callback keeps its identity.~~ Struck 2026-12-06: the fix saves nothing (see Notes, U-10).

## Tests

- [x] A render-count test: changing one environment's field does not re-render `ActionBar` or an unrelated sidebar row.
- [x] `replaceActivitySnapshot` with equal content keeps the store state's identity.
- [x] `useEnvironmentActions` does not re-render its caller when the environments array changes.
- [x] `buildPipelineStore` keeps Set identity across a write that does not change membership.
- [x] Each of the three polls issues no read while the document is hidden and one read on becoming visible.
- [x] A collapsed `ToolPart` does not call `JSON.stringify` on its arguments.
- [x] Expanding one folder re-renders only the affected nodes.
- [x] The owning tests of every changed component still pass.

## Invariants to keep

- The services moved out of `ConnectedApp` still run once for the command scope and keep their documented order.
- Unmount is not cancel: a poll stopped while hidden resumes from an authoritative read, and background work is untouched.
- Scoped stores are read through their node scope (`scope.store(def)`, `useNodeScope()`); do not add `getState` statics to a scoped hook.
- No visual change is intended. If any pixel changes, show before and after images in the transcript as `AGENTS.md` requires.

## Decisions

1. **R-1, how to stop the root re-render.**
   - A null-rendering services component beside `AppShell` (recommended): removes the subscription from the root without touching the hooks' logic.
   - Narrow each hook's selector in place: smaller diff. Con: every later hook added under the root can bring the problem back.
2. **Scope against 3002.** These fixes are needed whether or not the compiler is enabled: the compiler memoises inside a component, but a store subscription that returns a new array or object still re-renders its subscriber.

## Done when

- [x] The render-count test passes, and the Profiler commit counts for the fixture action are recorded before and after in Notes.
- [x] No poll in the three hooks runs while the window is hidden.

## Validation

`mise run format:check`, `mise run lint`, `mise run typecheck`, the owning
tests through `mise run test:files`, and `mise run test:browser` because
renderer flows are touched. Follow the frontend-to-browser cycle in
`AGENTS.md` on an isolated `dev:test` profile with `--fixture`: primary path,
reload, the inactive-environment path, desktop and narrow viewport. Review
preparation runs `mise run test`.

## Notes

### Drift (2026-12-06, against `cd59fada5`)

All cited sites were re-opened. Line drift was small and nothing had been fixed
already, except as noted:

- R-2: `HierarchicalSidebar.tsx` handler at `:721-756`, activity sort at
  `:444-466`; the per-row `find`s were at `:1077`, `:1081`, `:1091`.
- R-10: the leaf hook is at `TicketSyncStrip.tsx:57-94`, the status hook at
  `:136-172`, the `KanbanBoard` call sites at `:294-298`.
- R-11: `useAgentRegistryRead.ts:180` is not a broad subscription. It set a
  new result object after every read, even an unchanged one. Fixed as that.
  `KanbanCard.tsx` is one line off. `KanbanBoard.tsx:280` subscribed to the
  whole list only to name an environment in a callback.
- R-12: the writer is at `node-snapshots.ts:558-640`.
- R-8: the compare-before-set was already present (`sameSessions`); only the
  poll changed.
- U-9: `DiffViewerTab` already passed a non-null active hunk only to the file
  that owns it. The re-render came from new props on every file (an inline
  `onSelectHunk`, a new `hunkActions` function, a new `commentContext`) and no
  memoisation.

### Measurement (Baseline box and the first Done-when box)

Fixture action: change one field (`prState`) of one environment that is not
selected, with ten environments in one project. Counted with React
`<Profiler>` commits and render counters in the tests named below. The
"before" figures come from the same tests run on a checkout of `cd59fada5`.

| What | Counter | Before | After |
| --- | --- | --- | --- |
| App root (`ConnectedApp`) | renders of the shell (`AppShell`) | 1 | 0 |
| Sidebar, project mode | Profiler commits of the sidebar | 2 | 1 |
| Sidebar, project mode | renders of the 9 unrelated rows | 9 | 0 |
| Sidebar, activity mode | Profiler commits of the sidebar | 2 | 1 |
| Sidebar, activity mode | renders of the 9 unrelated rows | 9 | 0 |
| Action bar (real stores) | Profiler commits of `ActionBar` | 1 | 0 |

The changed row renders once in both. The sidebar's remaining commit is the
changed row itself; the second commit was the activity snapshot being
replaced with equal content. Tests: `App.test.tsx` ("a field change on one
environment does not re-render the app root"),
`HierarchicalSidebar.render-count.test.tsx`, `ActionBar.render-count.test.tsx`.

### What changed, by finding

- **R-1.** The command scope's effect-only services (`useNodeWorkspaceServices`,
  `useNotificationSoundService`, the scope-services start, and
  `useNodeBootHydration`) moved from `ConnectedApp` into `CommandScopeServices`,
  which renders `null`. It is rendered as the last child of `ConnectedApp`, a
  sibling after the shell, so its effects still run in the documented order:
  after the shell's subtree and before `ConnectedApp`'s own, as when they were
  called there. `WorkspaceContent` and `useUnreadEnvironmentSync` now select
  the selected environment's record instead of the whole list.
  `useNodeBootHydration` keeps the whole list. It now re-renders only the null
  component, and its "a failed restore is retried on the next change to the
  list" contract depends on seeing every change, which an id list would
  narrow.
- **R-2.**
  - `replaceActivitySnapshot` returns without setting state when both records
    are shallow-equal.
  - The activity sort runs only in activity mode.
  - Rows are looked up in one id map per render.
  - `handleSelectEnvironment`, the search handler and the fork handler read
    the list through a latest-value ref (updated in a layout effect), so their
    identities no longer follow the list. This is a ref rather than
    `getState()` because the sidebar's list comes from `useEnvironments`, and
    a ref reads the same list the rows were rendered from.
- **R-5.** `useEnvironmentActions` is exported from `useEnvironments.ts` and
  the `@/hooks` barrel. `useEnvironments` is that hook plus the list, loading
  and error. The four callers moved to it. The action bar used to load the
  selected project's list through `useEnvironments(selectedProjectId)`. It
  now does that load with its own effect, so that behaviour is unchanged.
- **R-6.** `buildPipelineStore` keeps each derived id Set while membership is
  unchanged.
- **R-8, R-9, R-10.**
  - All three polls use `startCoordinatedPoll`. They read nothing while
    hidden and read once on becoming visible.
  - R-9 keeps its state when the answer is unchanged.
  - R-10's two hooks share one reader. A board change triggers one debounced
    re-read (300 ms) instead of tearing down the listeners and the poll.
  - Equal answers set no state.
- **R-11.**
  - Tabs select their own session's name.
  - Panes select their environment's `activePaneId`.
  - `AgentInfoButton` follows only the provider session id while closed and
    subscribes to the projection only while open.
  - `useAgentRegistryRead` keeps an unchanged answer.
  - The Kanban board reads the environment name when its callback runs.
  - `KanbanCard` reads a shared per-task index of newest pipelines, cached per
    pipelines Map.
  - `GraphLaunchDialog` subscribes to the list only while open (the added box).
- **R-12.** The snapshot writer subscribes to the five stores it captures and
  captures and stringifies only when one changed, a clear happened, the node
  id moved, or no write has succeeded yet.
- **U-4.**
  - `MessagePart`, `ToolPart` and `TextPart` are memoised.
  - `ToolPart` formats its arguments only while expanded.
  - `TextPart`'s line count uses `exceedsLineCount`, which runs only when the
    prompt is truncated and stops at the limit.
- **U-6.** Each file tree node selects a boolean. The click, context-select
  and rename callbacks are stable.
- **U-9.** The hunk and line components (`UnifiedHunk`, `SplitHunk`,
  `UnifiedLine`, `SplitLine`) and each file (`DiffViewerFile`) are memoised,
  with stable callbacks. Limitation: inside the one or two files that hunk
  navigation touches in the commentable path, `CommentableHunks`
  (`DiffComments.tsx`) builds a new `annotations` object per render, so line
  memoisation does not hold there. Untouched files are skipped entirely.
- **U-10 (struck 2026-12-06).** react-virtuoso 4.18.19 publishes `data` and
  `itemContent` in one layout effect. Its `listState` re-emits on every data
  change, and the items render calls `itemContent` inline for every mounted
  row. A stable callback therefore saves no calls. The second run of the list
  body is the derive-from-previous-render pattern that keeps `firstItemIndex`
  in step with `data`. Removing it would need ref writes during render, which
  the `react/refs` rule forbids. No change was made.

### Tests added

- `App.test.tsx`: "a field change on one environment does not re-render the app root".
- `HierarchicalSidebar.render-count.test.tsx`: one environment's field change re-renders only its row, in project and activity mode.
- `ActionBar.render-count.test.tsx`: an unselected environment's change does not re-render the action bar.
- `useGlobalActivityMonitor.test.tsx`: "an equal snapshot keeps the store state's identity".
- `useEnvironments.scopes.test.tsx`: "useEnvironmentActions does not re-render its caller when the environments change".
- `buildPipelineStore.test.ts`: Set identity across a write that keeps membership, and replacement when it changes.
- `nativeSessionActivityStore.test.ts`, `useNodeDockerAvailability.test.tsx`, `TicketSyncStrip.test.tsx`: no read while hidden and one read on becoming visible, for each poll. Also unchanged answers keep state (R-9, R-10) and a burst of board changes shares one read (R-10).
- `node-snapshots.test.ts`: "a tick captures nothing until a captured store changes".
- `NativeMessage.renderer.test.tsx`: "a collapsed ToolPart does not call JSON.stringify on its arguments", plus memoisation tests. `NativeMessage.file-parts.test.tsx`: `exceedsLineCount`.
- `FilesPanelViews.test.tsx`: "expanding one folder re-renders only the affected nodes".
- `DiffViewerTab.test.tsx`: hunk navigation re-renders only the hunks it moves between.
- `DraggableTab.test.tsx`, `AgentInfoButton.test.tsx`, `useAgentRegistryRead.push.test.tsx`, `KanbanCard.test.tsx`, `GraphLaunchDialog.test.tsx`: the R-11 narrowings.

### Visual

No visual change is intended and none was seen. Desktop and 390 px
screenshots were taken from an isolated `dev:test` profile after the change.

### Open

- Nothing needs maintainer or user sign-off in this item.
- `CommentableHunks` annotations (U-9 limitation above) are outside this
  item's findings. They are tracked as a Kanban ticket, "Diff viewer:
  CommentableHunks rebuilds annotations each render, defeating line
  memoisation".

## Work log

- 2026-12-06: built on branch `shell-render-polling-d20dc7312765-r1`.
  - Baseline taken from a checkout of `cd59fada5` with the new render-count
    tests.
  - Owning tests, the whole web package suite, lint, format and the web
    typecheck pass.
  - Browser pass on an isolated `dev:test` profile with three local
    environments: select, switch away, a CLI start of an unselected
    environment reaching its row live, return, reload, and desktop and
    narrow viewports. No page errors.
