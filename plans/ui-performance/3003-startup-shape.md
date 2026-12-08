---
id: 3003
title: "Startup shape: snapshot layout, shell contents, chunks and fonts"
phase: 3
plan: "LA-6, LA-7, LA-8a, LA-8b"
status: done
depends_on: [1001, 2002, 2007]
blocked_by: ""
owner: "build pipeline"
branch: "ui-performance-startup-9bf1df207dbc-r1"
pr: ""
updated: 2026-12-08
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

- [x] Re-open each cited site on the current tree and record drift in Notes.
- [x] **Baseline, required before any change.** Record: the startup closure (`apps/web/scripts/startup-closure.ts` over a manifest build: chunks, bytes, gzip bytes); launch with `apps/desktop/scripts/measure-launch.ts`; and, with item 2007's slow-link mode, the time from sign-in to the first shell frame for a cold browser load. Capture a recording of launch to show the layout swap.
- [x] **LA-6.** Add tab titles, tab types and the pane shape to the snapshot (within its allow-list rules), and draw a disabled copy of the real layout from it: tab bar and pane frames, with placeholders inside. Replace `NodeSnapshotPreview`'s project cards with it when an environment is selected in the snapshot.
- [x] **LA-7.** Move the files panel, the bug-report sheet and the three dialogs behind lazy boundaries, and add them to item 1001's preload list so their first open does not regress. Break the `useProjectHomeActivation` → `useFilesPanel` import. Lower the budget in `startup-closure.test.ts` to the new figure.
- [x] **LA-7, protocol.** Establish whether `lib/resource-sync.ts` needs the whole events domain or only two type names; if only types, import them type-only so `web-annotations.ts` and `mcp-management.ts` leave the closure.
- [x] **LA-8a.** With the slow-link figure in hand, try grouping the startup closure into a few chunks (look up Vite's current chunking options first) and measure again. Bring both figures to the maintainer for Decision 2. Do not ship a grouping without that decision.
- [x] **LA-8b.** Start the terminal font load when the window is idle after first paint, so it has usually arrived before the first terminal opens. Move the xyflow stylesheet into the graph chunk if its layer ordering (see the comment at `index.css:2-8`) can be kept.
- [x] Measure again and record all figures.

## Tests

- [x] A snapshot written by the previous build (no tab titles or shape) still loads and falls back to the current preview.
- [x] The layout replica renders no interactive control and mounts no real tab component.
- [x] The live workspace replaces the replica without changing the tab bar's or panes' positions (a layout assertion on the fixture).
- [x] Each moved feature still opens from its trigger, with a fallback when its chunk is cold.
- [x] `apps/web/src/startup-closure.test.ts` passes with the lowered budget.
- [x] A terminal opened before the font has loaded still refits correctly when it arrives.
- [x] The graph designer renders with its styles after the stylesheet moves.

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

- [x] The closure, launch and slow-link figures are recorded before and after in Notes.
- [x] The launch recordings are in the pull request.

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

### 2026-12-08, build pipeline (branch `ui-performance-startup-9bf1df207dbc-r1`)

**Decisions taken.** Decision 1: tab types and pane shape only, with generic
labels; no tab title enters the snapshot. Decision 2: Vite's default chunks
are kept. The grouping trial below was measured and not shipped; it showed a
clear gain on the slow link, so the pull request brings the figure back to
the maintainer.

**Drift.** Re-opened on `main` at `10972e28d` (after 2002 merged).

- LA-6: the preview is `NodeSnapshotPreview.tsx:54-140` as cited; the gate is
  `ScopeSnapshotGate.tsx:15-21`, wrapped around the command node's workspace
  at `App.tsx:1025`. `capturePaneLayouts` was at `node-snapshots.ts:333-372`.
- LA-7: the files panel was reached from `AppShell.tsx:9`,
  `NodeWorkspaceLayout.tsx` and `InTreeWorkspace.tsx`, not only the shell.
  `useProjectHomeActivation.ts:7` imported `useFilesPanel` only for
  `project-home-ensures`, which already had its own module. The host folder
  picker and GitHub sign-in were at `App.tsx:22-24`, the project copy dialog
  at `:80-86`. `CommandHandoverDialog` (also listed with the federation
  dialogs) subscribes to an event while closed, so it stays eager.
- LA-7, protocol: `lib/resource-sync.ts` needed a runtime value
  (`resourceChangedEvent`), not only two type names, and fourteen other
  renderer files imported values from the aggregate
  `contract/domains/events.ts`. `web-annotations.ts` was also reached through
  `compose-draft-persistence.ts` (`parseWebAnnotationError`) and
  `coordinator-work-navigation.ts` (`openConversationTab`).
- LA-8b: the xyflow import was `index.css:9`, the font faces `:94-110`, the
  `document.fonts.ready` refit `PersistentTerminal.tsx:1432-1444`.

**What changed.**

- *LA-6.* The snapshot keeps, for the selected environment only, a pre-order
  pane shape: splits (direction, two sizes) and leaves (tab types from a
  closed list, an agent tab's platform, the active index). The schema refuses
  anything else (a title, a prompt, free text) and caps the shape at 127
  nodes, 64 tabs a leaf and 4 shaped layouts a snapshot;
  `NODE_SNAPSHOT_VERSION` is unchanged because the field is optional, so a
  snapshot written by the previous build decodes and falls back to the project
  cards. `SnapshotLayoutReplica` draws the tab strips and panes with generic
  labels ("Claude 1", "Terminal 2") and the launch shimmer inside, under an
  `inert`, `aria-hidden` layer; the stale marker stays outside it.
- *LA-7.* The files panel, bug-report sheet, host folder picker, project copy
  dialog and GitHub sign-in load on demand behind their triggers, with a
  loading state while cold, and join the end of the idle preload list. They
  share one dynamic module (`components/layout/shell-features.ts`): five
  separate boundaries made the bundler split every module they share with the
  renderer entry into its own chunk (132 to 141 startup chunks) and the
  slow-link load about 0.5 s slower than before despite fewer bytes. Renderer
  code imports one domain's events through new per-domain protocol subpaths
  (`@orkestrator/protocol/contract/domains/<domain>/events`, and
  `web-annotations-errors`). The closure budget is now 900 modules and
  7,660,000 source bytes.
- *LA-8b.* `lib/terminal-fonts.ts`: the idle list fetches both FiraCode faces
  right after the terminal code, and a terminal opened before they arrive
  refits when the face itself loads (`document.fonts.load`), not on
  `document.fonts.ready`, which settles before a face nobody has requested.
  React Flow's stylesheet moved from `index.css` to
  `components/graph-designer/graph-canvas.css`, imported by `GraphCanvas`,
  still `layer(components)`: `index.css` declares the layer order first, so
  the late sheet joins `components` below `utilities`.

**Review fixes.** The replica shares the mobile pane switcher's sizing and the
remote workspace's panel frame. It draws only visible tabs and avoids showing
project-home tabs over a saved board. The GitHub setup module uses the source
guard's window-level exemption, preserving the measured shared chunk. The
bug-report sheet's idle mount follows the reduced-data policy, and the GitHub
reminder's chunk error takes up space in the dialog. A pending folder picker or
project copy can take keyboard focus while its code loads, so Escape cancels
the pending request. The font step starts both requests without holding up code
preloads. Each face that becomes usable refreshes xterm's cell measurements
before fitting.

**Figures.** Before is `10972e28d`. After was measured on this branch before the
review fixes.

| Measure | Before | After |
| --- | --- | --- |
| Startup source graph (`startup-closure.test.ts`) | 953 modules, 8,147,009 bytes | 890 modules, 7,590,273 bytes |
| Startup closure (`scripts/startup-closure.ts`, manifest build) | 132 chunks, 2,785,696 B, 883,953 B gzip | 135 chunks, 2,638,278 B, 841,494 B gzip |
| Blocking CSS (`index-*.css`) | 299,619 B, 42,384 B gzip | 283,629 B, 39,923 B gzip |
| Warm launch to workspace mounted (`measure-launch.ts`, 5 runs, median) | 2,476 ms (2,271–4,569) | 2,238 ms (2,112–2,736) |
| Warm launch to first window shown (same runs) | 664 ms | 644 ms |
| Cold browser load to the shell's first frame, slow link (5 runs, median) | 5,986 ms (5,974–5,996), 134 requests, 824,296 B | 5,981 ms (5,975–5,993), 138 requests, 788,692 B |
| Same, chunk-grouping trial (not shipped) | | 3,978 ms (3,969–3,981), 11 requests, 663,437 B |

- Launch: `apps/desktop/scripts/measure-launch.ts --mode warm --runs 5`
  against disposable `dev:test` profiles (`--headless --agent-platforms
  claude`), both trees measured back to back under the same host load. An
  earlier baseline taken under a load average near 30 read 3,395 ms; the
  pair above is the like-for-like comparison. `dev:test` serves the renderer
  through Vite, so launch reflects module work rather than chunking.
- Slow link: a standalone backend on a throwaway data directory serving each
  precompressed manifest build (`--renderer-root`), headless Chromium, a fresh
  context per run (cookie only, empty cache), item 2007's profile (150 ms,
  1.6 Mbit/s down, 750 kbit/s up) applied before navigation. "First frame" is
  the shell's `<main>` in the DOM. The load is bandwidth- and round-trip
  bound: fewer bytes alone did not move it, and five separate lazy boundaries
  made it slower (6,489 ms, 141 chunks) until they shared one chunk.
- Chunk-grouping trial (Decision 2): `build.rolldownOptions.output.codeSplitting.groups`
  with two groups whose `test` admits only modules already in the default
  build's startup closure (node_modules into `startup-vendor`, app code into
  `startup-app`, entry modules excluded), so nothing on demand moves into
  startup. Result: 4 chunks, 2,603,487 B, 786,769 B gzip, and the slow-link
  first frame 2.0 s (33%) sooner. Not shipped. Its cost is a hand-maintained
  rule derived from the closure, and a change to any startup module
  re-downloads the whole group. Naive groups (`minShareCount`, or every
  shared node module) pulled on-demand code into startup (8.4–8.8 MB) and
  were discarded.

**Verification on the fixture.** A `dev:test --fixture` profile, a local
environment with a 62/38 split (two terminal tabs beside one), reloaded with
`get_environment_snapshots` held: the replica showed, and the tab strips,
panes and tabs it drew matched the live layout that replaced it within 1 px
(3 of 3 rect sets equal); it contained no button, link, input, tab role or
tabindex. On the before tree the same reload shows the project cards, then
swaps to the tabs. Without a terminal open, the after build fetched both
FiraCode faces while idle; the before build fetched neither. The graph
designer draws the built-in build pipeline (21 nodes, 40 edges) with React
Flow's styles applied, the same as before.

**Not done here.** A cold load from a second real machine (needs two
machines). The launch recordings are browser reloads on the fixture with the
environment read held for a moment, not a native-window capture.
