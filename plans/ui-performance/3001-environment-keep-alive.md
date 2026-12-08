---
id: 3001
title: "Environment switching: cheap terminal re-attach and keep-alive"
phase: 3
plan: "NV-1 (steps 2, 3), NV-8"
status: done
depends_on: [1004, 2003, 2007]
blocked_by: ""
owner: "build pipeline (ui-performance 3001, step 3)"
branch: "ui-performance-24d0fadbe617-r1"
pr: "#2708, #2713"
updated: 2026-12-08
---

# 3001 · Environment switching: cheap terminal re-attach and keep-alive

- **Report:** [NV. Navigation](../../docs/reports/2026-12-07-ui-responsiveness.md#nv-navigation-environments-projects-tabs-and-panels) (NV-1, NV-8)
- **Depends on:** [1004](1004-terminal-drag-find-and-paint.md), [2003](2003-remembered-views.md) (shared files), [2007](2007-interaction-timing-harness.md) (the measurement)
- **Blocks:** nothing
- **Parallel with:** 3002, 3003
- **Size:** L
- **Area:** `apps/web/src/components/layout/WorkspaceContent.tsx`, `components/terminal`, `hooks/useTerminal.ts`, `components/pane-layout`. Read [`docs/development/terminal-latency.md`](../../docs/development/terminal-latency.md) and the node-scope section of [`docs/architecture/federation.md`](../../docs/architecture/federation.md#node-scopes-one-scope-per-node-in-the-windows-tree) first.

## Goal

Switching to another environment and back shows the first one as it was left:
terminals keep their scroll position and do not replay, and the panes do not
rebuild. Item 2003 already removes the file-tab reloads; this item takes the
rest.

## Findings covered

| ID | What | Where | Evidence | Payoff |
| --- | --- | --- | --- | --- |
| NV-1 (steps 2, 3) | Only the selected environment's container is mounted. On a switch every agent tab in every pane remounts. Each terminal component unmounts and drops its listener; on return the old buffer is re-appended, then a fresh attach has no cursor and takes a full state snapshot, which resets, replays and scrolls to the bottom. | `apps/web/src/components/layout/WorkspaceContent.tsx:377-414`; `components/pane-layout/PaneLeafContainer.tsx:275`, `:281-287`, `:366-515`; `components/terminal/TerminalPortalHost.tsx:137-146`, `:160-162`; `apps/web/src/hooks/useTerminal.ts:320-321`, `:505-520`, `:621-623`, `:712-744`; `components/terminal/PersistentTerminal.tsx:692-703`, `:1449-1490` | re-checked (one mounted container); traced (terminal and agent tab detail) | High |
| NV-8 | Selection is a synchronous store write, so the sidebar row's highlight cannot paint until the whole incoming environment has rendered. The renderer has no `startTransition`. That the highlight is visibly late is inferred. | `apps/web/src/stores/uiStore.ts:392-409` | traced | Medium |

## Work

- [x] Re-open each cited site on the current tree and record drift in Notes.
- [x] **Baseline, required before any change.** With item 2007's harness, record for a fixture environment with two agent tabs, two terminals and a file tab: click to last paint when switching away and back; the number of backend reads per switch; renderer memory with one, two and three environments visited.
- [x] **NV-8.** If the baseline shows the incoming environment's render takes long enough to delay the row highlight (state the threshold used), feed the workspace a deferred selected-environment id so the highlight and tab bar paint first. Strike this box with the figure if it does not.
- [x] **NV-1, step 2.** Keep each terminal's stream cursor in the store that already keeps its xterm instance, so a re-attach after a switch takes the existing delta path (`useTerminal.ts:725-735`) and applies only what was missed. Fall back to the full snapshot when the cursor has expired, as the backend already signals.
- [x] **NV-1, step 2.** Stop re-appending the old buffer and scrolling to the bottom when the delta path was taken; keep the user's scroll position.
- [x] Measure again. If step 2 brings the switch under the target the maintainer sets in Decision 1, stop here and record that step 3 was not needed.
- [x] ~~**NV-1, step 3.** Keep the containers of the last few environments mounted and hidden with `isActive={false}`, with a least-recently-used limit. Confirm for each tab type that a hidden container issues no reads and runs no timers: agent tabs, terminals, file and diff tabs, browser previews, pipeline and review tabs.~~ Not needed: on a production renderer build a switch back to a visited environment paints in 138.4 ms at the median (10 switches, worst 147.2 ms), within the 150 ms target set for Decision 1. See Notes, 2026-12-08 (step 3).
- [x] ~~**NV-1, step 3.** Evict a kept-alive environment when it is deleted, when its container stops, and when the limit is reached; eviction is an unmount, not a stop.~~ Not needed, as above.
- [x] Measure again and record all three figures (production renderer, Notes).
- [x] Trace the DOM-node rise noted after step 2 and fix it if it is a leak: a Monaco save command leaked every closed file editor; fixed (Notes).

## Tests

- [x] Re-attaching a terminal with a current cursor applies a delta and does not reset the screen or the scroll position.
- [x] Re-attaching with an expired cursor takes the full snapshot, as today.
- [x] Output produced while the environment was hidden is present after the switch back, in order, with nothing duplicated.
- [x] ~~With keep-alive on, switching back to a kept environment remounts no tab.~~ Keep-alive not built (step 3 not needed).
- [x] ~~A hidden kept-alive container issues no backend reads (a request-count test over a fixed interval).~~ Keep-alive not built.
- [x] ~~The limit evicts the least recently used environment, and evicting one stops no agent, terminal or server.~~ Keep-alive not built.
- [x] ~~Deleting or stopping an environment removes it from the kept set.~~ Keep-alive not built.
- [x] A closed Monaco file editor releases its save keybinding (`MonacoFileEditor.test.tsx`, "releases the save keybinding when the editor is disposed").
- [x] The inactive-environment path from `AGENTS.md`: start work, switch away, let it finish, return, reload.

## Invariants to keep

- Invariant 2: unmount is not cancel, and neither is hiding. Background work never depends on which containers are mounted.
- Invariant 5: terminal output may be dropped only under bounded backpressure with an explicit desync signal and exact snapshot recovery. A kept cursor that the backend no longer honours must lead to the snapshot path, never to a silent gap.
- Invariant 1: a view that returns from hidden still rehydrates from an authoritative snapshot when its events could have been missed.
- Hidden agent tabs issue no reads (`useNativeAgentSession.ts:2769-2780`), and a hidden view must not poll a tab-facing bridge route (`AGENTS.md`, Codex bridge notes on liveness touches).
- Invariant 11: the kept set has a count limit.
- Per-environment state stays isolated (`PaneLeafContainer.tsx:281-287`).
- Terminal geometry: a hidden terminal must not publish a size (`terminal-geometry-owner.ts`).

## Decisions

1. **How far to go, and the target.** The maintainer's call once the baseline exists, because step 3 trades memory and DOM size for speed. **Set by the step 3 ticket (2026-12-08):** measure a production renderer build and build keep-alive (limit 3) only if the switch-back median is over 150 ms. It was 138.4 ms, so step 3 was not built.
   - Step 2 only, then decide on step 3 from the figures (recommended): terminals are the visible cost; agent tabs already repaint from the projection cache.
   - Steps 2 and 3 together: the switch becomes a visibility flip. Con: every tab type has to be proven quiet while hidden, and memory grows with the limit.
   - Step 3 only: no terminal change. Con: the first switch back after eviction still replays.
2. **The keep-alive limit, if step 3 is taken.** Moot: step 3 was not taken. The ticket had fixed it at 3.
   - Two or three environments (recommended): covers flipping between a pair, with a small bounded cost.
   - Configurable: lets heavy users raise it. Con: a setting to document and test.

## Done when

- [x] Click-to-last-paint, reads per switch and memory are recorded before and after each step in Notes.
- [x] Before and after recordings (key frames) of switching away from and back to an environment with a scrolled terminal are in the pull request.

## Validation

`mise run format:check`, `mise run lint`, `mise run typecheck`, the owning
tests through `mise run test:files`, and `mise run test:browser`. Follow the
frontend-to-browser cycle on an isolated `dev:test` profile with `--fixture`,
with the inactive-environment path and a reload. Add
`mise run test:agent:docker` only if container terminals behave differently
from local ones in the re-attach path. Review preparation runs
`mise run test`.

## Needs live evidence or user approval

- None. Decision 1 was settled by the step 3 ticket's 150 ms threshold.

## Notes

### 2026-12-08, build (step 2 and NV-8)

Step 2 and NV-8 are built. Step 3 (keep-alive) is not: Decision 1 is the
maintainer's, and the figures below are what it should be decided on.

**Re-check of the cited sites.** Every site was re-opened at `e8b97dc85`
(2003 merged). None had drifted in substance; line numbers moved.
`WorkspaceContent.tsx` still mounts one `TerminalContainer` for the selected
environment only, now at `:389-420` (was `:377-414`), with no `key`.
`selectProjectAndEnvironment` is still a synchronous `set` at
`uiStore.ts:392-411`, and nothing in the renderer used `startTransition` or
`useDeferredValue` for the selection. `TerminalPortalHost.tsx` disposes
terminals whose tabs left the layout at `:137-146` and skips a tab with no
portal target at `:167-175`. In `useTerminal.ts` the delta path is at
`:716-744` (`getTerminalOutputSnapshot` with the cursor, `mode === "delta"`
at `:727`) and the first attach sets `initialSnapshotRequested` with no cursor
at `:1034`. `PersistentTerminal.tsx` scrolled to the bottom after the
re-append at `:702` and in `handleReplay` at `:732` and `:755`, and started
every mount with `hasRenderedOutputRef = false` (`:240`).
`PaneLeafContainer.tsx` is 639 lines; the cited agent-tab remount is
unchanged.

**What was built.**

- **NV-1, step 2: the cursor.** `lib/terminal-resume-cursor.ts` defines a
  per-terminal resume slot `{ cursor, settled }` that `terminalPortalStore`
  creates with the xterm instance and mutates in place (never through
  `set`, so a cursor move re-renders nothing); `recreateTerminal` gives a
  fresh, empty slot. `useTerminal` takes it as `resumeSlot`. The cursor
  `{ sessionId, generation, revision }` is published only while it is
  trusted: after the snapshot path acknowledged, and after each live chunk
  was parsed into xterm. It is withdrawn at the start of every
  reconciliation, on a parser failure and on a generation change taken
  without a snapshot, so an interrupted replay can never be resumed from.
  Unmounting stores `settled`, the promise of the attachment's remaining
  writes and reconciliation; a new attach waits for it (at most 2 s, after
  which the cursor is ignored), checks the session id, and then seeds the
  existing delta path with it. The backend's `mode: "full"` answer
  (`expired`, `generation-changed`) still takes the full state snapshot, so a
  gap is never silent.
- **NV-1, step 2: scroll.** A remounted `PersistentTerminal` whose xterm was
  already opened starts with `hasRenderedOutputRef = true`, so the durable
  serialized copy is not re-appended over the live buffer and a snapshot
  failure no longer resets it; the append branch of `handleReplay` no longer
  scrolls to the bottom (xterm follows output on its own when the user is at
  the bottom).
- **A terminal was being replaced on the first switch back.** The harness
  showed the first return in a page created a new xterm (and so took the
  full snapshot and lost the scroll) while later returns did not. The
  attach effect could run again before the store's `isOpened` reached the
  render; it then created a second container and called `open` again, which
  xterm 6 ignores, so the store kept an empty container. The next remount
  found no `.xterm` there and recreated the terminal. The effect now treats
  `terminal.element` as the authority: a terminal xterm already opened is
  adopted into the stored container rather than opened again. This bug
  predates this item; it was found by the new `sameXterm` probe.
- **NV-8.** `WorkspaceContent` uses the immediate environment selection for
  the incoming tab bars. It gives the sidebar and tab bars a frame to paint,
  then mounts the pane bodies and terminal portal host in a transition.
  Project and board tab selection still use `useDeferredValue`. The
  environment-switch fixture checks the ordering and complete output on
  return and reload with `mise run test:agent:environment-switch`.
- **Harness.** Item 2007's harness gained an environment-switch mode
  (`mise run timing:interactions -- --environment-switch`), documented in
  `docs/development/interaction-timing.md`: three fixture environments, each
  with two terminals, two agent tabs and a file tab; per switch, click to
  the frame that showed each of the highlight, the pane tab strip, the first
  terminal, the agent composer and the file; backend reads from the click
  until settled; heap and DOM nodes after one, two and three environments
  were visited; whether the returning terminal is the same xterm and shows
  the lines it was left on; and the inactive-environment path.

**Method.** `beelink` (Intel Core Ultra 9 285H, 16 CPUs), headless Chromium
1440x900 against an isolated `dev:test` profile with `--fixture`, a loopback
fake Anthropic model and `ORKESTRATOR_HOST_REACHABILITY_CHECK=off`; three
runs, each on a new page; dev-mode renderer. Per run: A to B, B to A, A to C,
C to A, with A's first terminal scrolled back into its output before each
departure. The before and after runs were taken back to back at load average
2.2 to 3.1: before = renderer at `2fa3c736b` (harness at `606df5c11`, so the
report says `dirty`), after = `606df5c11` clean. An earlier baseline at
`2fa3c736b` clean ran at load average 9.6 to 13 and is not compared.

**Click to last paint, medians of six switches (ms).**

| Switch | Highlight before | Highlight after | Last paint before | Last paint after | Scroll kept before | Scroll kept after |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| To an unvisited environment | 90.1 | 112.0 | 443.0 | 449.3 | - | - |
| Back to a visited environment | 258.2 | 79.5 | 346.4 | 362.2 | 0/6 | 6/6 |

Back to a visited environment, by part (first use / repeat, medians of three):

| Part | Before | After |
| --- | ---: | ---: |
| Sidebar highlight | 267.7 / 235.9 | 79.1 / 79.8 |
| Pane tab strip | 267.7 / 235.9 | 325.1 / 328.8 |
| First terminal | 434.6 / 235.9 | 325.1 / 328.8 |
| Agent composer | 267.7 / 235.9 | 325.1 / 328.8 |
| File | 267.7 / 235.9 | 365.3 / 359.1 |

**Reads per switch (medians).** To an unvisited environment: 105 before,
104.5 after. Back: 86.5 before, 89.5 after. The terminal reads on a switch
back changed kind, not number: two `get_terminal_state_snapshot` (full screen
state) became two `get_terminal_output_snapshot` deltas; no other command's
median moved by more than one. Switching away still serializes each terminal
(`save_session_buffer`, two per switch), unchanged.

**Memory (medians, used JS heap after a forced GC / DOM nodes).**

| Environments visited | Before | After |
| --- | --- | --- |
| 1 | 56.3 MiB / 1839 | 56.4 MiB / 1835 |
| 2 | 58.8 MiB / 2147 | 58.9 MiB / 2143 |
| 3 | 61.2 MiB / 2307 | 61.2 MiB / 2440 |

Heap is unchanged. DOM nodes with three environments visited rose by 133
(about 6%); the cause was not traced.

**Inactive-environment path.** Start an agent turn streaming 40 deltas and a
terminal command that prints `SWLATE-01..12` after two seconds, switch away
while both run, let both finish, return, then reload: the terminal lines are
present once each and in order, and all 40 deltas are shown, both on return
and after the reload, before and after the change.

**NV-8 threshold and figure.** Threshold: the highlight later than 100 ms
after the click. Baseline: 258.2 ms median on a switch back, painted in the
same frame as the panes, so the box applies. After: 79.5 ms. The cost is that
the workspace renders after the highlight's frame instead of in it: on a
repeat switch back the panes painted at 328.8 ms instead of 235.9 ms, and an
unvisited switch's highlight moved from 90.1 to 112.0 ms. Memoising the
`TerminalContainer` element, so the urgent render skips the outgoing
environment, was tried and saved under 10 ms. In the measured build the
pane tab strip painted with the panes. The review repair subsequently moved
the incoming tab strip ahead of the pane bodies. These historical timings
predate that repair, and their request totals included writes and event opens.

**Step 3.** Not built. After step 2 a switch back keeps the scroll, takes
only the missed output and no longer replays (the first-use terminal paint
fell from 434.6 to 325.1 ms), but the panes still rebuild: the whole
workspace render (about 250 ms here, dev mode) is the remaining cost, and
that is what keep-alive would remove. Memory per visited environment is
about 2.5 MiB and 150 to 300 DOM nodes with nothing kept alive. No target
was set under Decision 1.

**Evidence.** `evidence/3001/`: `3001-scrolled-terminal-left-at.png` (A's
first terminal scrolled back to `SWFILL-074..113` before switching away),
`3001-terminal-switch-back-before.png` (switching back at `2fa3c736b`: a new
xterm, at the bottom) and `3001-terminal-switch-back-after.png` (after: the
same lines it was left on).

### 2026-12-08, build (step 3)

Step 3 was not needed and is struck. Keep-alive code was not added. The
DOM-node rise was traced to a leak, which is fixed.

**Method.** Same host and fixture as step 2: `beelink` (Intel Core Ultra 9
285H, 16 CPUs, 62 GiB), headless Chromium 159.0.8154.6 at 1440x900, an
isolated `dev:test --fixture` profile with the loopback fake Anthropic model,
`--no-agent-credentials --no-host-seed --agent-platforms claude` and
`ORKESTRATOR_HOST_REACHABILITY_CHECK=off`. New for this step is the renderer:
`mise run timing:interactions -- --environment-switch --production-renderer
--runs 5`. The profile builds the renderer with `vite build` and serves the
bundle with `vite preview` on its renderer port (`dev:test
--production-renderer`), so the figures are production React and bundled
chunks rather than the dev server. Each run is a fresh page load and visits
A, B, A, C, A: two switches of each kind per run (a first use and a repeat),
ten of each kind over the five runs. The decisive report is
`2026-12-08T11-39-20-605Z-environment-switch-production-1d27634b.json`: commit
`3c87daa1f`, clean, load average 1.4 at the start and 1.3 at the end.

**Threshold.** The switch-back median: 138.4 ms (worst 147.2 ms), under
150 ms. Two earlier production runs before the leak fix agree: 146.2 ms
(3 runs, worst 151.8 ms) and 138.7 ms (5 runs, worst 156.3 ms).

**Click to last paint, production renderer, medians (ms).**

| Switch | Highlight | Tab bar | Terminal | Agent | File | Last paint | Last paint worst | Scroll kept |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| To an unvisited environment | 37.3 | | | | | 211.5 | 225.9 | - |
| first use | 37.3 | 100.4 | 186.0 | 214.9 | 137.6 | 214.9 | 225.9 | - |
| repeat | 30.6 | 89.9 | 188.2 | 202.8 | 135.8 | 202.8 | 216.6 | - |
| Back to a visited environment | 53.6 | | | | | 138.4 | 147.2 | 10/10 |
| first use | 54.0 | 54.0 | 144.8 | 129.7 | 144.8 | 144.8 | 147.2 | 5/5 |
| repeat | 44.4 | 44.4 | 132.1 | 113.8 | 132.1 | 132.1 | 144.0 | 5/5 |

The production build is 2.1 to 2.6 times faster than the dev renderer of the
step 2 Notes: a switch back took 362.2 ms there and 138.4 ms here, and a
switch to an unvisited environment 449.3 ms there and 211.5 ms here.
Keep-alive would remove the remaining remount, about 90 ms between the tab
bar and the panes on a switch back.
That saving is now below the target, and it would cost the memory and DOM of
up to three mounted environments plus a quietness proof for every tab type.

**Reads per switch (medians).** To an unvisited environment: 48.5. Back to a
visited one: 38.5. They are counted as before (read invokes from the click
until 1.5 s of quiet). A switch back's reads are two terminal deltas
(`get_terminal_output_snapshot`), the agent tabs' projection updates and
adopt, the file read and the pane's per-tab metadata. Writes and other
invokes (`save_session_buffer`, `local_terminal_resize`, compose-draft
writes) are counted separately and are not reads. These figures are not
comparable with step 2's, which counted writes too (see the step 2 Notes).

**Memory, production renderer (medians; used JS heap after a forced GC /
Chromium DOM nodes / main document DOM nodes).**

| Environments visited | Before the leak fix | After the leak fix |
| --- | --- | --- |
| 1 | 36.2 MiB / 1874 / 1755 | 36.2 MiB / 1874 / 1755 |
| 2 | 38.5 MiB / 2182 / 1757 | 38.5 MiB / 2149 / 1757 |
| 3 | 40.6 MiB / 2479 / 1757 | 40.5 MiB / 2380 / 1757 |

The heap is about 20 MiB smaller than on the dev renderer. The main document
count excludes shadow trees and iframe documents. Chromium's `Nodes` can
include connected nodes outside that tree as well as retained detached nodes.

**The DOM-node rise.** The main document count stays flat (1755 to 1757) as
environments are visited. Heap snapshot retainers gave specific evidence of
detached nodes. A dev-renderer
diagnostic run (not committed) took a reading after each of ten switches
(A, B, A, C, A, B, A, C, A, B, A). It also read the terminal portal store
and took heap snapshots after the fourth and tenth switches. The findings:

- **A leak, fixed.** Total nodes kept rising after all three environments
  had been visited: 2259, 2305, 2327, 2373, 2393, 2439, 2459, 2505. That is
  about 66 per round trip, with the document's own count unchanged. The
  snapshots retained each closed file tab's Monaco `StandaloneEditor`, and
  through its `_domElement` the whole detached pane (tab strip, icons,
  editor). The path ran from Monaco's global `CommandsRegistry._commands` to
  the `getOnSave` closure registered by `editor.addCommand` in
  `MonacoFileEditor.tsx`. `addCommand` registers the handler in Monaco's
  global command and keybinding registries, unscoped and with no disposable
  (monaco-editor 0.57 `standaloneCodeEditor.js`), so every editor that ever
  mounted stayed alive. As a side effect, Cmd/Ctrl+S with several editors
  open ran the handler registered last. The fix registers the save with
  `editor.addAction`, which scopes the keybinding to its editor (`editorId`),
  and disposes it when the editor is disposed. `FileConflictDiff` had the
  same call and shares the helper. After the fix the same sequence levels
  off at 2122 and 2135 alternately from the fifth switch on. The detached
  nodes in the heap snapshots went from 535 to 725 between the fourth and
  tenth switches before the fix, and from 391 to 373 after it.
- **What remains, all bounded.** About 164 nodes per visited environment are
  its two hidden xterm instances (98 and 66 nodes), kept in
  `terminalPortalStore` on purpose: that is what lets step 2's re-attach
  resume. About 50 detached nodes are held by Monaco's module-level
  listeners (paths through emitters such as `onDidChangeHoverDelay`), and
  the total did not grow between the two snapshots. xterm's linkifier holds the last mouse event over each
  terminal (`_linkifier._lastMouseEvent`), and that event's path keeps the
  ancestors of the terminal's previous mount alive: 41 detached element
  nodes in the snapshot, one event per terminal, replaced on the next mouse
  move over it.
- **The +133 after step 2.** Not reproduced against the pre-step-2 renderer,
  so this is an inference. Before step 2, the first return to A recreated A's
  xterm, so its last mouse event was disposed with it. Since step 2 the same
  xterm is kept, and with it the event and the old mount's ancestors. That
  appears only after a return to A, which matches the rise being seen at
  three environments visited and not at two. It is bounded, so it is not
  fixed. The Monaco leak was present both before and after step 2.

**Inactive-environment path.** Followed in every run, with a production
renderer and after the leak fix. Terminal lines `SWLATE-01..12` and all 40
agent deltas were present once each and in order on return and after the
reload (`terminalComplete`, `agentComplete` and both `AfterReload` flags
true).
