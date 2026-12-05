---
id: 3001
title: "Desktop launch path"
phase: 3
plan: "D-2, D-3, D-4, D-9, D-10"
status: not-started
depends_on: []
blocked_by: ""
owner: ""
branch: ""
pr: ""
updated: 2026-12-05
---

# 3001 · Desktop launch path

- **Report:** [D. Desktop startup, toolchain, containers and CLI](../../docs/reports/2026-12-05-efficiency.md#d-desktop-startup-toolchain-containers-and-cli) (D-2, D-3, D-4, D-9, D-10)
- **Depends on:** none. [1001](1001-backend-event-loop-stalls.md) removes two awaited scans from the same chain (L-3, D-5); this item is independent of it but measures after it if it has merged.
- **Blocks:** nothing
- **Parallel with:** everything
- **Size:** M for the small steps; L if the window is overlapped with backend start
- **Area:** `apps/desktop/electron`, `apps/backend/src/main.ts`, `packages/toolchain`. Read [`docs/architecture/renderer-security.md`](../../docs/architecture/renderer-security.md) before touching windows or preloads.

## Goal

The time from launching the app to the first window is measured, and the
steps that do not have to finish before that window are taken off the path.

The launch sequence today, all in series: Electron main evaluation → agent
platform selection → toolchain check (two passes) → macOS permission splash
and probe → backend spawn → inside the backend: login shell, storage open, a
long series of awaited `init()` steps, gateway listen → auth file and event
stream → connection initialise (a remote dial if the last connection was
remote) → an unused `get_config` → partition sweeps → first window.

No instrument measures this today. That is the first box.

## Findings covered

| ID | What | Where | Evidence | Impact |
| --- | --- | --- | --- | --- |
| D-2 | Every backend start blocks on a synchronous interactive login shell (`execFileSync(shell, ["-ilc", …])`, 5 s timeout) before options are parsed. | `apps/backend/src/main.ts:95`; `apps/backend/src/core/fix-path.ts:32`, `:39-57` | re-checked | Medium (depends on the user's shell profile) |
| D-3 | On macOS every launch builds and loads a splash window, then probes ten directories one by one, before spawning the backend, even when every permission is granted. | `apps/desktop/electron/main.ts:1461-1476`; `toolchain-bootstrap-window.ts:216-255`; `apps/desktop/electron/macos-permissions.ts:79-81`, `:128-188`, `:236-251` | traced | Medium–Low |
| D-4 | The first window is not created until the whole serial chain has finished. | `apps/desktop/electron/main.ts:1434` → `:1610`; `window.ts:92`, `:123` | traced | Medium (perceived launch time) |
| D-9 | The toolchain check runs two full `ensure` passes per launch (required agents, then the combined set), and once a week hashes every installed byte on the main thread before the backend may start. | `apps/desktop/electron/toolchain-startup.ts:126-141`; `packages/toolchain/src/manager.ts:1035-1055`, `:1691`, `:1727`, `:1732`, `:1856`, `:1866`; `packages/toolchain/src/file-stamps.ts:38`, `:41-45`, `:208-212`; `packages/cli/bin/orkestrator-launcher.js:209` | re-checked | Low normally, Medium weekly |
| D-10 | When the last active connection was a remote machine, it is dialled twice before the first window, up to the 10 s hello timeout when it is down. | `apps/desktop/electron/connection-manager.ts:140`, `:280-287`, `:1392-1398`; `connection-route-selection.ts:101-111` | traced | Low–Medium |

## Work

- [ ] Re-open each cited site on the current tree and record drift in Notes.
- [ ] **Measure first.** Add content-free timing marks along the chain (main evaluated, toolchain ready, permissions settled, backend spawned, backend ready line, connection initialised, first window created, first window shown) and a way to read them from a `dev:test` profile: a log line through `createLogger`, or a field in the status manifest. Record five cold and five warm launches of a throwaway profile. This is the required baseline; every later box is judged against it.
- [ ] **D-2.** Start the login shell with an asynchronous spawn at the same point, and await it just before the first step that spawns a PATH-dependent child. Keep the timeout and the agent-tool variable handling.
- [ ] **D-3.** Start the permission probe alongside the toolchain check; create the splash window only if the probe has not settled within a short delay or a permission is missing.
- [ ] **D-9, double pass.** Make one `ensure` call cover the required and support artifacts, keeping today's behaviour that a failing support tool (`gh`) does not block launch. See Decisions.
- [ ] **D-9, weekly full check.** Run the periodic full hash after the first window is up (or in a maintenance task), not before the backend starts. The stamp-based check stays on the launch path.
- [ ] **D-10.** Attach the scope to the connection that is already established and do not dial it a second time.
- [ ] **D-4, small part.** Run the unused `get_config` (or remove it if nothing reads its result) and the partition sweeps concurrently with connection setup.
- [ ] **D-4, large part.** Only if the measurement shows the backend wait dominates: load the renderer shell while the backend starts, with the shell showing its connecting state. See Decisions. Give this its own ID in Phase 3 if it is taken on.

## Tests

- [ ] `fixPath` resolves the same PATH asynchronously as it did synchronously, on the existing fix-path tests, and no PATH-dependent child is spawned before it settles.
- [ ] A slow or failing login shell (stubbed) delays only the PATH-dependent step, and the timeout still applies.
- [ ] With all permissions granted and a fast probe, no splash window is created; with a missing permission the splash appears as before.
- [ ] One `ensure` call activates the combined bin directory; a failing support artifact still lets launch continue and is logged.
- [ ] The weekly full check still runs, after the window, and a corrupted toolchain file is still detected and repaired on that run.
- [ ] The last-active remote connection is dialled once.
- [ ] `mise run test:agent:electron` passes.

## Invariants to keep

- A process announces that it is ready only once it can handle everything that may follow (invariant 16): install signal handlers, register listeners and bind ports first, then print the ready line. Reordering launch steps must not move the ready line ahead of anything it promises.
- PATH is final before the first child that depends on it; the agent-tool variables are dropped first.
- Toolchain integrity: a file that fails verification is never executed. Deferring the full hash must not defer the stamp check.
- Every desktop window and view runs `sandbox: true`; preloads may require only `electron`.
- Never run against the real data directory or bind ports 34121 or 34122: measure on a throwaway `dev:test` profile.
- Timing marks are content-free: no paths, tokens or command lines.
- An unattended profile (`dev:test`) must fail, not wait on a dialog.

## Decisions

1. **D-9, one `ensure` or two.**
   - One call for the combined set, with support artifacts marked optional inside it (recommended): one verification pass. Con: needs an "optional artifact" notion in `ensure`.
   - Keep two calls but let the second reuse the first's verification result: no API change. Con: still two passes over the activation logic.
2. **D-4, overlap the window with backend start.**
   - Measure first and do only the small part unless the backend wait dominates (recommended): the large part changes what the renderer can assume at first paint.
   - Show the window at once with a connecting state: best perceived launch. Con: every startup read in the renderer must tolerate a backend that is not there yet, and the auth file is not written until the backend is ready.
3. **Where the timing marks go.**
   - Log lines through `createLogger` in a dedicated area (recommended): no contract change, readable from the profile's `logDir`.
   - A field in the status manifest: easy to read from scripts. Con: a manifest schema change.

## Done when

- [ ] Launch timings exist and are recorded before and after, cold and warm, on a throwaway profile.
- [ ] The login shell, the granted-permissions splash, the second toolchain pass and the second remote dial are off the path to the first window.

## Validation

`mise run format:check`, `mise run lint`, `mise run typecheck` (desktop and
backend), the owning tests through `mise run test:files`, and
`mise run test:agent:electron` on a disposable display. Review preparation
runs `mise run test`. The splash is a visible state: if its behaviour
changes, show it as an image in the transcript.

## Needs live evidence or user approval

- Launch timings on the user's real install, with their shell profile and their toolchain directory, are theirs to take; the marks make that a matter of reading a log.
- The macOS privacy prompt path (a permission not yet granted) needs a person to answer the prompt.
- A signed and notarised build's launch is outside what a `dev:test` profile shows.

## Notes

## Work log
