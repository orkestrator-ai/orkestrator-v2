---
id: 3005
title: "First window while the backend starts"
phase: 3
plan: "D-4 (large part)"
status: done
depends_on: [3001]
blocked_by: ""
owner: "pipeline backend-startup-window-8a2f734e34bd"
branch: "backend-startup-window-8a2f734e34bd-r1"
pr: "opened by the build pipeline from backend-startup-window-8a2f734e34bd-r1"
updated: 2026-12-06
---

# 3005 · First window while the backend starts

- **Report:** [D. Desktop startup, toolchain, containers and CLI](../../docs/reports/2026-12-05-efficiency.md#d-desktop-startup-toolchain-containers-and-cli) (D-4)
- **Split from:** [3001](3001-launch-path.md), whose D-4 box said to give this part its own Phase 3 ID if it was taken on. 3001's measurement showed the backend wait is the largest part of launch.
- **Depends on:** [3001](3001-launch-path.md), for the launch timing marks and the measurement script.
- **Blocks:** nothing
- **Parallel with:** everything except other work on `apps/desktop/electron/main.ts` startup ordering
- **Size:** L
- **Area:** `apps/desktop/electron/main.ts`, `window.ts`, the renderer's startup path (`apps/web/src/main.tsx` and what it reads before mounting). Read [`docs/architecture/renderer-security.md`](../../docs/architecture/renderer-security.md) before touching windows or preloads.

## Goal

The first window is created while the Local backend starts, and shows its
connecting state until the backend is ready, so the user sees the app as soon
as Electron can draw it.

## Evidence

Measured by 3001 on a throwaway `dev:test` profile on 2026-12-06 (macOS,
mini), after 3001's changes, medians of five launches:

| Launch | First window shown | Backend spawned → connected | Window created → shown |
| --- | --- | --- | --- |
| Warm | 1113 ms | 686 ms (203 → 889) | 159 ms |
| Cold (interleaved, loaded host) | 2575 ms | 1894 ms (291 → 2185) | 268 ms |

About 60% of launch is the backend's own start (Bun start and module
evaluation is the largest single step, about 500 ms). The window's creation
and load (about 210 ms) runs only after it. Overlapping them would move the
first window to roughly 200 + 210 ms, with the workspace mounting when the
backend is ready.

## Work

- [x] Re-measure with 3001's script (`apps/desktop/scripts/measure-launch.ts`), five warm and five cold, and record the baseline.
- [x] List every read the renderer makes before it mounts the workspace, and what each does when the backend is not there yet.
- [x] Create the first window after the toolchain and permission steps, before or alongside the backend start, and show the connecting state until the connection initialises.
- [x] Keep the auth file and event stream ordering: the renderer must not read a gateway token before the backend has written it.
- [x] Measure again and record both the first-window time and the time to a mounted workspace.

## Tests

- [x] A window created before the backend is ready shows the connecting state and mounts the workspace once the connection initialises.
- [x] A backend that fails to start still shows the existing failure path in that window.
- [x] `mise run test:agent:electron` passes.

## Invariants to keep

- Every desktop window and view runs `sandbox: true`; preloads may require only `electron`.
- Invariant 16: the backend's ready line stays last; the window never treats a spawned backend as ready.
- Measure on a throwaway `dev:test` profile only.

## Decisions

1. **When to create the window.**
   - Alongside the backend spawn, with the renderer waiting on the connection (recommended): the largest gain, one window.
   - A lightweight placeholder window replaced by the real one: no renderer change. Con: a second window, and a visible swap.

   Taken: alongside the backend spawn, one window (see Notes).

## Done when

- [x] The first window is shown before the backend is ready, measured before and after, warm and cold.

## Needs live evidence or user approval

- Launch timings on the user's real install are theirs to take, as for 3001.

## Notes

### What changed

The first window is now created right after the partition sweeps, while the
Local backend starts; it is no longer created after the backend's ready line,
auth file, event stream and connection initialisation. Its first document is
the renderer loaded with the query `orkestrator-startup=pending`
(`apps/desktop/electron/startup-connection-gate.ts`). Main recognises that
document by its URL and answers its connection check with a coded
`[desktop-connection-starting]` error, so the renderer stays on its existing
"Starting Orkestrator… Connecting to your workspace…" screen. Once the
connections have initialised, main binds the window to its connection,
attaches its window context and loads the renderer again without the tag
(`apps/desktop/electron/startup-window.ts`). That document reads identity and
gateway through the preload, as every window's does, and mounts the
workspace. If startup fails, the gate answers `[desktop-connection-failed]`
and the renderer shows its existing "Orkestrator couldn't connect" screen at
once, under the existing startup-failure dialog, which now has a window to
attach to.

The launch timeline gained `first-window-bound` (the window was bound to its
connection) and `workspace-mounted` (the renderer's new `[DesktopStartup]
mounted` marker, from the first commit into `#root`). `complete` now waits for
the workspace as well as the first window's load and paint, so the launch total
covers the whole path.

### Reads before the workspace mounts

Every read the startup document makes, and what it does while the backend is
not there yet:

| Read | Where | Backend absent (startup document) |
| --- | --- | --- |
| `orkestrator:connections:list-sync` | preload, at document load | Main answers `null` (the handler now catches the gate's throw). The preload exposes no backend identity (`backendId`, `localInstallationId`). |
| `orkestrator:connections:gateway-sync` | preload, at document load | Main throws "The window is still connecting" for a startup document; the handler answers `null`, so no gateway, token or `localGatewayBaseUrl` is exposed. The IPC-only `window.orkestrator` API is still exposed. |
| Renderer log level | `applyRendererLogLevel`, localStorage | Local to the document; no backend needed. |
| Renderer debug report | `reportRendererDebugLogging`, IPC `set-renderer-debug` | Main only; no backend needed. |
| Connection check | `waitForDesktopConnection` → `connections.list` | Main throws `[desktop-connection-starting]`; the renderer keeps the connecting screen and restarts its 10 s deadline on each such answer. After a failure, `[desktop-connection-failed]` ends the wait at once on the failure screen. |
| `get_config` and everything after it | workspace mount | Never reached in the startup document: it runs only after `ready`, which only the untagged document reaches. Diagnostics, the command-scope snapshot and the catalogue hydrate start after `ready` too. |

### Auth file and event stream ordering

The window is bound only after `startLocal` has resolved (the backend printed
its ready line, its auth file was read and its event stream opened) and the
`ConnectionManager` has initialised. Only then does main load the untagged
document, the first one whose preload reads a gateway. The startup document
never receives a gateway or token, so the renderer cannot read a token before
the backend has written it. A spawned backend is never treated as ready: the
binding waits on the same `localStart` promise as before, which settles only
on the ready line.

### Measurements

All on mini (macOS), throwaway `dev:test` profiles `eff3005-base` (a
worktree at this branch's first commit, 938b62cf2, which adds only the
`workspace-mounted` mark to the base 643275169, so the baseline can measure
time to a mounted workspace) and `eff3005-after` (this branch), fake models
only, via
`bun apps/desktop/scripts/measure-launch.ts --profile <p> --runs <n> --mode <warm|cold> --label <l> -- --headless --agent-platforms claude`
with `ORKESTRATOR_HOST_REACHABILITY_CHECK=off`. Medians of five launches; times
in ms from process start.

Baseline, five warm and five cold in a row before any change (load average
about 9–12):

| Launch | Window created | First window shown | Backend connected | Workspace mounted | Spawned → connected |
| --- | --- | --- | --- | --- | --- |
| Warm | 1030 | 1210 | 973 | 2576 | 785 |
| Cold | 1154 | 1327 | 1089 | 2611 | 896 |

Before and after, interleaved one launch at a time (base, after, after, base,
…) so both saw the same host load (load average rose from about 9 to 29
during the run):

| Launch | First window shown, before → after | Workspace mounted, before → after | Spawned → connected, before → after | Connection initialised → mounted, before → after |
| --- | --- | --- | --- | --- |
| Warm | 1359 → 594 | 2707 → 2608 | 788 → 868 | 1581 → 1441 |
| Cold | 1722 → 741 | 3542 → 3555 | 1234 → 1357 | 2097 → 1893 |

In the after runs the window is created at a median 249 ms warm and 274 ms
cold, and is shown well before the backend connects (1143 ms warm, 1640 ms
cold). Five more warm and five more cold after launches in a row, taken on a
loaded host (load average about 25–29, so not comparable with the baseline
set above), give first window shown 692 / 718 ms and workspace mounted
3382 / 3466 ms.

So the first window appears about 0.8–1 s earlier. The time to a mounted
workspace barely moves: the backend's own start is 80–120 ms slower once the
window is created and loaded beside it, which uses up most of the time saved by
loading the renderer earlier. The workspace still mounts about 1.4–1.9 s after
the connection initialises: that is the second document's load plus the
workspace's own startup, a separate cost not in this item's scope.

The live log of an after launch shows the order:
- the startup document's `[DesktopStartup] checking`;
- `connection-initialised`, then `first-window-bound`;
- the workspace document's `checking`, `ready` and `mounted`.

Raw files: `output/launch-timings/` in this branch's worktree (git-ignored),
with the base runs under `output/launch-timings/base/`.

### Decisions

1. **One window, reloaded once bound (taken), against a placeholder window or
   a blocking IPC.**
   - Reloading the tagged document keeps one window and the existing
     connecting and failure screens, and leaves the preload untouched: its
     identity and gateway reads stay synchronous, one-time and per document,
     as `renderer-security.md` describes. The cost is a second document load
     after the bind (about 0.3–0.5 s of the connection-initialised → mounted
     step).
   - A placeholder window needs no renderer change, but shows a second window
     and a visible swap.
   - Making the preload's sync reads block until the backend is ready would
     freeze the renderer's main thread for the whole backend start, with no
     connecting screen.
2. **Recognise the startup document by a query tag, not by timing.** Main
   decides from the asking document's URL whether to answer "starting". A
   timing rule ("answer starting until bound") would let a startup document
   that asked just after the bind mount with the identity and gateway it never
   read. With the tag, only the untagged document can mount.
3. **`complete` waits for the mounted workspace.** 3001's `complete` fired on
   the first window's load and paint, which now happens before the backend is
   ready; leaving it would have made the launch total meaningless. The weekly
   toolchain check still starts on load and paint, as 3001 chose.

### Tests

- A window created before the backend is ready shows the connecting state and
  mounts once the connection initialises:
  - `apps/desktop/tests/startup-window.test.ts`: opens tagged and unbound,
    then binds, attaches and loads the workspace only when told; covers
    closing it while connecting, a failed bind, a quit during the bind, a
    partition chosen for another connection, and a failed workspace load;
  - `apps/web/src/lib/desktop-startup.test.ts`: keeps waiting past the
    deadline while main answers "starting", and emits the `mounted` marker;
  - `apps/desktop/tests/launch-timeline.test.ts` and
    `apps/desktop/tests/window.test.ts` cover the timeline marks and the
    first-load-only tag;
  - live, the log order above on `eff3005-after`.
- A backend that fails to start shows the existing failure path:
  - the gate answers `[desktop-connection-failed]` once `startApplication`'s
    catch calls `fail()`
    (`startup-window.test.ts`, "startup connection gate");
  - the renderer ends the wait at once on its failure screen
    (`desktop-startup.test.ts`, "ends the wait at once when main reports the
    connection failed");
  - the startup-failure dialog (`handleStartupFailure`) is unchanged and now
    has the open window as its parent.

  A live forced failure was not run: `dev:test` picks fresh ports on every
  start, so a port collision cannot be arranged reliably, and the ticket does
  not allow touching the real data directory.
- Screenshots of the two startup states, rendered from the real renderer
  bundle with a stand-in `window.orkestrator` answering "starting" and
  "failed", are in the PR.
- `mise run test:agent:electron`, at c3eb0a5ef, passed on beelink (Linux,
  2026-12-06): 86 passed, 6 skipped, 0 failed, 0 flaky, in 1416 s. It ran
  under `xvfb-run` with a private openbox and `dbus-run-session`, because on
  mini the Electron specs would open windows on the signed-in desktop.
- `mise run typecheck` fails on `main` in `cursor-bridge#typecheck` (protocol's
  `Promise.withResolvers` against that bridge's ES2022 `lib`). This branch
  does not touch either file, and the desktop, web, protocol and backend
  typechecks pass. A Kanban ticket tracks the failure.

### Branch name

The build pipeline created the branch as
`backend-startup-window-8a2f734e34bd-r1`, without the ID; the PR title carries
3005, as for 3001.

### Open for the user

Launch timings on the user's real install, warm and cold, before and after
(added to the manual-test checklist,
[7568](../../docs/todo/manual-test/7568-manual-test-checklist.md)).

## Work log

- 2026-12-06: baseline taken on `eff3005-base`.
- 2026-12-06: added the `workspace-mounted` timeline mark and the
  renderer's `mounted` marker.
- 2026-12-06: created the first window alongside the backend start, with
  the tagged startup document and the startup gate.
- 2026-12-06: measured interleaved before and after, and in rows of five.
- 2026-12-06: captured screenshots of the starting and failed states; ran
  the focused tests, format, lint and typecheck, and
  `mise run test:agent:electron` on beelink.
