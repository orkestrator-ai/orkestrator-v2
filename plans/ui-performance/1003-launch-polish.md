---
id: 1003
title: "Launch polish: window colour, earlier first render, chunk preload"
phase: 1
plan: "LA-3, LA-4, LA-5"
status: not-started
depends_on: []
blocked_by: ""
owner: ""
branch: ""
pr: ""
updated: 2026-12-07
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

- [ ] Re-open each cited site on the current tree and record drift in Notes.
- [ ] **Baseline.** Run `apps/desktop/scripts/measure-launch.ts` on a throwaway `dev:test` profile, five warm and five cold, and record first window shown and workspace mounted.
- [ ] **LA-3.** Set the main window's `backgroundColor` to the app background.
- [ ] **LA-4.** List every reader of the model catalogue stores and confirm none runs in the first render. Then render once the local snapshot read has settled (with a short budget, so a slow read cannot hold the window) and let the catalogue read continue behind it.
- [ ] **LA-4.** Make the snapshot read's result usable whenever it settles before services start, without depending on another wait to give it time.
- [ ] **LA-5.** Establish whether anything depends on the awaited `get_config` (a side effect in the backend, or proof that commands work). If nothing does, remove the await; if it is the readiness proof, keep the call and stop awaiting its body.
- [ ] **LA-5.** Emit `modulepreload` links for the renderer entry's closure so it is fetched and compiled during the round trips. Look up Vite's current `build.modulePreload` documentation first. The entry must not be evaluated early.
- [ ] Measure again and record both figures.

## Tests

- [ ] The main window's options carry the background colour.
- [ ] `startApp` calls `render()` without waiting for the catalogue read, and a late catalogue answer still fills the stores.
- [ ] A snapshot read that settles before services start is applied; one that settles after is dropped as today.
- [ ] A model picker opened before the catalogue arrives shows the bundled fallback and updates when the catalogue lands.
- [ ] The built `index.html` carries preload links for the renderer entry's chunks and no inline script.
- [ ] The desktop startup tests (failure screen, `starting` retry, `backend-unavailable`) still pass.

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

- [ ] The launch figures are recorded before and after. The expected change is in time to the first React render; record it whichever way it goes.
- [ ] `mise run test:agent:electron` passes.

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

None yet.
