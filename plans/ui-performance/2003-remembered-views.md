---
id: 2003
title: "Remembered views: Coordinator, file tree, file tabs"
phase: 2
plan: "NV-1 (step 1), NV-2, NV-5, LZ-3"
status: done
depends_on: [1001]
blocked_by: ""
owner: "build pipeline"
branch: "remembered-views-6b2bb461b4dc-r1"
pr: "#2692"
updated: 2026-12-08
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

- [x] Re-open each cited site on the current tree and record drift in Notes.
- [x] **NV-2.** Keep the last Coordinator snapshot and git status per project in a node-scoped store (see [`docs/development/node-scopes.md`](../../docs/development/node-scopes.md)). On mount render it at once, then run the same ensure and conditional read. Show the spinner only for a project with nothing stored.
- [x] **NV-5.** Key the tree, the expanded subtrees and the changes by environment snapshot key in the files-panel store, with a small limit on how many environments are kept. Then remove the clear-on-switch, and show the tree spinner only when the key has no tree. Refresh behind the content with a small indicator.
- [x] **NV-1, step 1.** In `FileViewerTab`, render the retained buffer at once and revalidate it from disk; replace it only if the file changed and the tab has no unsaved edits. Give the diff tab the same treatment where it holds its last body.
- [x] **LZ-3.** When a file tab mounts, start the file read, the editor chunk and `ensureMonacoConfigured()` together, gated on the viewer kind so image and diff tabs do not fetch Monaco. Show one editor-shaped placeholder until the editor has content.
- [x] ~~**LZ-3.** Optionally start the editor chunk when a file row is hovered in the tree. Take this only if 1001's intent-preload helper makes it a few lines.~~ Not taken, 2026-12-08: see Notes.

## Tests

- [x] Returning to a project's Coordinator renders its last snapshot before `ensureProjectCoordinator` resolves.
- [x] A late answer for another project is dropped, as today.
- [x] Switching to an environment whose tree is stored renders that tree with no spinner; switching to one with nothing stored renders the spinner.
- [x] An environment's tree is never rendered for another environment.
- [x] The stored-tree limit evicts the least recently used environment.
- [x] A file tab with a retained buffer renders it at once after an environment switch, and updates when the file changed on disk.
- [x] A file tab with unsaved edits keeps them after a switch and a revalidation.
- [x] Opening a text file starts the read and the editor chunk in the same tick; opening an image does not request Monaco.
- [x] The file-open sequence renders one placeholder, with no intermediate text changes.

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

- [x] The three views open on their last content, shown with before and after images.
- [x] The file-open stages are one placeholder, shown with key frames.

## Validation

`mise run format:check`, `mise run lint`, `mise run typecheck`, the owning
tests through `mise run test:files`, and `mise run test:browser`. On a
`dev:test` profile with `--fixture`: switch between two environments with the
files panel open, edit a file outside the app and return, reload. Review
preparation runs `mise run test`.

## Notes

### 2026-12-08, build

**Re-check of the cited sites.** Every site was re-opened on `main` at
`f30dc91ae` (1001 merged). None had drifted in substance; line numbers moved
by a few lines at most. The Coordinator snapshot was still component state
reset to `null`/`loading` on mount and project change, with the centred
spinner at `CoordinatorPanel.tsx:267`; `useFilesPanel` still cleared the
tree, changes and subtrees in an effect keyed by the snapshot key (and on
every mount, so every panel open); `AllFilesView` still drew the spinner
whenever `isLoadingTree`; `FileViewerTab` still reset `content` and showed
"Loading file..." on every mount, then "Loading editor..." and Monaco's own
spinner in series.

**What was built.**

- **NV-2.** `stores/coordinatorSnapshotStore.ts`: a node-scoped store of each
  project's last snapshot and repository status, at most
  `MAX_REMEMBERED_COORDINATORS` (8) projects, least recently written dropped
  first. `useCoordinatorPanelData` seeds its state from it on mount and on a
  project change (with `loading` still set), writes every adopted snapshot
  and status to it, and forgets a project whose view read answers `deleted`.
  The ensure call and conditional read run exactly as before; the kept copy
  is never sent as a read stamp, so the first read after a mount returns a
  body. The project fencing, the direct-answer sequence and the revision
  checks are unchanged. If the ensure call fails before this mount confirmed
  the project, the kept view is dropped and forgotten, so the panel shows
  "Coordinator unavailable" as before rather than a stale workspace.
- **NV-5.** `filesPanelStore` holds the shown environment's tree, changes,
  subtrees and their digests under `fileSubtreeKey`, plus up to
  `MAX_RETAINED_FILES_VIEWS` (4) other environments' views in
  `retainedViews` (in memory only). `showFilesView(key)` keeps the shown
  view and restores `key`'s, or nothing, and fences off folder reads for the
  previous key. `useFilesPanel` calls it in a layout effect, so the swap
  lands before paint and before any read for the new key starts; the
  clear-on-switch effect is gone. The publish digests moved from hook refs
  into the store beside the value they describe, so a reopened panel or a
  returning environment sends the digest it holds and an unchanged answer
  costs no write. `hasFileTree`/`hasChanges` say a result was published for
  the shown key; `AllFilesView` draws its spinner only without a tree and
  otherwise a small "Refreshing" status that takes no height (the header's
  refresh icon also spins, as before). The legacy Changes list does the
  same. An unavailable environment's view is forgotten.
- **NV-1, step 1.** `FileViewerTab` reads the tab's buffer from the node's
  `fileDirtyStore` when it mounts. If one is held it draws it at once (no
  placeholder) and the usual read revalidates it: a clean buffer whose file
  changed is replaced through `replaceDocument` (a new document revision, so
  the Markdown editor, which reads its document once, takes it too); a
  buffer with unsaved edits keeps them and a newer disk version becomes the
  existing conflict state; a failed read of a clean buffer is reported as
  before. Edits typed during the read are flushed first.
- **NV-1, step 1, diff tab.** No change. `DiffViewerTab` holds its last body
  only in component state, so nothing of it survives the unmount an
  environment switch causes; keeping it needs a store or the keep-alive in
  [3001](3001-environment-keep-alive.md).
- **LZ-3.** The Monaco, Markdown and HTML editor components are
  `lazyWithPreload`. A file tab's load effect starts, in the same tick as its
  read, the editor chunk and `ensureMonacoConfigured()` for a text file, or
  the Markdown or HTML chunk for those kinds; images and diffs fetch no
  editor. One placeholder, `TabLaunchShimmer` with the `file` shape (the same
  one the pane draws while the tab's own code loads, from 1001), stands for
  the read, the editor chunk and Monaco's start: `MonacoFileEditor` takes a
  `placeholder` prop that it draws instead of its own spinners and keeps over
  the editor until `onMount`. The image tab keeps its "Loading file..." state.
- **LZ-3, hover preload.** Not taken. 1001's `intentPreloadHandlers` would
  need a handler on every file row of a tree that can hold thousands, and a
  preload helper outside `FileViewerTab`'s lazy chunk so the tree does not
  import it. The mount-time preload above already overlaps the chunk with the
  read.

**Decisions.** Both follow the plan's recommendations.

1. NV-2: a node-scoped store bounded to eight projects, not a panel kept
   mounted and hidden (which would need its polls and subscriptions gated on
   visibility).
2. NV-5: the kept tree with a small refresh indicator, not a dimmed tree
   (which would flicker on every open). Four other environments are kept;
   the tree is already bounded by the backend's bounded snapshot.

**Left as it was.** While a kept text file is revalidated its syntax
language is `plaintext` (or the tab's own `language`) until the read
returns its detected language, one round trip; the language is not stored
with the buffer.

**Evidence.** Captured with headless Chromium against a `dev:test` profile
(`--fixture --no-agent-credentials --no-host-seed`, two local environments),
with the named reads delayed in the browser so the state shown while they
are out is visible. "Before" is the same profile with this item's source
files checked out from `f30dc91ae`. The captures are linked below.

- Coordinator, 400 ms after returning to the project with
  `ensure_project_coordinator` delayed 2.5 s:
  [before](evidence/2003/2003-coordinator-return-before.png) and
  [after](evidence/2003/2003-coordinator-return-after.png) (spinner, then the last
  snapshot).
- Files panel and an open `server.ts` tab, 400 ms after switching back to
  an environment with `get_local_file_tree` delayed 2.5 s:
  [before](evidence/2003/2003-tree-and-file-tab-after-switch-before.png) and
  [after](evidence/2003/2003-tree-and-file-tab-after-switch-after.png) (tree spinner and
  editor spinner, then the kept tree with "Refreshing" and the retained
  buffer).
- Opening `server.ts` from the tree with `read_local_file` and the editor
  modules delayed, key frames at 150 ms, 1.3 s, 2.7 s and when the editor
  showed: [before](evidence/2003/2003-file-open-frames-before.png) and
  [after](evidence/2003/2003-file-open-frames-after.png) (blank pane, then the
  editor; after: one file-shaped placeholder, then the editor).

**Validation run here.** Focused suites for the changed files (Coordinator
panel and hook, files panel, store, file tab, Monaco editor), the web
typecheck and `oxlint` on the touched files. On the profile: switching
between the two environments with the panel open; editing `server.ts`
outside the app (`orkestrator environment exec`) while the other environment
was shown, returning (the tab showed the edit) and reloading (still shown).
The full suite and `mise run test:browser` are left to review preparation.
