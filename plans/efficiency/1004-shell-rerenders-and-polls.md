---
id: 1004
title: "Renderer: shell re-renders, broad subscriptions and ungated polls"
phase: 1
plan: "R-1, R-2, R-5, R-6, R-8, R-9, R-10, R-11, R-12, U-4, U-6, U-9, U-10"
status: not-started
depends_on: []
blocked_by: ""
owner: ""
branch: ""
pr: ""
updated: 2026-12-05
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

- [ ] Re-open each cited site on the current tree and record drift in Notes.
- [ ] **Baseline.** Before changing anything, record React Profiler commit counts for one fixture action (change one field of one environment with ten environments in the sidebar) so the result can be stated. This is a plain small fix, so the baseline is for the record, not a gate.
- [ ] **R-1.** Move the effect-only services (`useNodeWorkspaceServices`, `useNodeBootHydration` and what they call) into a component that renders `null` beside `AppShell`. Where a hook needs only ids, select a shallow id list (`useShallow`).
- [ ] **R-2.** Read environments through `getState()` inside `handleSelectEnvironment` and its sibling handler so their identities are stable; return the existing state from `replaceActivitySnapshot` when both records are shallow-equal; sort by activity only in activity mode; build one id-to-environment map per render.
- [ ] **R-5.** Export an actions-only hook (`useEnvironmentActions`) and move the four callers to it.
- [ ] **R-6.** Keep the previous Set when membership is unchanged.
- [ ] **R-8, R-9, R-10.** Move the three polls to `startCoordinatedPoll` with one read on becoming visible; compare before setting state.
- [ ] **R-11.** Select by id in the tab and pane components; in `AgentInfoButton`, select only the fields shown while the popover is closed.
- [ ] **R-12.** Capture only when a subscribed store has changed since the last write (a dirty flag).
- [ ] **U-4.** `memo` on the three part components; format tool arguments only when expanded; compute the line count only when it is used.
- [ ] **U-6.** Use a boolean selector per node, as the neighbouring lines already do, and stabilise the callbacks.
- [ ] **U-9.** `memo` the hunk and line components; pass the active hunk only to the file that owns it.
- [ ] **U-10.** Read `messages` through a ref inside `itemContent` so the callback keeps its identity.

## Tests

- [ ] A render-count test: changing one environment's field does not re-render `ActionBar` or an unrelated sidebar row.
- [ ] `replaceActivitySnapshot` with equal content keeps the store state's identity.
- [ ] `useEnvironmentActions` does not re-render its caller when the environments array changes.
- [ ] `buildPipelineStore` keeps Set identity across a write that does not change membership.
- [ ] Each of the three polls issues no read while the document is hidden and one read on becoming visible.
- [ ] A collapsed `ToolPart` does not call `JSON.stringify` on its arguments.
- [ ] Expanding one folder re-renders only the affected nodes.
- [ ] The owning tests of every changed component still pass.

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

- [ ] The render-count test passes, and the Profiler commit counts for the fixture action are recorded before and after in Notes.
- [ ] No poll in the three hooks runs while the window is hidden.

## Validation

`mise run format:check`, `mise run lint`, `mise run typecheck`, the owning
tests through `mise run test:files`, and `mise run test:browser` because
renderer flows are touched. Follow the frontend-to-browser cycle in
`AGENTS.md` on an isolated `dev:test` profile with `--fixture`: primary path,
reload, the inactive-environment path, desktop and narrow viewport. Review
preparation runs `mise run test`.

## Notes

## Work log
