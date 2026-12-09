# UI responsiveness review: implementation plan

This board breaks [`docs/reports/2026-12-07-ui-responsiveness.md`](../../docs/reports/2026-12-07-ui-responsiveness.md)
into work items. The report holds the analysis and the evidence for each
finding. Each file here holds one item: its goal, the findings it covers, a
checklist, tests, the decisions it needs and a record of the work.

- **Report status:** in progress: every item is done except
  [3005](3005-open-environment-agent-and-file-seeds.md), the rest of PL-5
  after [3004](3004-experiments.md) built its terminal seed. Written
  2026-12-07.
- **Plan written against:** `main` at `12ea98d9a`, on 2026-12-07. Nothing in
  the report was measured: it was read from code. Findings marked
  *re-checked* had their cited code opened a second time; findings marked
  *traced* were read by one reader only, so each item's first box is to
  re-open its sites.
- **Item count:** 17 items in 3 phases. The report has 63 findings (41 with
  their own heading and 22 in its "smaller items" tables). 62 are assigned to
  exactly one item, with two splits: NV-1 is divided between
  [2003](2003-remembered-views.md) (its step 1) and
  [3001](3001-environment-keep-alive.md) (its steps 2 and 3), and PL-5
  between [3004](3004-experiments.md) (the `open_environment` read with a
  terminal seed) and [3005](3005-open-environment-agent-and-file-seeds.md)
  (its agent and file seeds and the smaller first transcript window). PL-6f
  has no item because a to-do already tracks it (see
  [Not ticketed](#not-ticketed)).
  [2007](2007-interaction-timing-harness.md) covers no finding: it builds the
  measurement the report's "Measuring before and after" section says is
  missing, which every Phase 3 item needs.

## How to use this board

- **IDs.** Each item has a four-digit ID whose first digit is its phase. File
  names are `NNNN-kebab-case.md`. Finding IDs (`LA-1`, `NV-1`, …) are the
  report's. The numbers repeat ones used by
  [`plans/efficiency/`](../efficiency/0000-index.md), so always write them
  with this board's name: branch `ui-performance-1001-lazy-first-open`, pull
  request title `perf(web): ui-performance 1001 lazy first open`.
- **Status.** An item's status lives in its front matter, and this index
  mirrors it, as in `plans/efficiency/`. The PR column mirrors the item's
  `pr` field: the merged pull request or requests that did its work.
  - `not-started`;
  - `in-progress` (set `owner` and `branch`);
  - `blocked` (set `blocked_by`);
  - `done` (set `pr`, and no open boxes remain);
  - `dropped` (a dated reason in Notes).
- **One item, one pipeline, one pull request.** The items are grouped so that
  related fixes share one validation run. Do not split an item into several
  pull requests unless a box turns out to need its own review; if it does,
  give it a new ID in the same phase.
- **Ready.** An item is ready when every item in its *Depends on* column is
  `done` on `main`, and nothing in [Do not run these in parallel](#do-not-run-these-in-parallel)
  is in progress.
- **Updating status.** A status change reaches `main` with the pull request
  that does the work. The pull request that finishes an item sets
  `status: done` and its row here.
- **Dropping a finding.** If a re-check shows a finding is wrong or already
  fixed, strike its box with a dated reason in the item's Notes. Do not
  delete the box.
- **Never tick partial work.** Work outside an item's scope gets a new item,
  numbered with the next free ID in its phase.
- **Measure where the item says so.** A small fix whose mechanism is plain
  ships without a measurement. A structural change gets a baseline first
  ([efficiency-harness.md](../../docs/development/efficiency-harness.md#rules-for-efficiency-changes)).
  Each item says which of its boxes need one.
- **Show what changed.** Almost every item changes something a user can see.
  `AGENTS.md` ("Show every visual change as an image in the transcript")
  applies: before and after images, each state the change touches, desktop
  and narrow viewport where layout changes.
- **Validation.** Follow `AGENTS.md` ("Choosing validation for a change").
  Each item lists the scenario suites its area adds.

## Phases

| Phase | What it holds | Items |
| --- | --- | --- |
| 1, small and local | Fixes whose mechanism is plain and whose change is confined to a few files each. No baseline needed. | 1001–1005 |
| 2, medium projects | Changes across several files or with a new small mechanism. | 2001–2007 |
| 3, structural | Changes to what stays mounted, how updates are scheduled, what is shipped at start. Measure before changing. | 3001–3005 |

## What can run in parallel

### Start immediately

All five Phase 1 items share no files and can start together:
[1001](1001-lazy-first-open.md),
[1002](1002-acknowledge-actions.md),
[1003](1003-launch-polish.md),
[1004](1004-terminal-drag-find-and-paint.md),
[1005](1005-loading-primitives-and-empty-states.md).

[2007](2007-interaction-timing-harness.md) depends on nothing and touches only
test tooling, so it can also start at once. It is worth starting early: its
figures give the before for everything else.

Each pipeline runs the full validation and only one complete test run holds a
host at a time, so starting more than three or four items on one host mostly
queues them.

### Suggested order by payoff

1. [2002](2002-startup-surface.md): the full-screen checks that cover the
   shell at every launch. It waits on 1003.
2. [1001](1001-lazy-first-open.md): the overlay on the first Cmd+K, settings
   and "New environment".
3. [2001](2001-composer.md): the composer that locks at send and re-renders
   the tab on every keystroke. It waits on 1002.
4. [1002](1002-acknowledge-actions.md): Stop and the pickers.
5. [2003](2003-remembered-views.md): the Coordinator spinner, the file tree
   spinner and reloading file tabs.
6. [1004](1004-terminal-drag-find-and-paint.md): stuttering drags with a
   terminal visible.

### Do not run these in parallel

Pairs that edit the same files. Run the first to `main` before starting the
second.

| First | Then | Shared files |
| --- | --- | --- |
| [1001](1001-lazy-first-open.md) | [2002](2002-startup-surface.md) | `components/layout/WorkspaceContent.tsx` |
| [1001](1001-lazy-first-open.md) | [2003](2003-remembered-views.md) | `components/pane-layout/PaneLeafContainer.tsx` (the tab fallback) |
| [1001](1001-lazy-first-open.md) | [3003](3003-startup-shape.md) | The idle preload list, which 3003 extends for what it moves out of the shell |
| [1002](1002-acknowledge-actions.md) | [2001](2001-composer.md) | `components/native-agent/AgentNativeTab.controller.tsx`, `hooks/useNativeAgentSession.ts` |
| [2001](2001-composer.md) | [2004](2004-first-visit-reads.md) | `hooks/useNativeAgentSession.ts` |
| [2001](2001-composer.md) | [3002](3002-urgent-and-deferred-updates.md) | `AgentNativeTab.controller.tsx`, the chat shell and list |
| [1003](1003-launch-polish.md) | [2002](2002-startup-surface.md) | `lib/desktop-startup.ts`, `lib/app-startup.ts`, `apps/web/index.html` |
| [2002](2002-startup-surface.md) | [3003](3003-startup-shape.md) | `App.tsx`, `lib/node-snapshots.ts`, the snapshot gate |
| [1004](1004-terminal-drag-find-and-paint.md) | [3001](3001-environment-keep-alive.md), [3004](3004-experiments.md) | `components/terminal/PersistentTerminal.tsx`, `hooks/useTerminal.ts`, `lib/terminal-xterm.ts` |
| [1005](1005-loading-primitives-and-empty-states.md) | [2005](2005-lighter-lists-and-polls.md) | `stores/kanbanStore.ts`, `components/kanban/KanbanBoard.tsx` |
| [2003](2003-remembered-views.md) | [2005](2005-lighter-lists-and-polls.md) | `hooks/useFilesPanel.ts` |
| [2005](2005-lighter-lists-and-polls.md) | [2006](2006-other-action-feedback.md) | `hooks/useFilesPanel.ts`, `stores/pullRequestsStore.ts` |
| [2003](2003-remembered-views.md) | [3001](3001-environment-keep-alive.md) | `components/terminal/FileViewerTab.tsx`, `components/layout/WorkspaceContent.tsx` |
| [2004](2004-first-visit-reads.md) | [3004](3004-experiments.md) | The environment-open reads that PL-5 would replace |

## Phase 1: small and local

| ID | File | Status | PR | Depends on | Findings | Summary |
| --- | --- | --- | --- | --- | --- | --- |
| 1001 | [1001-lazy-first-open.md](1001-lazy-first-open.md) | done | #2688 | — | LZ-1, LZ-2, LZ-4, LZ-5 | Preload lazy dialogs and panes when idle and on intent; stop the loading overlay appearing at once and dropping typed keys; give the terminal and board a fallback; give each tab type the right-shaped skeleton. |
| 1002 | [1002-acknowledge-actions.md](1002-acknowledge-actions.md) | done | #2687 | — | FB-3, FB-4, FB-8, FB-9, FB-10d, FB-10f | Stop shows "Stopping…" at once; the model and mode pickers are optimistic; the pipeline composer stops wiping typed text; tooltips share one provider; mail banner buttons get a busy state; approval cards stop waiting on a refresh. |
| 1003 | [1003-launch-polish.md](1003-launch-polish.md) | done | #2685 | — | LA-3, LA-4, LA-5 | Give the main window a background colour; render before the model catalogue arrives; preload the renderer chunk during the startup round trips. |
| 1004 | [1004-terminal-drag-find-and-paint.md](1004-terminal-drag-find-and-paint.md) | done | #2686 | — | IN-2, IN-4, IN-6c | Send a terminal resize only when the size changed; build the find index when idle; drop the full-window blur under modal overlays and cheapen two always-on animations. |
| 1005 | [1005-loading-primitives-and-empty-states.md](1005-loading-primitives-and-empty-states.md) | done | #2684 | — | LZ-6, LZ-7, LZ-8b, NV-7, FB-7 | Add a shared skeleton and a delayed-loading hook; gate first-run empty states on "loaded"; keep Kanban tasks per project and add tickets optimistically; size the image placeholder. |

## Phase 2: medium projects

| ID | File | Status | PR | Depends on | Findings | Summary |
| --- | --- | --- | --- | --- | --- | --- |
| 2001 | [2001-composer.md](2001-composer.md) | done | #2705 | 1002 | FB-1, FB-2, IN-1, IN-6b, LZ-8a | Clear and unlock the composer at send; draw a queued message once; move the composer into its own component so typing stops re-rendering the tab; keep the composer at the bottom while a cold transcript loads. |
| 2002 | [2002-startup-surface.md](2002-startup-surface.md) | done | #2702 | 1001, 1003 | LA-1, LA-2 | Replace the full-screen Docker, CLI and permission checks with a non-blocking status; put a static frame in `index.html`. |
| 2003 | [2003-remembered-views.md](2003-remembered-views.md) | done | #2692 | 1001 | NV-1 (step 1), NV-2, NV-5, LZ-3 | Show the Coordinator's last snapshot, the last file tree and retained file buffers at once and revalidate behind them; open a file through one placeholder. |
| 2004 | [2004-first-visit-reads.md](2004-first-visit-reads.md) | done | #2712 | 2001 | NV-3, NV-4, NV-6, FB-5 | Prefetch the pane layout on intent; read the transcript beside the adopt; select on pointer-down; close a tab at once. |
| 2005 | [2005-lighter-lists-and-polls.md](2005-lighter-lists-and-polls.md) | done | #2714 | 1005, 2003 | PL-1, PL-2, PL-3, PL-6a, PL-6b, PL-6c, PL-6d, PL-6e, PL-6g | Send known revisions on boot reads; list pipelines and reviews without detail; read one Kanban ticket; conditional pull-request polls; a lazier file tree and Changes page; a lighter usage poll and environment row. |
| 2006 | [2006-other-action-feedback.md](2006-other-action-feedback.md) | done | #2719 | 2005 | FB-6, FB-10a, FB-10b, FB-10c, FB-10e, FB-10g | Close the create-environment dialog at once with a "Creating…" row; apply settings switches without the debounce; optimistic pull-request toggles and file reverts; open review dialogs before their read. |
| 2007 | [2007-interaction-timing-harness.md](2007-interaction-timing-harness.md) | done | #2690, #2717 | — | none (the report's "Measuring before and after") | A Playwright harness that times a fixed list of interactions from input to paint on a `dev:test` profile, with a slow-link mode. |

## Phase 3: structural, measure first

| ID | File | Status | PR | Depends on | Findings | Summary |
| --- | --- | --- | --- | --- | --- | --- |
| 3001 | [3001-environment-keep-alive.md](3001-environment-keep-alive.md) | done (step 3 not needed: 138.4 ms switch back on a production build, under the 150 ms target) | #2708, #2713 | 1004, 2003, 2007 | NV-1 (steps 2, 3), NV-8 | Make terminal re-attach take the delta path; keep the last few environments mounted; let the selection highlight paint before the panes. |
| 3002 | [3002-urgent-and-deferred-updates.md](3002-urgent-and-deferred-updates.md) | done | #2710 | 2001, 2007 | IN-5, IN-6a, IN-6d | Re-measure typing beside a streaming agent, then mark stream commits as transitions, move the settle parse off the hot path and memoise or window the long lists. |
| 3003 | [3003-startup-shape.md](3003-startup-shape.md) | done | #2709, #2715, #2718 | 1001, 2002, 2007 | LA-6, LA-7, LA-8a, LA-8b | Draw the real layout from the snapshot; move the files panel and three dialogs out of the shell; decide chunk grouping for remote loads; defer the terminal fonts. |
| 3004 | [3004-experiments.md](3004-experiments.md) | done (IN-3 removed, PL-4 closed; PL-5 built for a focused terminal, whose slow-link first paint fell from 3.3 s to 0.37 s) | #2717, this branch's PR | 1004, 2004, 2007 | IN-3, PL-4, PL-5 | Three experiments, each kept only if it shows a gain: the WebGL terminal renderer, skipping schema decoding for large list reads, and one "open environment" read with a smaller first transcript window. |
| 3005 | [3005-open-environment-agent-and-file-seeds.md](3005-open-environment-agent-and-file-seeds.md) | not-started | — | 3004 | PL-5 (remainder) | Seed a focused agent or file tab from `open_environment` and negotiate a smaller first transcript window, each only if a measured chain is at least three round trips. |

## Finding to item

| Area | Findings | Item |
| --- | --- | --- |
| LA, launch and first screen | LA-3, LA-4, LA-5 | 1003 |
| | LA-1, LA-2 | 2002 |
| | LA-6, LA-7, LA-8a, LA-8b | 3003 |
| NV, navigation | NV-7 | 1005 |
| | NV-1 (step 1), NV-2, NV-5 | 2003 |
| | NV-3, NV-4, NV-6 | 2004 |
| | NV-1 (steps 2, 3), NV-8 | 3001 |
| FB, feedback on actions | FB-3, FB-4, FB-8, FB-9, FB-10d, FB-10f | 1002 |
| | FB-7 | 1005 |
| | FB-1, FB-2 | 2001 |
| | FB-5 | 2004 |
| | FB-6, FB-10a, FB-10b, FB-10c, FB-10e, FB-10g | 2006 |
| LZ, lazy features and loading states | LZ-1, LZ-2, LZ-4, LZ-5 | 1001 |
| | LZ-6, LZ-7, LZ-8b | 1005 |
| | LZ-8a | 2001 |
| | LZ-3 | 2003 |
| IN, typing, resizing, streaming | IN-2, IN-4, IN-6c | 1004 |
| | IN-1, IN-6b | 2001 |
| | IN-5, IN-6a, IN-6d | 3002 |
| | IN-3 | 3004 |
| PL, data sent from the backend | PL-1, PL-2, PL-3, PL-6a, PL-6b, PL-6c, PL-6d, PL-6e, PL-6g | 2005 |
| | PL-4, PL-5 | 3004 |
| | PL-5 (agent and file seeds, first window) | 3005 |
| | PL-6f | none: tracked by a to-do |

## Not ticketed

- **PL-6f, transcript images as base64.** Already tracked by
  [to-do 5800](../../docs/todo/cross-cutting/5800-file-read-streaming-leftovers.md),
  task 3. This board adds no second item for it.
- **Parts no reader reached.** Listed in the report under
  [Not covered](../../docs/reports/2026-12-07-ui-responsiveness.md#not-covered).
- **The backend's own latency.** That is the subject of
  [`plans/efficiency/`](../efficiency/0000-index.md). The one backend-side
  cost on this board is `docker info` at launch, in 2002.

## Decisions this plan follows

- **Grouping.** Related fixes share one item because every pipeline pays the
  full validation (`AGENTS.md`, "Orkestrator"). The alternative, one item per
  finding, would mean 62 validation runs. Findings are grouped first by the
  files they edit, then by what the user sees.
- **Phase by size, order by payoff.** Phases group items by how much change
  and measurement they need; the suggested order above ranks them by expected
  payoff. A Phase 2 item with no unmet dependency may start before Phase 1 is
  done.
- **Evidence level is stated per finding.** An item never presents a
  reader-traced finding as verified, and none presents an expected gain as
  measured.
- **Optimistic means reversible.** Every item that shows a result before the
  backend confirms it must also show the rollback: the view returns to the
  authoritative state and the user is told. Prompt dispatch stays
  at-most-once and approvals stay pessimistic; items 1002 and 2001 say where
  that line is.
- **Functionality is not traded for speed.** No item removes a check, a
  confirmation or a piece of data from what is finally shown. Where a fix
  would change what a user can do (for example a blocking check that becomes
  a status), the item lists it under Decisions.

## Needs live evidence or user approval

These parts of the items cannot be finished by an agent alone on one headless
node. Each item repeats its own.

| Item | What | Why it is not agent work |
| --- | --- | --- |
| [1003](1003-launch-polish.md) | That the window no longer flashes white at launch | A native window a person has to look at; the code change itself is agent work. |
| [2002](2002-startup-surface.md) | The macOS file-access prompt path with a permission missing, and launch on the real install | macOS privacy prompts and the production install are the user's. |
| [2002](2002-startup-surface.md) | Decision 1, what may still block the window at launch | Decided by the maintainer on 2026-12-08: only states that need a decision block. |
| [2005](2005-lighter-lists-and-polls.md) | The gain on a real remote connection | Needs two machines; a throttled browser against one `dev:test` profile is the agent-side proof. |
| [3001](3001-environment-keep-alive.md) | Decision 1, whether environments stay mounted and the target switch time | Set by the step 3 ticket on 2026-12-08: keep-alive only if a switch back on a production build is over 150 ms. It measured 138.4 ms, so environments do not stay mounted. |
| [3003](3003-startup-shape.md) | Decision 1, if tab titles are wanted in the snapshot | Decided by the maintainer on 2026-12-08: tab types and pane shape only, no titles. |
| [3003](3003-startup-shape.md) | Decision 2, whether to group chunks | Decided by the maintainer on 2026-12-08: keep Vite's default chunks. The trial reached the first frame 33% sooner on the slow link (3003's Notes); reversing the decision is still the maintainer's call. |
| [3004](3004-experiments.md) | The WebGL renderer on a real display with many terminals | Headless Chromium does not show GPU context limits or real rendering quality. |
| [3004](3004-experiments.md) | The design of the "open environment" read (PL-5), if a wait remains after 2004 | Decided by the maintainer on 2026-12-08: build it only if the focused tab's dependent chain is at least three round trips. It measured four to five, so it was built for a focused terminal; the rest is [3005](3005-open-environment-agent-and-file-seeds.md). |
| [3005](3005-open-environment-agent-and-file-seeds.md) | The gain on a real remote connection | Needs two machines; a throttled browser against one `dev:test` profile is the agent-side proof. |
