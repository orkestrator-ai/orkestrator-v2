---
id: 2004
title: "First-visit reads, pointer-down selection, instant tab close"
phase: 2
plan: "NV-3, NV-4, NV-6, FB-5"
status: done
depends_on: [2001]
blocked_by: ""
owner: "build pipeline"
branch: "ui-performance-997789d6e869-r1"
pr: "#2712"
updated: 2026-12-08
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

- [x] Re-open each cited site on the current tree and record drift in Notes.
- [x] **NV-3.** Remove the per-environment Multi Review list read from the hydration gate where boot hydration has already loaded it; keep it for an environment boot hydration did not cover.
- [x] **NV-3.** Add a prefetch of the pane layout that fills the same cache hydration reads: after a 120 ms pointer dwell or on pressing a sidebar row, and for the most recently used few environments when the window is idle after boot.
- [x] **NV-4.** Start the transcript read beside the adopt for any tab with a persisted provider session id, not only when a cached projection matches. First check it against the establishment-failure handling at `hooks/useNativeAgentSession.ts:2500-2509`: a read that returns before a failed adopt must not leave rows on screen for a session that was not established.
- [x] ~~**NV-4.** On `pointerenter` of an inactive tab that has never been read this session, start its read early. Confirm with `bridges/AGENTS.md` that the read used does not count as a liveness touch that would keep an idle session attached; if it does, drop this box and keep only the parallel read.~~ Dropped 2026-12-08: the tab's first read includes its session-state read, which on Claude is `GET /session/:id`, a liveness touch that also hydrates the transcript (`bridges/AGENTS.md`). Only the parallel read was built (see Notes).
- [x] **NV-6.** Select on `pointerdown` for the primary button with no modifier held, for pane tabs and sidebar rows. Keep `onClick` for keyboard activation and assistive technology.
- [x] **NV-6.** Check the sidebar row's drag threshold before changing it (it was not checked for the report). If a press-and-drag would now select first, select on `pointerdown` only for tabs.
- [x] **FB-5.** Remove the tab from the pane at once and run the draft discard behind it. On a `DraftRevisionConflictError`, bring the tab back and say why.

## Tests

- [x] Hydrating an environment that boot hydration covered issues no second Multi Review list read.
- [x] A prefetched layout is used by hydration without a second `get_pane_layout`.
- [x] A prefetch for an environment the user never opens changes no visible state.
- [x] For a tab with a provider session id and no cached projection, the transcript read is issued before the adopt resolves.
- [x] A failed adopt leaves no rows from the early read.
- [x] A primary-button press without modifiers selects on `pointerdown`; with a modifier it does what it does today; a drag past the threshold still drags.
- [x] Enter and Space still select.
- [x] Closing an agent tab removes it before the discard resolves; a revision conflict restores it.
- [x] Closing a file tab with unsaved edits still asks first.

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

- [x] The number of backend reads between a click on an unvisited environment and its tabs appearing is recorded before and after in Notes.
- [x] Tab close and selection are shown with key frames.

## Validation

`mise run format:check`, `mise run lint`, `mise run typecheck`, the owning
tests through `mise run test:files`, and `mise run test:browser`. On a
`dev:test` profile with `--fixture` and a loopback model: first visit to an
environment after a reload, a chat tab never opened this session, tab drag,
multi-select in the sidebar, the inactive-environment path. Review
preparation runs `mise run test`.

## Notes

### 2026-12-08, build

**Re-check of the cited sites.** Every site was re-opened on `main` at
`8bbb014b2` (2001, 2002 and 2003 merged). None had changed in substance; the
line numbers had moved:

- NV-3: the hydration gate is in `TerminalContainer.view.tsx` at about
  876-1135 (cited 901-921). It still awaited `get_pane_layout` and
  `hydrateMultiReviewWorkflowsForEnvironment` together before
  `finishHydration`. `WorkspaceContent.tsx`'s boot hydration
  (`useHydrateOncePerEnvironment`) is now at 100-127 (cited 116-126).
  `pane-layout-authoritative.ts` needed no change.
- NV-4: `connect` in `useNativeAgentSession.ts` is now at about 2559-2720
  (cited 2500-2605). The early read still ran only when a cached projection
  matched (`cachedSessionMatches`).
- NV-6: `DraggableTab.tsx:444` and `EnvironmentRow.tsx:655` were still
  `onClick`, as cited.
- FB-5: `closeTabs` in `DraggableTabBar.tsx` (about 242-292) still awaited
  every discard before removing any tab. `compose-draft-persistence.ts:258-281`
  was as cited.
- New finding: the close path discarded drafts only under the platform's key
  (`claude:…`). The shared native composer saves every draft under
  `agent-native:…` (`AgentNativeTab.controller.tsx`), so a tab whose platform
  was not settled never waited, and its draft was deleted only by the
  composer's unmount flush. FB-5 now discards both keys.

**What was built.**

- **NV-3, Multi Review list.** Boot hydration records each environment's
  list read (`trackMultiReviewEnvironmentList`, at most 1024 environments,
  least recently read dropped first; a failed read is forgotten).
  The gate calls `ensureMultiReviewWorkflowsForEnvironment`. It reuses a
  recorded read, falls back to a fresh read if that one failed, and lists
  only for an environment boot hydration did not cover.
- **NV-3, layout prefetch.** `lib/pane-layout-prefetch.ts` holds per node
  scope up to 16 layout reads, each answered at most once and only for 20 s.
  - Sidebar rows start it after a 120 ms pointer dwell or immediately on
    press, except the selected row.
  - `useRecentPaneLayoutPrefetch` reads ahead 3 environments once per node
    workspace, at idle after boot. It takes the window's recents for this node first, then the
    most recently active, skipping the selected environment and any whose
    panes would not hydrate yet. It is skipped under Save-Data.
  - The gate takes a held read instead of calling `get_pane_layout`.
  - A held read is dropped on a `pane-layout` change announcement, on setup
    completion and on a resync that includes pane layouts. A change to an
    environment that is not hydrated is otherwise ignored, so a held read
    could have predated it.
  - A prefetch is a backend store read only. It touches no bridge, no
    liveness and no visible state, and CAS revisions and
    `finishHydration` are unchanged.
- **NV-4.** A tab with a saved provider session id and no cached projection
  starts its transcript read beside the adopt. The read stays private until
  adoption succeeds. A current snapshot for the adopted session can be used
  immediately. An unavailable or mismatched result triggers a fresh read.
- **NV-6.** `lib/select-on-press.ts` selects on `pointerdown` for a mouse's
  primary button with no modifier. It focuses the element first and suppresses
  the click that follows that press, so selection happens once.
  - Touch and pen keep the click, so scrolling a list does not select.
    Modifiers and other buttons also keep the click.
  - Enter activates the focused tab. Space selects an inactive tab and picks
    up the selected tab for keyboard drag. Sidebar rows reset an unfinished
    press on keydown, pointerleave or pointercancel.
  - Tabs use it except on their close button. A drag past the sensor's 8 px
    threshold still drags, after selecting the tab.
  - Sidebar rows use it too, because their drag starts only from the separate
    grip (`SortableEnvironmentRowFrame`). They are left out while
    multi-select is active and inside a surface that closes when a row opens
    (`onOpened`).
- **FB-5.** `closeAgentTabGroup` (`close-agent-tab.ts`) hides a tab while
  its draft discard is pending. A design and its embedded agent close as a
  group. Closing through the file confirmation uses the same scoped draft
  keys as closing directly.
  - The pane layout and the composer stay intact during the discard. A refused
    discard shows the tab again in place and retains the user's selection.
    The close conflict holds the saved revision until the user chooses
    “Discard saved draft”. A failed close discard has no offline retry.
  - A successful discard commits removal and the conversation-retaining
    `teardown_tab`. File dirtiness confirmation and Multi Review cleanup
    remain on their awaited paths.

**Backend reads, click on an unvisited environment to its tabs.** These
numbers come from the isolated `dev:test` profile `ui-perf-2004`:
- three local environments, each with a saved layout;
- the page reloaded, so each environment was unvisited;
- the pointer resting 150 ms on the row, then a click.

"Before" is base `8bbb014b2`, served from the same profile with the changed
web files swapped in; "after" is this branch. The raw command lists are in
[`evidence/2004/2004-first-open-reads.json`](evidence/2004/2004-first-open-reads.json).

| Case | Reads gating hydration after the press | Read issued on hover | All invokes press→tabs | Press→tabs |
| --- | --- | --- | --- | --- |
| Before (visit-2, visit-4) | 2: `get_pane_layout`, `list_multi_review_workflows` | none | 20, 18 | 123 ms, 116 ms |
| After, soon after boot (idle read-ahead) | 0 | none (already held) | 17, 16 | 129 ms, 125 ms |
| After, 25 s after boot (read-ahead expired) | 0 | 1 `get_pane_layout` | 18, 19 | 145 ms, 137 ms |

The other invokes in that window belong to the tabs and to the environment
being left (terminal sessions, draft reads, buffers); 2004 does not change them.
On loopback each read takes milliseconds, so the press-to-tabs time did not
fall measurably here. The saving is two round trips on a slow or remote link,
plus the release delay that select-on-press removes. At boot the gate's list
reads fell from 5 `list_multi_review_workflows` calls to 3. This profile's
`list_environment_hydration` batch fell back to one list read per environment;
that path belongs to 2005 and was not changed.

**Key frames** (`evidence/2004/`, from the same profile; the Claude tab ran one
turn against the loopback model in `e2e/agent-testing/idle-observation-fake-claude.ts`):

- `2004-tab-select-frames-{before,after}.png`: with the button still held on
  Terminal 1, the base build keeps the previous tab selected; this branch
  has already switched.
- `2004-sidebar-row-press.png`: the same for a sidebar row held for 400 ms.
- `2004-tab-close-frames-{before,after}.png`: `delete_compose_draft` was held
  for 1.5 s in the browser, standing in for a delete queued behind draft
  saves. 40 ms after the click, the base build still shows the tab (it left
  the layout at about 1.66 s). This branch had removed it.
- `2004-tab-close-conflict-after.png`: the delete answered with a revision
  conflict. The tab and its typed draft come back in place, with the conflict
  notice.

Also checked live: a tab dragged past the threshold reorders. Cmd and Shift
clicks on sidebar rows multi-select without opening. Opening a Claude tab
not yet visited this session sent its transcript read (6781 ms) before the
adopt finished (6800 ms). The profile was stopped and reset afterwards.

**Decisions.**

1. Prefetch trigger: pointer intent plus 3 recent environments at idle (the
   recommended option). Reads are bounded (16 held, 20 s) and the idle pass
   runs once per node scope.
2. Select on press: pane tabs and sidebar rows (the recommended option), since
   the row's drag starts only from its grip. Mouse only; touch and pen keep
   the click.
3. NV-4 hover read: dropped, as the box allowed (see Work).
4. FB-5 scope: agent tabs only. File tabs keep the confirmation and awaited
   discard, because their dirty state can change while the discard runs (the
   existing recheck). Multi Review parents keep their awaited teardown.
