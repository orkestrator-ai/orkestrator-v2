---
id: 3003
title: "Startup shape: snapshot layout, shell contents, chunks and fonts"
phase: 3
plan: "LA-6, LA-7, LA-8a, LA-8b"
status: not-started
depends_on: [1001, 2002, 2007]
blocked_by: ""
owner: ""
branch: ""
pr: ""
updated: 2026-12-07
---

# 3003 · Startup shape: snapshot layout, shell contents, chunks and fonts

- **Report:** [LA. Launch and first screen](../../docs/reports/2026-12-07-ui-responsiveness.md#la-launch-and-first-screen)
- **Depends on:** [1001](1001-lazy-first-open.md) (the preload list), [2002](2002-startup-surface.md) (shared files), [2007](2007-interaction-timing-harness.md) (the slow-link measurement)
- **Blocks:** nothing
- **Parallel with:** 3001, 3002
- **Size:** M–L
- **Area:** `apps/web/src/lib/node-snapshots.ts`, `components/federation` (the snapshot gate and preview), `components/layout/AppShell.tsx`, `App.tsx`, `apps/web/vite.config.ts`, `index.css`. Read the node-scope section of [`docs/architecture/federation.md`](../../docs/architecture/federation.md#node-scopes-one-scope-per-node-in-the-windows-tree) and [`plans/efficiency/2003-startup-bundle-and-cli-load.md`](../efficiency/2003-startup-bundle-and-cli-load.md) first.

## Goal

What the user sees between the first React frame and the live workspace has
the workspace's own layout, the shell carries less code that the first screen
does not use, and a cold load over a slow link makes fewer requests.

## Findings covered

| ID | What | Where | Evidence | Payoff |
| --- | --- | --- | --- | --- |
| LA-6 | While live data loads, the main area shows a list of project cards, then swaps to the real tabs and panes. The snapshot holds projects, environments, a configuration subset, the selection and each pane's tab ids, but no tab titles, tab types or split geometry. | `apps/web/src/components/federation/NodeSnapshotPreview.tsx:54-140`; `components/federation/ScopeSnapshotGate.tsx:8-13`; `apps/web/src/lib/node-snapshots.ts:333-372`, `:481-483` | traced | Medium |
| LA-7 | The startup closure is 946 modules and 8.10 MB of source against a budget of 965 and 8.23 MB. A walk of the import graph found in it: the files panel (21 modules) and `useFilesPanel` (60 KB); the bug-report sheet; the federation, host-path and GitHub dialogs; protocol `web-annotations.ts` (68 KB) and `mcp-management.ts` (60 KB) through `contract/domains/events.ts`. | `apps/web/src/startup-closure.test.ts:60-70`; `apps/web/src/components/layout/AppShell.tsx:9`, `:35`; `apps/web/src/hooks/useProjectHomeActivation.ts:7`; `apps/web/src/App.tsx:22-24`, `:74-80`; `apps/web/src/lib/resource-sync.ts` | re-checked (the budget); traced (the graph walk) | Low–Medium |
| LA-8a | A cold remote load makes many small requests over HTTP/1.1: efficiency item 2011 records 128 chunks (2.78 MB, 880 KB gzip) in the startup closure, and there is no service worker. | `plans/efficiency/2011-efficiency-follow-ups.md:145-149`; `apps/backend/src/gateway-lifecycle.ts:1`, `:235` | re-checked (the chunk count); traced (the gateway) | Medium for remote clients |
| LA-8b | Two 1.07 MB terminal font files load with `font-display: swap`, and the first terminal refits when they arrive. The xyflow stylesheet is in the blocking CSS. | `apps/web/src/index.css:9`, `:98-112`; `apps/web/src/components/terminal/PersistentTerminal.tsx:1418-1430` | traced | Low |

## Work

- [ ] Re-open each cited site on the current tree and record drift in Notes.
- [ ] **Baseline, required before any change.** Record: the startup closure (`apps/web/scripts/startup-closure.ts` over a manifest build: chunks, bytes, gzip bytes); launch with `apps/desktop/scripts/measure-launch.ts`; and, with item 2007's slow-link mode, the time from sign-in to the first shell frame for a cold browser load. Capture a recording of launch to show the layout swap.
- [ ] **LA-6.** Add tab titles, tab types and the pane shape to the snapshot (within its allow-list rules), and draw a disabled copy of the real layout from it: tab bar and pane frames, with placeholders inside. Replace `NodeSnapshotPreview`'s project cards with it when an environment is selected in the snapshot.
- [ ] **LA-7.** Move the files panel, the bug-report sheet and the three dialogs behind lazy boundaries, and add them to item 1001's preload list so their first open does not regress. Break the `useProjectHomeActivation` → `useFilesPanel` import. Lower the budget in `startup-closure.test.ts` to the new figure.
- [ ] **LA-7, protocol.** Establish whether `lib/resource-sync.ts` needs the whole events domain or only two type names; if only types, import them type-only so `web-annotations.ts` and `mcp-management.ts` leave the closure.
- [ ] **LA-8a.** With the slow-link figure in hand, try grouping the startup closure into a few chunks (look up Vite's current chunking options first) and measure again. Bring both figures to the maintainer for Decision 2. Do not ship a grouping without that decision.
- [ ] **LA-8b.** Start the terminal font load when the window is idle after first paint, so it has usually arrived before the first terminal opens. Move the xyflow stylesheet into the graph chunk if its layer ordering (see the comment at `index.css:2-8`) can be kept.
- [ ] Measure again and record all figures.

## Tests

- [ ] A snapshot written by the previous build (no tab titles or shape) still loads and falls back to the current preview.
- [ ] The layout replica renders no interactive control and mounts no real tab component.
- [ ] The live workspace replaces the replica without changing the tab bar's or panes' positions (a layout assertion on the fixture).
- [ ] Each moved feature still opens from its trigger, with a fallback when its chunk is cold.
- [ ] `apps/web/src/startup-closure.test.ts` passes with the lowered budget.
- [ ] A terminal opened before the font has loaded still refits correctly when it arrives.
- [ ] The graph designer renders with its styles after the stylesheet moves.

## Invariants to keep

- Real views mount only on authoritative data (`ScopeSnapshotGate.tsx:8-13`). The replica is a picture of the last layout, not a working view, and nothing in it can be clicked into a stale state.
- The snapshot's allow-list: no prompts, transcript text, terminal contents or credentials. Tab titles need a check against that rule, since a title can echo a prompt; see Decision 1.
- The snapshot stays bounded in size (invariant 11).
- The startup closure budget only goes down.
- Hashed assets stay immutable and precompressed; `index.html` stays `no-cache`.
- Visual change: before and after recordings of launch, and images of the replica beside the live layout.

## Decisions

1. **LA-6, whether tab titles go in the snapshot.**
   - Tab types and shape only, with generic labels (recommended): no layout swap, and nothing derived from a prompt is stored in the renderer's snapshot.
   - Titles too: the replica matches exactly. Con: session titles are generated from conversation content, so storing them needs the maintainer's agreement on the allow-list.
2. **LA-8a, whether to group chunks.** The maintainer's call: efficiency item 2003's decision 3 rejected `manualChunks`.
   - Keep Vite's default chunks unless the slow-link figure shows a clear gain (recommended): no risk of pulling on-demand code back into startup.
   - Group the startup closure into a few chunks: fewer round trips on HTTP/1.1. Con: hand-maintained chunk rules, and a cache miss on one module re-downloads its whole group.
   - A service worker: repeat loads become local. Con: a new piece with its own update and security rules; out of scope for this item if chosen, and it gets its own ID.

## Done when

- [ ] The closure, launch and slow-link figures are recorded before and after in Notes.
- [ ] The launch recordings are in the pull request.

## Validation

`mise run format:check`, `mise run lint`, `mise run typecheck`, the owning
tests through `mise run test:files`, `mise run test:browser`, and
`mise run test:agent:electron` because launch behaviour changes. A change to
`vite.config.ts` is a build-configuration change, so it is wide-reaching.
Review preparation runs `mise run test`.

## Needs live evidence or user approval

- Decisions 1 (if titles are wanted) and 2 are the maintainer's.
- A cold load from a second real machine needs two machines; the throttled
  browser is the agent-side proof.

## Notes

None yet.
