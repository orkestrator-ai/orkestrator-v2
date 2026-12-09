---
id: 2010
title: "Renderer: move the shell's last whole-state federation consumers to selector hooks"
phase: 2
plan: "R-4 (remainder)"
status: done
depends_on: [2009]
blocked_by: ""
owner: "build pipeline (efficiency 2010)"
branch: "selector-hooks-migration-62c31e7731f6-r1"
pr: "opened by this branch's pipeline"
updated: 2026-12-09
---

# 2010 · Renderer: move the shell's last whole-state federation consumers to selector hooks

- **Report:** [R. Renderer state and shell re-renders](../../docs/reports/2026-12-05-efficiency.md#r-renderer-state-and-shell-re-renders) (R-4, the part [2009](2009-multi-machine-relay-and-projections.md) could not take)
- **Depends on:** [2009](2009-multi-machine-relay-and-projections.md) (it adds the selector hooks this item uses)
- **Blocks:** nothing
- **Parallel with:** everything except [1004](1004-shell-rerenders-and-polls.md), [2003](2003-startup-bundle-and-cli-load.md) and [2011](2011-efficiency-follow-ups.md), which edit the same files; see [Do not run these in parallel](0000-index.md#do-not-run-these-in-parallel). Start after 1004 is on `main`.
- **Size:** S
- **Area:** `apps/web` shell. Read [`docs/architecture/federation.md`](../../docs/architecture/federation.md) and [`docs/development/node-scopes.md`](../../docs/development/node-scopes.md) first.

## Goal

No shell component re-renders because a node it does not read changed. Item
2009 split the federation context into a scope and portal selector hooks and
moved every consumer it was allowed to edit. Three consumers in item 1004's
files still call the whole-state `useFederation()`, because 2009's ticket
forbade editing 1004's files while 1004 ran. This item moves them.

## Findings covered

| ID | What | Where | Evidence | Impact |
| --- | --- | --- | --- | --- |
| R-4 (remainder) | Three always-mounted shell components read the whole portal state through `useFederation()`, so each re-renders on every change to any node, though each reads only the scope, the bound machine, the command node's ID or one node's name. | `apps/web/src/components/sidebar/HierarchicalSidebar.tsx:380` (reads `enabled`, `portalState.selfId`); `components/layout/AgentInfoButton.tsx:299` (reads `enabled`, `boundMachine`; since [2011](2011-efficiency-follow-ups.md) split the button, the read is at `components/layout/AgentInfoPopover.tsx:283`, and the guard baseline names that file); `components/layout/AppDialogHost.tsx:312` (reads one node's name from `portalState.nodes`) | traced (2026-12-06, on the 2009 branch at `e1669ee37`) | Medium: the sidebar is the shell's largest component |

## Work

- [x] Re-open each cited site on the current tree (after 1004 merges) and record drift in Notes. See [Drift (2026-12-09)](#drift-2026-12-09).
- [x] **HierarchicalSidebar.** Read `useFederationScope()` for `enabled` and `usePortalSelfId()` for the command node's ID. It also reads `supported` from the scope and the portal's `loaded` flag through `usePortalState` (see Drift).
- [x] **AgentInfoButton.** Read `useFederationScope()` for `enabled` and `boundMachine` (in `AgentInfoPopover.tsx` since 2011).
- [x] **AppDialogHost.** Read the one node with `usePortalNode(nodeId)` and take its name, instead of searching `portalState.nodes`. The name still goes through `nodeName`, so the "the machine" fallback is unchanged.
- [x] **Guard.** Remove the three entries from the `whole-portal-state` baseline in `tests/source-guards/baseline.json`, so no production file may import `useFederation`. The baseline is `{}`, and Decision 1 removed the hook itself.

## Tests

- [x] A `node-summary-changed` for a node none of the three reads does not re-render HierarchicalSidebar, AgentInfoButton or AppDialogHost (render-count probe, as in `FederationProvider.test.tsx`). In `apps/web/src/components/federation/shell-federation.render-count.test.tsx`: Beta's summary changing (and an outcome-revision bump) commits nothing in the open agent info popover or in a New Environment dialog aimed at Alpha. The sidebar shows every machine's tile, so a node's summary reaches it on purpose through the machine views; its test instead changes the command node's status, a portal field the sidebar does not read, and expects no commit (see Drift).
- [x] A change to the bound machine's name still updates AgentInfoButton, and a change to the named node still updates AppDialogHost's dialog title. Same file: a `backend-profile-changed` event turns "On This computer" into "On Build Mac" in the popover's connection panel, and renaming Alpha turns the dialog's "Connecting to Alpha…" into "Connecting to Alpha Studio…".
- [x] `mise run guards` passes with an empty `whole-portal-state` baseline (2026-12-09, all 8 guards passed).

## Invariants to keep

- One presentation for both paths: projects and environments are listed the same way local and remote ([federation.md](../../docs/architecture/federation.md#one-presentation-for-both-paths)).
- Per-node state lives in node scopes; do not add a window store for it.
- Live events stay incremental over snapshots: a reconnect still reads every node.

## Decisions

1. **The whole-state hook once its last consumer moves.** Taken: the first option.
   `useFederation()`, its `FederationContextValue` type and the whole-state
   selector are gone from `FederationProvider.tsx`; the guard stays as a plain
   ban (it still reports the old name, a namespace import and a re-export of
   the provider). The one test that called it, `useMachineCpu.test.tsx`, reads
   `useFederationScope()` and `usePortalSelfId()` instead.
   - Remove `useFederation()` from `FederationProvider.tsx` and keep the guard as a plain ban (recommended): nothing can reintroduce a whole-state subscription by accident.
   - Keep the hook for a future consumer that truly needs every node: no API change. Con: the guard's empty baseline is the only thing stopping casual use.

## Done when

- [x] No production file imports `useFederation`, and the three components re-render only for the slices they read. The hook no longer exists, and the render-count tests fail when a whole-state subscription is put back into any of the three (checked 2026-12-09 by adding `usePortalState((s) => s)` to each: 2, 2 and 1 unexpected commits).

## Validation

`mise run format:check`, `mise run lint`, `mise run typecheck`, the owning
tests through `mise run test:files`, and `mise run test:browser`. Review
preparation runs `mise run test`.

## Needs live evidence or user approval

None.

## Notes

### Origin (2026-12-06)

Split out of [2009](2009-multi-machine-relay-and-projections.md)'s R-4 box
under the board's rule that work outside an item's scope gets a new item
([How to use this board](0000-index.md#how-to-use-this-board)). 2009's
ticket forbade editing item 1004's files while 1004 ran, and these three
call sites are in them. The Kanban ticket "Efficiency follow-up: move item
1004's three federation consumers to the portal selector hooks", opened the
same day, tracks the same work; this file is its spec.

### Drift (2026-12-09)

Re-opened on `main` at `c99e02ba0`, after 1004 and 2011 merged.

- `HierarchicalSidebar.tsx`: the call was at `:425`, not `:380`. Besides
  `enabled` and `portalState.selfId` it read `supported` and
  `portalState.loaded` (whether to hydrate the sidebar waits on the portal).
  It now reads `useFederationScope()`, `usePortalSelfId()` and
  `usePortalState` for `loaded`.
- The sidebar also calls `useMachineViews()`, which reads every node through
  `usePortalNodes()`: the machine tiles and the cross-machine repository list
  show each node's data. That subscription is the sidebar's own content, not
  the whole-state hook, so a node's summary still re-renders the sidebar.
  Narrowing the machine views is outside this item.
- `AgentInfoPopover.tsx`: the call was at `:282`. It read only `enabled` and
  `boundMachine`.
- `AppDialogHost.tsx`: the call was at `:323`, in
  `MachineCreateEnvironmentHost`. It read one node's name.
- `test/RepositoryEnvironmentListFixture.tsx` no longer called
  `useFederation()`; the only other caller was `useMachineCpu.test.tsx`.
- React does not report a context-only update to a nested `Profiler`, so the
  bound machine's rename is checked through the panel's text rather than a
  commit count. Store subscriptions (what the whole-state hook used) are
  reported, which is what the zero-commit checks rely on.

## Work log

- 2026-12-06: created from 2009's R-4 box.
- 2026-12-09: done. Moved the three consumers to the scope and selector
  hooks, removed `useFederation()`, emptied the `whole-portal-state`
  baseline, added `shell-federation.render-count.test.tsx`, and updated the
  guard's description in `docs/development/linting.md`.
