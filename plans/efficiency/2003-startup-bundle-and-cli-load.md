---
id: 2003
title: "Renderer startup bundle and CLI load"
phase: 2
plan: "U-2, D-12, D-13"
status: done
depends_on: [1004]
blocked_by: ""
owner: "Claude (build pipeline worker)"
branch: "startup-bundle-cli-523d05885fdc-r1"
pr: ""
updated: 2026-12-08
---

# 2003 · Renderer startup bundle and CLI load

- **Report:** [U. Renderer rendering and bundle](../../docs/reports/2026-12-05-efficiency.md#u-renderer-rendering-and-bundle) (U-2), [Renderer bundle measurements](../../docs/reports/2026-12-05-efficiency.md#renderer-bundle), [D. Desktop startup, toolchain, containers and CLI](../../docs/reports/2026-12-05-efficiency.md#d-desktop-startup-toolchain-containers-and-cli) (D-12, D-13)
- **Depends on:** [1004](1004-shell-rerenders-and-polls.md), for shared files only (`AppDialogHost.tsx`, `AgentInfoButton.tsx`, the action bar)
- **Blocks:** nothing
- **Parallel with:** 1001–1003, 1005, 2001, 2002, 2005–2009
- **Size:** M
- **Area:** `apps/web`, `packages/protocol`, `packages/cli`

## Goal

The renderer's startup closure is back near its 2026-11-04 size, and a guard
with a size budget stops it regrowing unnoticed. The CLI stops loading schema
code it never uses.

## Findings covered

| ID | What | Where | Evidence | Impact |
| --- | --- | --- | --- | --- |
| U-2 | The startup closure (the entry chunk, `renderer-entry` and their static imports) is 94 chunks, 4.01 MB raw and 1.24 MB gzip. It was 2.55 MB and 0.80 MB after the earlier fix. The guard pins eight modules and five packages by name and has no size or module budget, so it still passes. `effect` and 162 `@orkestrator/protocol/*` subpaths are in the startup graph (522 modules at `246d6da5f`, 743 now). `apps/web/scripts/startup-closure.ts` is not run by any script or workflow. | `apps/web/src/startup-closure.test.ts:11-21`; `apps/web/vite.config.ts:19`; `apps/web/scripts/startup-closure.ts` | measured | Medium–High |
| D-12 | Every CLI invocation loads Effect Schema for schemas the client never uses, through one re-export. | `packages/cli/src/client/commands/build.ts:2-5`; `packages/protocol/src/build-pipeline.ts:2721`; `packages/protocol/src/auto-pipeline.ts:1`, `:7` | traced | Low |
| D-13 | CLI receipt pruning lists the directory on every save and, once over the cap, stats and sorts every file to remove one. | `packages/cli/src/client/receipts.ts:80-84`, `:136-152` | traced | Low |

What is in the closure today, from a source-map build (source bytes before
minification, so proportions only):

- `pane-layout` chunk: 79% `packages/protocol` (contract domains, graphs, rich interactions, `native-agent.ts`, `build-pipeline.ts`).
- `domain-adapter-usage-ring` chunk, `modulepreload`ed from `index.html`: 84% `effect` (71 modules).
- `stores` chunk: 66% `packages/protocol`, mostly graphs.
- Static chains that pull feature code into the shell:
  - `stores/index.ts` → `graphDesignerStore` → graph-designer edits, plus the pull-request, web-annotation, coordinator pane-layout and graph-run stores;
  - `hooks/index.ts` → `useVirtuosoScrollState` → the transcript scroll controller, and `useTerminal`;
  - `ActionBar.view.tsx` → the design, Multi Review and review launch dialogs → `AgentModelPicker`;
  - `AppDialogHost` → `CreateEnvironmentDialog`, and → `HierarchicalSidebar` → `ProjectSearchBar` → the command palette;
  - `AgentInfoButton` → `lib/chat/native-message-adapters.ts`.
- Renderer imports of `effect`: `lib/node-scope/lifetime.ts:24-26`, `snapshot-store.ts:32-33`, `node-clients.ts:43-46`, `snapshot-sync.ts:23`, `typed-invoke.ts:26`, and the contract modules reached from `lib/portal/machine-scope.ts`, `types/index.ts` and `lib/node-scope/domains/*`.

## Work

- [x] Re-open each cited site on the current tree and record drift in Notes.
- [x] **Baseline.** Reproduce the measurement: `bunx vite build --manifest && bun scripts/startup-closure.ts` in `apps/web`. Record chunks, bytes and gzip.
- [x] **Guard first.** Give the closure a budget before shrinking it, set at today's size, so the item cannot make things worse while in progress. See Decisions for where the budget lives.
- [x] Lazy-load the command palette and the three launch dialogs behind `React.lazy`, each with the fallback its neighbours use.
- [x] Lazy-load `CreateEnvironmentDialog` from `AppDialogHost`.
- [x] Stop the two barrels pulling feature code into the shell: shell code imports the stores and hooks it needs by path, not through `stores/index.ts` and `hooks/index.ts`.
- [x] Remove the `AgentInfoButton` → `native-message-adapters` static edge (import the small helper it needs from a module without the adapters).
- [x] **Protocol and Effect.** Find which shell modules need contract schemas at first paint and which need only types or constants. Move type-only uses to `import type`, and move the constants a shell module needs into schema-free protocol modules. Then decide about `effect` itself; see Decisions.
- [x] Lower the budget to the new size plus a small margin and record the figures.
- [x] **D-12.** Import the two constants `build.ts` needs from a schema-free protocol module, so the CLI client does not evaluate `auto-pipeline.ts`.
- [x] **D-13.** Prune receipts to a lower mark when over the cap, and skip pruning in `update`.

## Tests

- [x] The closure guard fails when a module over the budget is added to the shell (prove it once by adding a large static import locally; do not commit that).
- [x] The named-module pins in `startup-closure.test.ts` still pass.
- [x] Each newly lazy dialog opens from its trigger, including by keyboard, and shows its fallback when the chunk is slow.
- [x] `packages/cli`: `dist/client.js` has no import of `effect` on the `build` command path (an import-graph assertion beside the existing client-purity test).
- [x] Receipt pruning keeps the newest receipts and never removes one that `update` is writing.

## Invariants to keep

- Module boundaries stay lint errors: no `node:`/`bun:` value imports in the renderer, no new `export let`, no runtime import cycles.
- Top-level `packages/protocol/src/*.ts` stays browser-safe.
- `dist/client.js` stays free of backend imports; client commands never start a backend.
- The CSP and preload sandbox are untouched: lazy chunks load from the same origin as today.
- Receipts stay content-free.

## Decisions

1. **Where the size budget lives.**
   - In `startup-closure.test.ts`, as a module-count and source-byte budget over the static graph it already walks (recommended): runs in the default suite in under a second, with no build. Con: source bytes are a proxy for shipped bytes.
   - A CI step that builds with a manifest and runs `scripts/startup-closure.ts`: measures the real output. Con: needs a production build in CI and fails later.
   - Both: the proxy in the suite, the real figure in CI. Con: two budgets to maintain.
2. **`effect` in the shell.**
   - Keep `effect` out of the startup closure by loading the node-scope domain adapters after first paint (recommended if the trace shows first paint does not need them): the largest single cut. Con: the node scope's first reads wait on a chunk.
   - Accept `effect` in the closure and cut only feature code: no ordering risk. Con: leaves about 289 KiB minified in the preload path.
   Record which modules need schemas at first paint before choosing.
3. **`manualChunks`.**
   - Do not add it (recommended): Rolldown's automatic splitting follows the import graph, and fixing the graph fixes the chunks.
   - Add manual chunks for protocol and `effect`: controls the names. Con: hides which import pulled a module in, which is what the guard needs to report.

## Done when

- [x] The closure is at or under its 2026-11-04 size (2.55 MB, 0.80 MB gzip), or Notes says which part could not be cut and why.
- [x] The guard has a budget and fails on a regression.
- [x] Before and after figures are in Notes.

## Validation

`mise run format:check`, `mise run lint`, `mise run typecheck`, the owning
tests, `mise run test:browser`, and `mise run test:cli:scenarios` for the CLI
part. Follow the frontend-to-browser cycle on a `dev:test` profile: open each
lazy dialog, reload, narrow and desktop viewports. A fallback that is visible
to the user is a visual change: show it as an image in the transcript.
Review preparation runs `mise run test`.

## Notes

### Figures (2026-12-06)

Measured with the item's own commands: `bunx vite build --manifest && bun
scripts/startup-closure.ts` in `apps/web` for the shipped closure, the
guard's graph walk for the source budget, and the CLI client bundled the
way `packages/cli/scripts/build.ts` bundles it.

| Measure | Before (`f5f7606ab`, this branch's base) | After (`3774e5195`, merged with `main` at `4047c9bea`) |
| --- | --- | --- |
| Startup closure chunks | 97 | 124 |
| Startup closure JS bytes | 4,013,433 | 3,057,545 (−23.8%) |
| Startup closure gzip bytes | 1,238,115 | 959,936 (−22.5%) |
| Guard graph modules (app + protocol sources) | 1,233 | 1,028 |
| Guard graph source bytes | 11,444,071 | 8,585,272 |
| Guard budget | 1,233 / 11,444,071 (guard-first commit `68a4b7ad5`) | 1,050 / 8,760,000 |
| CLI `dist/client.js` bytes | 1,326,458 | 1,146,050 (`packages/cli` build: 1,144,562) |
| Effect modules in `dist/client.js` | 48 | 0 |
| `orkestrator build --help`, median of 25 runs, two rounds | 27.4 ms, 27.2 ms | 24.3 ms, 24.0 ms |
| `orkestrator --version`, median of 25 runs | — | 23.8 ms |

CLI timings ran the packaged launcher (`bin/orkestrator.js`) with each
client bundle and a `dist/main.js` that throws if imported, on this Mac
(arktech-mini), with a throwaway `ORKESTRATOR_DATA_DIR` and `HOME`. More
chunks is expected: the deferred dialogs and domains are now their own
chunks, and the closure's shared code splits along the new boundaries.

### Why the closure is not back at 2.55 MB / 0.80 MB

The closure is 3.06 MB / 0.96 MB gzip, about 0.5 MB above the 2026-11-04
figure. A source-map build of the final closure attributes its minified
bytes as follows; none of these could be cut inside this item:

- **Contract domains, 243 KB over 145 files.** The node scope reads
  environments, projects, config, coordinator, native sessions and pull
  requests at first paint through typed domain clients, and those carry their
  Effect Schemas. Only `graphs`, `rich-interactions` and `web-annotations`
  make no first-paint call, and those three now load on their first call.
- **The log vocabulary, 177 KB over 57 files.** `packages/protocol/src/logger.ts`
  imports `LOG_VOCABULARY` whole, so every module that calls `createLogger`
  brings every area's events. Cutting it needs a logger change (a
  per-area vocabulary or validation that loads later), which is outside this
  item.
- **`react-dom`, 204 KB.** Unavoidable.
- **`effect`, 95 KB over 63 files.** The node-scope core runs it at first
  paint: `snapshot-store.ts:33` validates snapshot records with Effect Schema,
  `lifetime.ts:24-26` holds the scope lifetimes, `node-clients.ts:43-46` retries
  with `Schedule`, and `typed-invoke.ts` and `snapshot-sync.ts` decode through
  it. Decision 2's recommended option applies only if first paint does not
  need the adapters, and it does; see Decisions taken.
- **`AgentInfoButton.tsx` and `AgentInfoButton.panels.tsx`, 57 KB.** The
  button is in the toolbar at first paint; deferring its panels means
  splitting a stateful component that 2010 (not started) also changes.
- **The terminal, 39 KB.** Needed at first paint whenever the selected
  environment shows a terminal tab.

A follow-up item for the log vocabulary and the `AgentInfoButton` panels is
proposed in the pull request rather than added here: the ticket allowed this
item to edit only its own row of the index. That item is
[2011](2011-efficiency-follow-ups.md) (2026-12-06), which took both out of
first paint and lowered the budget; its Notes have the figures.

### Drift from the report (re-opened 2026-12-06)

- **U-2 figures.** At this branch's base the closure was 97 chunks, 4,013,433
  bytes and 1,238,115 gzip (the report: 94 chunks, 4.01 MB, 1.24 MB at
  `6c04a7431`). The guard's old walk named `@orkestrator/protocol/*` imports as
  packages and stopped there; the rewritten walk resolves them through the
  package's `exports`, so its 1,233 modules include protocol sources (the
  report's 743 did not).
- **More static chains than the report listed.** The guard's budget report
  found these as well, each a shell module importing one small export from a
  feature module: `PaneLeafContainer` imported `useVirtuosoScrollState`
  directly (for `clearPersistedVirtuosoState`); `HostUpdateBanner` imported
  `HostUpdatesPanel`; `AgentInfoAccountSection` imported
  `MachineAgentAccountsSection`; `useActionBarController` imported
  `ReviewLaunchDialog` for its tab options; four tab and toolbar files imported
  `MultiReviewLaunchDialog` for the `StackedEyes` icon; `HierarchicalSidebar`
  imported `CreateEnvironmentFlowDialog` for `startEnvironmentInBackground`;
  `lib/portal/machine-scope.ts` imported the graphs and web-annotations contract
  modules for their command lists. The action bar also reached the run-script
  (`AgentLaunchDialog`) and graph launch dialogs, the design launch button
  `DesignWorkspaceDialog`, and `App.tsx` the artifact live host.
- **`AgentInfoButton` → `native-message-adapters`.** The edge served
  `latestUserMessage`, used only by the rewind and undo actions. It now imports
  the adapters when one of those actions runs, rather than moving a helper.
- **D-12 had three paths, not one.** Besides `client/commands/build.ts` →
  `build-pipeline.ts`, `client/commands/graphs.ts` reached `build-pipeline.ts`
  through `public-api-inputs-graph.ts` → `public-api-inputs-build.ts`, and
  through `graphs/launch.ts` → `graphs/grammar.ts` and → `graphs/library.ts` →
  `graphs/builtins/build-pipeline.ts`. All four now import from the new
  schema-free `build-pipeline-steps.ts` (or, for the reviewer limit, from
  `review-fanout.ts`, whose `REVIEW_FANOUT_MAX_REVIEWERS` is what
  `MAX_BUILD_PIPELINE_REVIEWERS` aliases).
- **D-13.** As traced: `save` and `update` both listed the directory, and once
  over the cap each one stat-ed and sorted every file to remove one.

### Decisions taken

1. **Where the size budget lives:** in `startup-closure.test.ts` (recommended).
   It fails with the budget, the size and the 15 largest modules, each with
   the import chain that reached it. Proved once by adding a static import of
   `KanbanBoard` to `App.tsx` locally: 1,451 modules and 13,164,268 bytes
   against the budget, with the chains printed. That import was not committed.
2. **`effect` in the shell:** kept, because first paint needs it (above).
   What could be deferred was: the `graphs`, `rich-interactions` and
   `web-annotations` domain adapters load their contract on the first call
   (`lib/node-scope/domains/lazy-domain-api.ts`), and once loaded, calls go out
   in the same tick as before. The workspace-grant check in `machine-scope.ts`
   answers synchronously for every command outside the `graph_` and
   `web_annotation` prefixes, and a test pins that every command of those
   domains carries its prefix.
3. **`manualChunks`:** not added (recommended).
   **Superseded for the startup closure (2026-12-08).** The maintainer chose
   to group the startup closure into a few chunks
   ([ui-performance 3003](../ui-performance/3003-startup-shape.md), Decision
   2): on item 2007's slow link a cold load reached the shell's first frame in
   3,977 ms instead of 5,985 ms (median of 5), with 23 script requests instead
   of 171. The concern behind this decision is met by deriving each group's
   members from the build's own static import graph rather than a hand list,
   and by a guard (`apps/web/vite-plugin-startup-chunks.ts`) that fails the
   build, naming the module, if anything outside the startup closure lands in
   a group or loads at startup. On-demand code keeps Rolldown's automatic
   splitting, and the source-graph guard in `startup-closure.test.ts` still
   reports which import pulled a module into the closure.

No option needing maintainer or user sign-off was taken or is open.

### Tests

- Budget and pins: `apps/web/src/startup-closure.test.ts` (four tests: the walk,
  the on-demand modules, the on-demand packages, the budget).
- Lazy dialogs: `components/LazyDialogSlot.test.tsx` (nothing fetched until
  first open, the overlay while a slow chunk arrives, closing while loading,
  staying mounted), `components/lazy-with-preload.test.tsx`,
  `components/sidebar/LazyProjectSearchBar.test.tsx` (click, the shortcut
  before and after the code loads, opening a closed sidebar, focus return);
  `ActionBar.test.tsx` opens each launch dialog by right-click and by ⌘⇧R,
  ⌘⇧M and ⌘⇧G; `ProjectLauncher.test.tsx` and `HierarchicalSidebar.test.tsx`
  open the create flow and the palette.
- CLI: `packages/cli/tests/client-imports.test.ts` (no static path from the
  client or from `commands/build.ts` to `effect`, and none in a built
  `dist/client.js`; it fails on the base tree) and
  `packages/cli/tests/client-receipts.test.ts` (prunes to the lower mark and
  keeps the newest, no prune at the cap, never the receipt being saved even
  when it is the oldest, `update` never prunes and the next save keeps it).

### Also changed

- A palette opened from the shell's search trigger returned focus, on
  dismiss, to that trigger, which the palette's own trigger had replaced, so
  focus was lost. The launcher now hands focus over as `"trigger"` and the
  palette resolves it to its own trigger (`LazyProjectSearchBar.test.tsx`
  fails without this).
- Every first mount of a `React.lazy` component suspends, however long ago
  its chunk loaded. `components/lazy-with-preload.ts` gives the action bar's
  dialogs a `preload()` its tests await once, so they pass in any order
  (`ActionBar.test.tsx` passes under `--randomize` with five seeds).
- Two guards already failing on `main` were refreshed with the repository's
  own scripts (the `direct-transport-import` baseline for `TicketSyncStrip.tsx`,
  and three `toBeNull` DOM assertions in `AgentInfoButton.test.tsx`).

## Work log

- 2026-12-06: Re-opened every cited site; measured the baseline at
  `f5f7606ab`; committed the budget at that size first (`68a4b7ad5`).
- 2026-12-06: Deferred the launch dialogs, the create-environment flow, the
  search palette and the artifact host behind `React.lazy` with
  `LazyDialogSlot` (start loading on first open, keep the dialog mounted
  once it has appeared, allow cancellation while loading); moved shell imports off the `@/stores`
  and `@/hooks` barrels; moved small shared helpers out of feature modules;
  made three domain adapters lazy. CLI: `build-pipeline-steps.ts`, pruning on
  save to a lower mark of 900.
- 2026-12-06: Merged `main` (`4047c9bea`); lowered the budget to 1,050 modules
  and 8,760,000 source bytes; made lazy loading keep calls in the same tick
  once loaded; fixed the search palette's focus return.
- 2026-12-06: Browser check on an isolated `dev:test` profile
  (`efficiency-2003`, fixture project, no credentials). Each lazy dialog was
  opened with its module delayed by 3–4 s: the loading overlay showed, then
  the dialog. Covered: the palette by click and by ⌘K after a reload (focus
  back on the trigger after Escape), the create-environment flow, code review
  by right-click, Multi Review by right-click and by ⌘⇧M, the run-script dialog
  by ⌘⇧G, at 1440×900 and the palette at 390×844. A first ⌘⇧R did nothing
  while focus was in the terminal's input; with focus on the toolbar each
  shortcut opened its dialog through the overlay. The action bar's own tests
  treat an `.xterm` target as one shortcuts ignore; this was not compared with
  the base build. Profile stopped and reset.
