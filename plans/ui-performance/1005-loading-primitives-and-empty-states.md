---
id: 1005
title: "Loading primitives, empty states and the Kanban board"
phase: 1
plan: "LZ-6, LZ-7, LZ-8b, NV-7, FB-7"
status: done
depends_on: []
blocked_by: ""
owner: "build pipeline"
branch: "20261207-203111-2f61a2394808"
pr: ""
updated: 2026-12-07
---

# 1005 · Loading primitives, empty states and the Kanban board

- **Report:** [LZ. Lazy features and loading states](../../docs/reports/2026-12-07-ui-responsiveness.md#lz-lazy-features-and-loading-states), [NV. Navigation](../../docs/reports/2026-12-07-ui-responsiveness.md#nv-navigation-environments-projects-tabs-and-panels) (NV-7), [FB. Feedback on user actions](../../docs/reports/2026-12-07-ui-responsiveness.md#fb-feedback-on-user-actions) (FB-7)
- **Depends on:** none
- **Blocks:** [2005](2005-lighter-lists-and-polls.md) (shared files)
- **Parallel with:** 1001, 1002, 1003, 1004, 2007
- **Size:** S–M
- **Area:** `apps/web/src/components/ui`, the sidebar, `components/kanban`, `stores/kanbanStore.ts`

## Goal

A shared skeleton and a delayed-loading hook exist and are used where this
item touches. No view shows its "nothing here" state while its first load is
still running. The Kanban board shows its last cards at once and a new ticket
appears when it is created.

## Findings covered

| ID | What | Where | Evidence | Payoff |
| --- | --- | --- | --- | --- |
| LZ-7 | `components/ui/` has no skeleton. Counted on 2026-12-07, tests excluded: 206 files use `animate-spin`, 16 use `animate-pulse`, 3 mention a skeleton. The only delayed-loading helper is private to one dialog. | `apps/web/src/components/ui/`; `components/environments/CreateEnvironmentDialog.tsx:294`; `components/pull-requests/pull-request-shared.tsx:121` | re-checked (the counts) | Medium, cumulative |
| LZ-6 | The sidebar shows "add your first project" whenever there are no projects and `isLoading` is false, and the store starts with `isLoading: false`, `hasLoaded: false`. The activity list's "No environments yet" has no gate. How long the window is before the first load starts was not established. | `apps/web/src/components/sidebar/HierarchicalSidebar.tsx:995-999`; `apps/web/src/stores/projectStore.ts:67-68`; `components/sidebar/ActivityEnvironmentList.tsx:227-230` | re-checked | Low–Medium |
| NV-7 | The Kanban store holds one project's tasks and reloads them on every mount. The board never reads `isLoading`, so every column shows "Drop tasks here" until the cards arrive. | `apps/web/src/stores/kanbanStore.ts:201-226`; `components/kanban/KanbanBoard.tsx:184-193`, `:277-279`, `:297-300` | re-checked | Medium |
| FB-7 | Kanban create, delete and comment change the board only after the round trip; a failed create or comment is only logged. Drag and drop in the same store is already optimistic with rollback. | `apps/web/src/stores/kanbanStore.ts:231-238`, `:314-318`, `:333-367`, `:371-379` | re-checked (create); traced (delete, comment) | Medium |
| LZ-8b | A transcript image's placeholder is a fixed 10 rem box that changes to the image's size when the bytes arrive. | `apps/web/src/components/chat/rich/MediaBlock.tsx:343-345`, `:356-362`, `:379` | traced | Low |

## Work

- [x] Re-open each cited site on the current tree and record drift in Notes.
- [x] **LZ-7.** Add `components/ui/skeleton.tsx` (check shadcn/ui's current skeleton first) and a hook `useDelayedFlag(active, { delayMs, minVisibleMs })` that turns true only after the delay and stays true for the minimum time. Move the private helper in `CreateEnvironmentDialog.tsx` onto it.
- [x] **LZ-7.** Write the rule into [`docs/development/agent-testing.md`](../../docs/development/agent-testing.md) or the UI section of `AGENTS.md`, whichever the maintainer prefers (Decision 2): last known content first; else a skeleton shaped like the content; a spinner only for an action in progress, and only after the delay.
- [x] **LZ-6.** Gate the sidebar's and the activity list's first-run empty states on `hasLoaded`. Before that, show skeleton rows, unless the snapshot has already supplied rows.
- [x] **NV-7.** Keep tasks per project for a small number of recent projects and revalidate on mount. Render a column skeleton when a project has nothing cached, and the empty column state only once the load has finished.
- [x] **FB-7.** Insert a new ticket at once under a temporary id and replace it with the backend's record. Remove a deleted ticket at once. Append a comment at once. On failure roll back and toast, as drag and drop already does.
- [x] **LZ-8b.** Size the image placeholder from the width and height the row already carries, within the existing maximum height.

## Tests

- [x] `useDelayedFlag` stays false for a load shorter than the delay and stays true for the minimum time once shown.
- [x] The sidebar renders no "add your first project" before `hasLoaded`, and renders it after a load that returns nothing.
- [x] Returning to a project's board renders its cached cards before the read resolves.
- [x] A board with nothing cached renders the skeleton, not "Drop tasks here", while loading.
- [x] A created ticket is in the board before `addKanbanTask` resolves and is removed, with a toast, when it rejects.
- [x] A late answer for a project the user has left does not replace the current board (the store's existing `currentProjectId` guard).
- [x] The image placeholder has the image's aspect ratio before the bytes arrive.

## Invariants to keep

- The backend assigns ticket ids. A temporary id never reaches a backend call or a link.
- The per-project task cache has a count limit and an eviction rule (invariant 11).
- A cached board is replaced by the authoritative read when it arrives; a failed read says so and keeps the cached cards marked as possibly stale.
- Drag and drop keeps its current behaviour.
- Visual changes: before and after images of the sidebar's first load, the board's first load and a ticket create.

## Decisions

1. **NV-7, how many projects' tasks to keep.**
   - A small fixed number of recent projects (recommended; three to five): covers switching between a few boards with a bounded cost.
   - Every project visited this session: never reloads from nothing. Con: unbounded for a long session.
2. **LZ-7, where the loading rule is written down.**
   - A short section in `AGENTS.md` under "UI Components" (recommended): every agent reads it.
   - `docs/development/agent-testing.md`: keeps `AGENTS.md` shorter. Con: read only by agents testing UI.

## Done when

- [x] The two primitives exist and the views this item touches use them.
- [x] The images listed above are in the pull request.

## Validation

`mise run format:check`, `mise run lint`, `mise run typecheck`, the owning
tests through `mise run test:files`, and `mise run test:browser`. On a
`dev:test` profile with `--fixture`: a first load, a reload, a board revisit,
desktop and narrow viewport. Review preparation runs `mise run test`.

## Notes

Built on 2026-12-07 against `main` at `8c206a56f`.

**Drift found when re-opening the cited sites.** None of the cited code had
moved. Two facts differed from the plan's wording:

- LZ-6: the sidebar showed "Loading projects..." text only while
  `isLoading` was true, so the window before the first read starts (store
  `isLoading: false`, `hasLoaded: false`) showed "No projects yet" with
  "Add your first project", as the report says. The environment store has no
  `hasLoaded`; its per-project `authoritativeProjectIds` (already used by
  `useBoundMachineView`) is the equivalent, so the activity list waits for
  every project's list to be read.
- LZ-8b: a transcript row carries no image width or height today (Markdown
  images have only `src`, `alt` and `title`). The placeholder therefore takes
  the image's own `width`/`height` attributes when the source gives them,
  otherwise the size this window saw the last time it showed the same image
  (a bounded memory of 512 sizes, filled on load), so a message scrolled back
  into view or a reopened tab keeps its shape. A first-ever view of an image
  with no declared size still uses the bounded 4:3 box.

**Decisions taken** (the plan's recommended options):

1. NV-7: four boards are kept (`MAX_CACHED_KANBAN_BOARDS`), the open one
   included, least recently opened dropped first. A late answer for a board
   the user left refreshes only that board's existing cache entry.
2. LZ-7: the rule is in `AGENTS.md`, "UI Components" → "Loading states".

**How the rest was built.**

- Skeletons appear at once rather than through `useDelayedFlag`: they stand
  in for blank space, not content, and delaying them would only leave the
  space blank for longer. The hook is for spinners and progress labels; the
  create-environment dialog's "Connecting to …" label uses it.
- FB-7: a new ticket is shown under a `pending-ticket:` id as a
  non-interactive card (no open, drag, menu or link) until the backend
  answers. Every store action refuses a pending id, so it cannot reach a
  backend call. A deleted ticket leaves at once and a refresh during the
  delete does not bring it back; a failed delete puts it back with a toast. A
  comment shows at once marked "Saving…" (no delete button while its id is
  temporary); a failure removes it, toasts and puts the text back in the
  comment box. A failed create toasts once from the store; the dialog's own
  "Failed to create task" toast was removed so it is not doubled, and its
  draft keeps what was typed.
- The board shows column skeletons only while it has nothing for the project
  (`tasksSource: "none"`); a failed read with cached cards keeps them and says
  they are from the last visit.
