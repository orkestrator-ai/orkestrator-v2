---
id: 2004
title: "First-visit reads, pointer-down selection, instant tab close"
phase: 2
plan: "NV-3, NV-4, NV-6, FB-5"
status: not-started
depends_on: [2001]
blocked_by: ""
owner: ""
branch: ""
pr: ""
updated: 2026-12-07
---

# 2004 · First-visit reads, pointer-down selection, instant tab close

- **Report:** [NV. Navigation](../../docs/reports/2026-12-07-ui-responsiveness.md#nv-navigation-environments-projects-tabs-and-panels) (NV-3, NV-4, NV-6), [FB. Feedback on user actions](../../docs/reports/2026-12-07-ui-responsiveness.md#fb-feedback-on-user-actions) (FB-5)
- **Depends on:** [2001](2001-composer.md) (shared file)
- **Blocks:** [3004](3004-experiments.md)
- **Parallel with:** 2002, 2003, 2005, 2007
- **Size:** M
- **Area:** `apps/web/src/components/terminal/TerminalContainer.view.tsx`, `lib/pane-layout-authoritative.ts`, `hooks/useNativeAgentSession.ts`, `components/pane-layout`, `components/environments/EnvironmentRow.tsx`. Read [`bridges/AGENTS.md`](../../bridges/AGENTS.md) on which reads may touch a session.

## Goal

The first visit to an environment and the first open of a chat tab each wait
on one read less, selection responds on press, and a closed tab disappears at
once.

## Findings covered

| ID | What | Where | Evidence | Payoff |
| --- | --- | --- | --- | --- |
| NV-3 | Pane-layout hydration starts only when the container mounts. It awaits `get_pane_layout` and a per-environment Multi Review list that boot hydration has already loaded, then the pane dependencies; only then do tabs start their reads. A tab shimmer shows meanwhile. | `apps/web/src/components/terminal/TerminalContainer.view.tsx:901-921`, `:2255`, `:2301-2313`; `apps/web/src/lib/pane-layout-authoritative.ts:705-741`; `components/layout/WorkspaceContent.tsx:116-126` | traced | Medium |
| NV-4 | With a cached projection, the transcript read starts beside the adopt call. Without one, the adopt is awaited first and the read follows, behind a "Connecting…" state. | `apps/web/src/hooks/useNativeAgentSession.ts:2500-2519`, `:2541-2551`, `:2605`; `components/chat/NativeChatShell.tsx:564-577` | re-checked | Medium |
| NV-6 | Tabs and sidebar rows act on `onClick` (button release). Hover only opens tooltips. No data is prefetched anywhere in the renderer. | `apps/web/src/components/pane-layout/DraggableTab.tsx:444`; `components/environments/EnvironmentRow.tsx:655`; `TerminalContainer.view.tsx:864-869` | re-checked | Low–Medium |
| FB-5 | `closeTabs` awaits `discardTabDraft` for every tab before it removes any. For an agent tab that is a backend delete with retries, queued behind pending draft saves. | `apps/web/src/components/pane-layout/DraggableTabBar.tsx:96-100`, `:136`, `:242-262`, `:288-292`; `apps/web/src/lib/compose-draft-persistence.ts:258-281` | re-checked (the await); traced (the delete) | Medium |

## Work

- [ ] Re-open each cited site on the current tree and record drift in Notes.
- [ ] **NV-3.** Remove the per-environment Multi Review list read from the hydration gate where boot hydration has already loaded it; keep it for an environment boot hydration did not cover.
- [ ] **NV-3.** Add a prefetch of the pane layout that fills the same cache hydration reads: on `pointerenter` and `pointerdown` of a sidebar row, and for the most recently used few environments when the window is idle after boot.
- [ ] **NV-4.** Start the transcript read beside the adopt for any tab with a persisted provider session id, not only when a cached projection matches. First check it against the establishment-failure handling at `hooks/useNativeAgentSession.ts:2500-2509`: a read that returns before a failed adopt must not leave rows on screen for a session that was not established.
- [ ] **NV-4.** On `pointerenter` of an inactive tab that has never been read this session, start its read early. Confirm with `bridges/AGENTS.md` that the read used does not count as a liveness touch that would keep an idle session attached; if it does, drop this box and keep only the parallel read.
- [ ] **NV-6.** Select on `pointerdown` for the primary button with no modifier held, for pane tabs and sidebar rows. Keep `onClick` for keyboard activation and assistive technology.
- [ ] **NV-6.** Check the sidebar row's drag threshold before changing it (it was not checked for the report). If a press-and-drag would now select first, select on `pointerdown` only for tabs.
- [ ] **FB-5.** Remove the tab from the pane at once and run the draft discard behind it. On a `DraftRevisionConflictError`, bring the tab back and say why.

## Tests

- [ ] Hydrating an environment that boot hydration covered issues no second Multi Review list read.
- [ ] A prefetched layout is used by hydration without a second `get_pane_layout`.
- [ ] A prefetch for an environment the user never opens changes no visible state.
- [ ] For a tab with a provider session id and no cached projection, the transcript read is issued before the adopt resolves.
- [ ] A failed adopt leaves no rows from the early read.
- [ ] A primary-button press without modifiers selects on `pointerdown`; with a modifier it does what it does today; a drag past the threshold still drags.
- [ ] Enter and Space still select.
- [ ] Closing an agent tab removes it before the discard resolves; a revision conflict restores it.
- [ ] Closing a file tab with unsaved edits still asks first.

## Invariants to keep

- Layout reads keep their compare-and-swap revisions and the reconcile and `finishHydration` contract. A prefetch only warms the cache.
- A prefetch never touches liveness, hydrates a transcript on the bridge or re-attaches an idle session, and hidden tabs still issue no reads on their own (`useNativeAgentSession.ts:2769-2780`).
- Closing a tab never deletes the conversation (invariant 13). FB-5 changes only when the tab disappears.
- The draft-conflict rule and the unsaved-file confirmation stay.
- Multi-select, range select and context menus on sidebar rows and tabs behave as today.

## Decisions

1. **NV-3, what triggers the layout prefetch.**
   - Pointer intent plus a few recent environments at idle (recommended): covers the common switch with a small, bounded number of reads.
   - Pointer intent only: no reads for environments the user does not approach. Con: keyboard navigation gets nothing.
   - Every environment at boot: never waits. Con: one read per environment on every launch, which the boot path was just trimmed to avoid.
2. **NV-6, which controls select on press.**
   - Pane tabs and sidebar rows (recommended), if the row's drag threshold allows it.
   - Pane tabs only: no risk to sidebar drag and multi-select.

## Done when

- [ ] The number of backend reads between a click on an unvisited environment and its tabs appearing is recorded before and after in Notes.
- [ ] Tab close and selection are shown with key frames.

## Validation

`mise run format:check`, `mise run lint`, `mise run typecheck`, the owning
tests through `mise run test:files`, and `mise run test:browser`. On a
`dev:test` profile with `--fixture` and a loopback model: first visit to an
environment after a reload, a chat tab never opened this session, tab drag,
multi-select in the sidebar, the inactive-environment path. Review
preparation runs `mise run test`.

## Notes

None yet.
