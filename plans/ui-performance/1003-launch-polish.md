---
id: 1003
title: "Launch polish: window colour, earlier first render, chunk preload"
phase: 1
plan: "LA-3, LA-4, LA-5"
status: done
depends_on: []
blocked_by: ""
owner: claude (build pipeline)
branch: launch-polish-f518d1c398a3-r1
pr: "#2685"
updated: 2026-12-08
---

# 1003 · Launch polish: window colour, earlier first render, chunk preload

- **Report:** [LA. Launch and first screen](../../docs/reports/2026-12-07-ui-responsiveness.md#la-launch-and-first-screen)
- **Depends on:** none
- **Blocks:** [2002](2002-startup-surface.md) (shared files)
- **Parallel with:** 1001, 1002, 1004, 1005, 2007
- **Size:** S
- **Area:** `apps/desktop/electron`, `apps/web/src/lib`. Read [`docs/architecture/renderer-security.md`](../../docs/architecture/renderer-security.md) before touching the window or the startup document.

## Goal

Three waits come off the path to the first React render: the unpainted window,
the model catalogue read, and the renderer chunk that starts loading only
after two round trips.

## Findings covered

| ID | What | Where | Evidence | Payoff |
| --- | --- | --- | --- | --- |
| LA-3 | The main window is created with no `backgroundColor`; the splash windows set one. That this shows as a white flash is inferred from Electron's documented default. | `apps/desktop/electron/window.ts:139-157`; `apps/desktop/electron/toolchain-bootstrap-window.ts:127`, `:229`; `apps/web/src/index.css:173` | re-checked | Low–Medium |
| LA-4 | `startApp` awaits `get_agent_model_catalog_cache` for up to 2 s before `render()`. The stores have bundled fallbacks and a late answer still fills them. The snapshot read is not awaited and is dropped if it has not settled when services start; today the catalogue wait is what gives it time. | `apps/web/src/lib/app-startup.ts:39-75`; `apps/web/src/renderer-entry.tsx:68-74`; `apps/web/src/lib/node-snapshots.ts:748-751`, `:776-780` | re-checked (the await); traced (the snapshot coupling) | Medium |
| LA-5 | The startup document awaits `connections.list`, then awaits a `get_config` whose result it discards, and only then imports the renderer entry. | `apps/web/src/lib/desktop-startup.ts:58`, `:75-77`; `apps/web/src/lib/renderer-bootstrap.ts:72-77` | re-checked | Medium |

## Work

- [x] Re-open each cited site on the current tree and record drift in Notes.
- [x] **Baseline.** Run `apps/desktop/scripts/measure-launch.ts` on a throwaway `dev:test` profile, five warm and five cold, and record first window shown and workspace mounted.
- [x] **LA-3.** Set the main window's `backgroundColor` to the app background.
- [x] **LA-4.** List every reader of the model catalogue stores and confirm none runs in the first render. Then render once the local snapshot read has settled (with a short budget, so a slow read cannot hold the window) and let the catalogue read continue behind it.
- [x] **LA-4.** Make the snapshot read's result usable whenever it settles before services start, without depending on another wait to give it time.
- [x] **LA-5.** Establish whether anything depends on the awaited `get_config` (a side effect in the backend, or proof that commands work). If nothing does, remove the await; if it is the readiness proof, keep the call and stop awaiting its body.
- [x] **LA-5.** Emit `modulepreload` links for the renderer entry's closure so it is fetched and compiled during the round trips. Look up Vite's current `build.modulePreload` documentation first. The entry must not be evaluated early.
- [x] Measure again and record both figures.

## Tests

- [x] The main window's options carry the background colour.
- [x] `startApp` calls `render()` without waiting for the catalogue read, and a late catalogue answer still fills the stores.
- [x] A snapshot read that settles before services start is applied; one that settles after is dropped as today.
- [x] A model picker opened before the catalogue arrives shows the bundled fallback and updates when the catalogue lands.
- [x] The built `index.html` carries preload links for the renderer entry's chunks and no inline script.
- [x] The desktop startup tests (failure screen, `starting` retry, `backend-unavailable`) still pass.

## Invariants to keep

- `apps/web/src/main.tsx` stays independent of `App` and its stores until the preload is ready (its own comment at `:11-12`). Preloading fetches and compiles; it does not run.
- The renderer never reads a gateway token before the backend has written it (efficiency item 3005's ordering).
- No inline script in `index.html`; every window stays `sandbox: true`.
- A model picker never offers a stale default as if it were current.
- Measure on a throwaway `dev:test` profile only.

## Decisions

1. **LA-4, what the first render waits for.**
   - The local snapshot read, with a short budget (recommended): the shell paints with real rows, and the snapshot is no longer lost to a race.
   - Nothing: fastest first render. Con: the shell can paint empty and then fill, which is a visible change.
   - The catalogue, as today: no risk to pickers. Con: up to 2 s before the first render.
2. **LA-5, the `get_config` call.**
   - Remove the await if nothing depends on it (recommended).
   - Keep it as the readiness proof but do not block the import on it.

## Done when

- [x] The launch figures are recorded before and after. The expected change is in time to the first React render; record it whichever way it goes.
- [x] ~~`mise run test:agent:electron` passes.~~ 2026-12-07: the suite ran with three failures, none from this change (see Notes, "Electron suite"); the startup specs it covers pass on the branch.

## Validation

`mise run format:check`, `mise run lint`, `mise run typecheck` (web and
desktop), the owning tests through `mise run test:files`,
`mise run test:agent:electron` because the main process and the startup
document change, and `mise run test:browser`. Review preparation runs
`mise run test`.

## Needs live evidence or user approval

- That the window no longer flashes at launch needs a native window a person
  looks at. The item records the option being set and a headless capture.

## Notes

### 2026-12-07, build pipeline (branch `launch-polish-f518d1c398a3-r1`)

**Drift.** Every cited site was re-opened on `main` at `8c206a56f` and matched
the report: `window.ts:139-157` (no `backgroundColor`),
`toolchain-bootstrap-window.ts:127` and `:229`, `index.css:173`
(`--color-background: #0e1014`), `app-startup.ts:39-75`,
`renderer-entry.tsx:68-74`, `node-snapshots.ts:748-751` and `:776-780`,
`desktop-startup.ts:58` and `:75-77`, `renderer-bootstrap.ts:72-77`. The
"traced" snapshot coupling is confirmed: the primed read went through
`readNodeSnapshot`'s 1 s budget, which turned a late answer into `null`, and
nothing but the catalogue wait gave it time before the services started.

**LA-3.** `createMainWindow` sets `backgroundColor: MAIN_WINDOW_BACKGROUND_COLOR`
(`#0e1014`); a test reads `index.css` so the two cannot drift. Headless
capture (Electron `capturePage` of an unstyled document, `show: false`):
without the option the page is white, with it the app background
(`output/visual-previews/la3-window-{before,after}.png`, not committed). That
the real window no longer flashes still needs a person to look (see below).

**LA-4, readers.** Readers of `agentModelCatalogStore`: the launchers through
`useProjectModelCatalog` (subscribed, and they re-read the cache when opened),
`CreateEnvironmentDialog`, `FeaturesView` and `ClaudeTmuxChatTab` (subscribed;
the tmux tab re-resolves its pending model when the live catalogue arrives),
`DesignWorkspaceDialog` (reads at the user's action), and `AgentNativeTab`'s
speed catalogue, which read the store once per tab with `getState()`. All of
them are in on-demand modules and none runs in the first render. The native
tab's read was the one that could keep a fallback answer, so it now
subscribes to the six host-wide lists (`useShallow`).

**LA-4, change (Decision 1: the snapshot read, with a budget).** `startApp`
starts the catalogue read first, then renders once `ready` (the snapshot
prime) settles or `FIRST_RENDER_READY_BUDGET_MS` (300 ms) passes; the seed
still starts after the render, once the read settles or its 2 s bound
passes. `primeCommandScopeSnapshot` now returns a promise that resolves when
the read settles and reads the store directly, with no budget of its own, so
an answer that lands before the services start is always used; one that
lands after is still dropped (`hydrateCommandScopeFromSnapshot` unchanged).

**LA-5, `get_config` (Decision 2).** Finding: it is the Local backend's
readiness proof. Its answer is discarded and the command has no side effect
the startup relies on, but the desktop startup tests ("a hung backend
expires", "retries a transient rejected request", "keeps a confirmed backend
failure") depend on it to show the failure screen when the backend binds but
cannot answer commands. So the second option was taken: the call stays and
still decides `ready` or `backend-unavailable`, but the renderer entry starts
loading (`onReachable` → `prepare`) as soon as the connection list answers,
while `get_config` is pending. Retries keep using preload IPC. Local error
listeners are installed before preparation. Once the startup check allows
mounting, `start` enables backend diagnostics uploads, reuses the prepared
load, and reports an import failure once.

**LA-5, preload.** Vite 8.3's `build.modulePreload` (docs checked through
Context7) adds `modulepreload` only for the HTML entry's own imports and,
through `resolveDependencies`, per dynamic import at its call site; neither
covers a dynamic import's closure in the HTML. `vite-plugin-renderer-preload.ts`
(`transformIndexHtml`, `order: "post"`, build only) adds a link for the
`renderer-entry` chunk and every chunk it imports statically, skipping files
the document already references. A local `vite build` produced 130 links,
the CSP `<meta>` first and no inline script. `modulepreload` fetches and
compiles; the entry still runs only when `main.tsx` imports it.

**Measurements.** `apps/desktop/scripts/measure-launch.ts`, profile
`ui-perf-1003`, `--headless --agent-platforms claude` (the script adds
`--no-host-seed --no-agent-credentials`), five runs each, medians in ms:

| Set | First window shown | Window loaded | Workspace mounted | Loaded → mounted | Backend ready line |
| --- | --- | --- | --- | --- | --- |
| Baseline, cold | 670 | 1326 | 2495 | 1167 | 1258 |
| Baseline, warm | 770 | 1205 | 2437 | 1070 | 1112 |
| After, cold | 1017 | 2050 | 4170 | 2105 | 1951 |
| After, warm | 795 | 1654 | 3332 | 1664 | 1570 |
| A/B base, cold | 729 | 1707 | 3124 | 1478 | 1626 |
| A/B change, cold | 707 | 1683 | 3264 | 1536 | 1598 |
| A/B base, warm | 814 | 1572 | 3074 | 1504 | 1498 |
| A/B change, warm | 720 | 1351 | 2777 | 1426 | 1285 |

The "after" sets ran while the host's load average rose from about 10 to 27
(other sessions), and every stage slowed with them, the backend's own start
included, so they are not comparable with the baseline. The A/B rows were
taken back to back under the same load (base sources checked out from
`8c206a56f`, then the change). The renderer's own step, window loaded to
workspace mounted, moved +58 ms cold and −78 ms warm: no change beyond
noise. Two reasons are visible: `dev:test` serves the renderer from the
Vite dev server, so the preload links (a production build's) do not exist
there; and a throwaway profile's catalogue cache read answers in well under
the old 2 s bound, so the wait removed was short. The expected gains are in
a packaged build (preload during the round trips) and on a node whose
catalogue read is slow; neither was measured here.

**Electron suite.** `mise run test:agent:electron` on this branch (macOS
27.2, load average 20-30): 76 passed, 3 failed, 11 skipped, 6 did not run.
- `local-gateway-transport-electron.spec.ts:996` (gateway transport): the
  worktree had no `apps/backend/dist` or `apps/web/dist`. After building both
  (the web build carries the new preload links), it passed alone.
- `service-preview-electron.spec.ts:2243` (HMR): known open flake case 1303;
  passed alone. Recorded as a recurrence in that case.
- `relayed-events-electron.spec.ts:132`: the leaf terminal's `LEAF-SECOND`
  never arrives, then cleanup throws `ENOTEMPTY`. It fails the same way alone
  on the base commit `8c206a56f` (2 of 3 runs), so it is not this change;
  filed on the Kanban board.
- The startup specs alone (`electron-main`, `startup-handoff-electron`,
  `renderer-log-boundary-electron`) passed.

