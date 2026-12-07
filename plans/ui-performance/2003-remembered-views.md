---
id: 2003
title: "Remembered views: Coordinator, file tree, file tabs"
phase: 2
plan: "NV-1 (step 1), NV-2, NV-5, LZ-3"
status: not-started
depends_on: [1001]
blocked_by: ""
owner: ""
branch: ""
pr: ""
updated: 2026-12-07
---

# 2003 · Remembered views: Coordinator, file tree, file tabs

- **Report:** [NV. Navigation](../../docs/reports/2026-12-07-ui-responsiveness.md#nv-navigation-environments-projects-tabs-and-panels) (NV-1, NV-2, NV-5), [LZ. Lazy features and loading states](../../docs/reports/2026-12-07-ui-responsiveness.md#lz-lazy-features-and-loading-states) (LZ-3)
- **Depends on:** [1001](1001-lazy-first-open.md) (shared file)
- **Blocks:** [2005](2005-lighter-lists-and-polls.md), [3001](3001-environment-keep-alive.md)
- **Parallel with:** 2001, 2002, 2004, 2007
- **Size:** M
- **Area:** `apps/web/src/components/projects`, `hooks/useFilesPanel.ts`, `components/files-panel`, `components/terminal/FileViewerTab.tsx`

## Goal

Three views that open on a spinner today open on what they showed last time
and refresh behind it: the Coordinator, the file tree, and a file tab after an
environment switch. A file opens through one placeholder, not four.

## Findings covered

| ID | What | Where | Evidence | Payoff |
| --- | --- | --- | --- | --- |
| NV-2 | The Coordinator's snapshot is component state that starts `null` with `loading: true`. The panel unmounts whenever another board tab or an environment is shown, and shows a centred spinner until its ensure call resolves. A project opens on this tab. | `apps/web/src/components/projects/useCoordinatorPanelData.ts:78-80`, `:110-113`, `:277-283`; `components/projects/CoordinatorPanel.tsx:267-280`; `components/projects/ProjectWorkspace.tsx:70-78`; `apps/web/src/stores/uiStore.ts:61-65` | re-checked | Medium–High |
| NV-5 | The file tree and changes are cleared when the environment changes, and the tree shows a centred spinner whenever it is loading: on every panel open, every switch to "All files" and every environment change. The backend often answers that the tree is unchanged. | `apps/web/src/hooks/useFilesPanel.ts:457-465`, `:578-580`, `:746-756`, `:1516-1522`; `components/files-panel/AllFilesView.tsx:349-356`; `components/layout/NodeWorkspaceLayout.tsx:150` | re-checked (clear and spinner); traced (when the flag is set) | Medium |
| NV-1 (step 1) | After an environment switch each file tab reloads behind "Loading file…" although its buffer is still in a store; diff tabs show "Loading diff…". | `apps/web/src/components/terminal/FileViewerTab.tsx:604-609`, `:648`, `:812-826`; `components/terminal/DiffViewerTab.tsx:887-896` | traced | Medium |
| LZ-3 | Opening a file passes through four stages in series: the tab skeleton, "Loading file...", "Loading editor...", a bare Monaco spinner. Each starts when the previous one finishes. | `FileViewerTab.tsx:41-59`, `:562-575`, `:812-823`, `:973-977`; `components/terminal/MonacoFileEditor.tsx:98-112`, `:137-141`; `apps/web/src/lib/monaco-loader.ts:91-98` | traced | Medium |

## Work

- [ ] Re-open each cited site on the current tree and record drift in Notes.
- [ ] **NV-2.** Keep the last Coordinator snapshot and git status per project in a node-scoped store (see [`docs/development/node-scopes.md`](../../docs/development/node-scopes.md)). On mount render it at once, then run the same ensure and conditional read. Show the spinner only for a project with nothing stored.
- [ ] **NV-5.** Key the tree, the expanded subtrees and the changes by environment snapshot key in the files-panel store, with a small limit on how many environments are kept. Then remove the clear-on-switch, and show the tree spinner only when the key has no tree. Refresh behind the content with a small indicator.
- [ ] **NV-1, step 1.** In `FileViewerTab`, render the retained buffer at once and revalidate it from disk; replace it only if the file changed and the tab has no unsaved edits. Give the diff tab the same treatment where it holds its last body.
- [ ] **LZ-3.** When a file tab mounts, start the file read, the editor chunk and `ensureMonacoConfigured()` together, gated on the viewer kind so image and diff tabs do not fetch Monaco. Show one editor-shaped placeholder until the editor has content.
- [ ] **LZ-3.** Optionally start the editor chunk when a file row is hovered in the tree. Take this only if 1001's intent-preload helper makes it a few lines.

## Tests

- [ ] Returning to a project's Coordinator renders its last snapshot before `ensureProjectCoordinator` resolves.
- [ ] A late answer for another project is dropped, as today.
- [ ] Switching to an environment whose tree is stored renders that tree with no spinner; switching to one with nothing stored renders the spinner.
- [ ] An environment's tree is never rendered for another environment.
- [ ] The stored-tree limit evicts the least recently used environment.
- [ ] A file tab with a retained buffer renders it at once after an environment switch, and updates when the file changed on disk.
- [ ] A file tab with unsaved edits keeps them after a switch and a revalidation.
- [ ] Opening a text file starts the read and the editor chunk in the same tick; opening an image does not request Monaco.
- [ ] The file-open sequence renders one placeholder, with no intermediate text changes.

## Invariants to keep

- Views rehydrate from an authoritative read (invariant 1): what is shown first is replaced when the read returns, and a failed read is reported.
- The Coordinator's project fencing and revision stamps stay as they are.
- Unsaved edits are never replaced by a revalidation.
- Every new store has a count limit (invariant 11).
- A hidden view issues no reads because of this change.
- Visual change: before and after images of the Coordinator opening, the tree after a switch, and a file opening.

## Decisions

1. **NV-2, where the snapshot lives.**
   - A node-scoped store, bounded to recent projects (recommended): survives the panel unmounting and stays per node.
   - Keep the panel mounted and hidden: no new store. Con: its polls and subscriptions would have to be gated on visibility, a wider change.
2. **NV-5, what to show for a stored tree that may be stale.**
   - The stored tree with a small refresh indicator (recommended): the answer is usually "unchanged".
   - The stored tree dimmed until the read returns: clearer that it is provisional. Con: it flickers on every open.

## Done when

- [ ] The three views open on their last content, shown with before and after images.
- [ ] The file-open stages are one placeholder, shown with key frames.

## Validation

`mise run format:check`, `mise run lint`, `mise run typecheck`, the owning
tests through `mise run test:files`, and `mise run test:browser`. On a
`dev:test` profile with `--fixture`: switch between two environments with the
files panel open, edit a file outside the app and return, reload. Review
preparation runs `mise run test`.

## Notes

None yet.
