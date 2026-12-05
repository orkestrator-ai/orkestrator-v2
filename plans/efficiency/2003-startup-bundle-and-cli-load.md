---
id: 2003
title: "Renderer startup bundle and CLI load"
phase: 2
plan: "U-2, D-12, D-13"
status: not-started
depends_on: [1004]
blocked_by: ""
owner: ""
branch: ""
pr: ""
updated: 2026-12-05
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

- [ ] Re-open each cited site on the current tree and record drift in Notes.
- [ ] **Baseline.** Reproduce the measurement: `bunx vite build --manifest && bun scripts/startup-closure.ts` in `apps/web`. Record chunks, bytes and gzip.
- [ ] **Guard first.** Give the closure a budget before shrinking it, set at today's size, so the item cannot make things worse while in progress. See Decisions for where the budget lives.
- [ ] Lazy-load the command palette and the three launch dialogs behind `React.lazy`, each with the fallback its neighbours use.
- [ ] Lazy-load `CreateEnvironmentDialog` from `AppDialogHost`.
- [ ] Stop the two barrels pulling feature code into the shell: shell code imports the stores and hooks it needs by path, not through `stores/index.ts` and `hooks/index.ts`.
- [ ] Remove the `AgentInfoButton` → `native-message-adapters` static edge (import the small helper it needs from a module without the adapters).
- [ ] **Protocol and Effect.** Find which shell modules need contract schemas at first paint and which need only types or constants. Move type-only uses to `import type`, and move the constants a shell module needs into schema-free protocol modules. Then decide about `effect` itself; see Decisions.
- [ ] Lower the budget to the new size plus a small margin and record the figures.
- [ ] **D-12.** Import the two constants `build.ts` needs from a schema-free protocol module, so the CLI client does not evaluate `auto-pipeline.ts`.
- [ ] **D-13.** Prune receipts to a lower mark when over the cap, and skip pruning in `update`.

## Tests

- [ ] The closure guard fails when a module over the budget is added to the shell (prove it once by adding a large static import locally; do not commit that).
- [ ] The named-module pins in `startup-closure.test.ts` still pass.
- [ ] Each newly lazy dialog opens from its trigger, including by keyboard, and shows its fallback when the chunk is slow.
- [ ] `packages/cli`: `dist/client.js` has no import of `effect` on the `build` command path (an import-graph assertion beside the existing client-purity test).
- [ ] Receipt pruning keeps the newest receipts and never removes one that `update` is writing.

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

- [ ] The closure is at or under its 2026-11-04 size (2.55 MB, 0.80 MB gzip), or Notes says which part could not be cut and why.
- [ ] The guard has a budget and fails on a regression.
- [ ] Before and after figures are in Notes.

## Validation

`mise run format:check`, `mise run lint`, `mise run typecheck`, the owning
tests, `mise run test:browser`, and `mise run test:cli:scenarios` for the CLI
part. Follow the frontend-to-browser cycle on a `dev:test` profile: open each
lazy dialog, reload, narrow and desktop viewports. A fallback that is visible
to the user is a visual change: show it as an image in the transcript.
Review preparation runs `mise run test`.

## Notes

## Work log
