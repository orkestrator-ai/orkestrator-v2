---
id: 3001
title: "Environment switching: cheap terminal re-attach and keep-alive"
phase: 3
plan: "NV-1 (steps 2, 3), NV-8"
status: in-progress
depends_on: [1004, 2003, 2007]
blocked_by: ""
owner: "build pipeline (ui-performance 3001, step 2)"
branch: "ui-performance-environment-bd0006f1756c-r1"
pr: ""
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

- [ ] Re-open each cited site on the current tree and record drift in Notes.
- [ ] **Baseline, required before any change.** With item 2007's harness, record for a fixture environment with two agent tabs, two terminals and a file tab: click to last paint when switching away and back; the number of backend reads per switch; renderer memory with one, two and three environments visited.
- [ ] **NV-8.** If the baseline shows the incoming environment's render takes long enough to delay the row highlight (state the threshold used), feed the workspace a deferred selected-environment id so the highlight and tab bar paint first. Strike this box with the figure if it does not.
- [ ] **NV-1, step 2.** Keep each terminal's stream cursor in the store that already keeps its xterm instance, so a re-attach after a switch takes the existing delta path (`useTerminal.ts:725-735`) and applies only what was missed. Fall back to the full snapshot when the cursor has expired, as the backend already signals.
- [ ] **NV-1, step 2.** Stop re-appending the old buffer and scrolling to the bottom when the delta path was taken; keep the user's scroll position.
- [ ] Measure again. If step 2 brings the switch under the target the maintainer sets in Decision 1, stop here and record that step 3 was not needed.
- [ ] **NV-1, step 3.** Keep the containers of the last few environments mounted and hidden with `isActive={false}`, with a least-recently-used limit. Confirm for each tab type that a hidden container issues no reads and runs no timers: agent tabs, terminals, file and diff tabs, browser previews, pipeline and review tabs.
- [ ] **NV-1, step 3.** Evict a kept-alive environment when it is deleted, when its container stops, and when the limit is reached; eviction is an unmount, not a stop.
- [ ] Measure again and record all three figures.

## Tests

- [ ] Re-attaching a terminal with a current cursor applies a delta and does not reset the screen or the scroll position.
- [ ] Re-attaching with an expired cursor takes the full snapshot, as today.
- [ ] Output produced while the environment was hidden is present after the switch back, in order, with nothing duplicated.
- [ ] With keep-alive on, switching back to a kept environment remounts no tab.
- [ ] A hidden kept-alive container issues no backend reads (a request-count test over a fixed interval).
- [ ] The limit evicts the least recently used environment, and evicting one stops no agent, terminal or server.
- [ ] Deleting or stopping an environment removes it from the kept set.
- [ ] The inactive-environment path from `AGENTS.md`: start work, switch away, let it finish, return, reload.

## Invariants to keep

- Invariant 2: unmount is not cancel, and neither is hiding. Background work never depends on which containers are mounted.
- Invariant 5: terminal output may be dropped only under bounded backpressure with an explicit desync signal and exact snapshot recovery. A kept cursor that the backend no longer honours must lead to the snapshot path, never to a silent gap.
- Invariant 1: a view that returns from hidden still rehydrates from an authoritative snapshot when its events could have been missed.
- Hidden agent tabs issue no reads (`useNativeAgentSession.ts:2769-2780`), and a hidden view must not poll a tab-facing bridge route (`AGENTS.md`, Codex bridge notes on liveness touches).
- Invariant 11: the kept set has a count limit.
- Per-environment state stays isolated (`PaneLeafContainer.tsx:281-287`).
- Terminal geometry: a hidden terminal must not publish a size (`terminal-geometry-owner.ts`).

## Decisions

1. **How far to go, and the target.** The maintainer's call once the baseline exists, because step 3 trades memory and DOM size for speed.
   - Step 2 only, then decide on step 3 from the figures (recommended): terminals are the visible cost; agent tabs already repaint from the projection cache.
   - Steps 2 and 3 together: the switch becomes a visibility flip. Con: every tab type has to be proven quiet while hidden, and memory grows with the limit.
   - Step 3 only: no terminal change. Con: the first switch back after eviction still replays.
2. **The keep-alive limit, if step 3 is taken.**
   - Two or three environments (recommended): covers flipping between a pair, with a small bounded cost.
   - Configurable: lets heavy users raise it. Con: a setting to document and test.

## Done when

- [ ] Click-to-last-paint, reads per switch and memory are recorded before and after each step in Notes.
- [ ] Before and after recordings (key frames) of switching away from and back to an environment with a scrolled terminal are in the pull request.

## Validation

`mise run format:check`, `mise run lint`, `mise run typecheck`, the owning
tests through `mise run test:files`, and `mise run test:browser`. Follow the
frontend-to-browser cycle on an isolated `dev:test` profile with `--fixture`,
with the inactive-environment path and a reload. Add
`mise run test:agent:docker` only if container terminals behave differently
from local ones in the re-attach path. Review preparation runs
`mise run test`.

## Needs live evidence or user approval

- Decision 1 is the maintainer's.

## Notes

None yet.
