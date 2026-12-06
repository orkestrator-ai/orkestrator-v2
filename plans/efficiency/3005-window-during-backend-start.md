---
id: 3005
title: "First window while the backend starts"
phase: 3
plan: "D-4 (large part)"
status: in-progress
depends_on: [3001]
blocked_by: ""
owner: "pipeline backend-startup-window-8a2f734e34bd"
branch: "backend-startup-window-8a2f734e34bd-r1"
pr: ""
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
- [x] `mise run test:agent:electron` passes on the repaired code, commit `75d18abb7`. The earlier macOS failure at `b60b7a1cd` remains recorded below.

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
Local backend starts. Its first document is
the renderer loaded with the query `orkestrator-startup=pending`
(`apps/desktop/electron/startup-connection-gate.ts`). Main recognises that
document by its URL and answers its connection check with
`startupState: "starting"`, so the renderer stays on its existing
"Starting Orkestrator… Connecting to your workspace…" screen. Once the
connections have initialised, main binds the window to its connection,
attaches its window context and loads the renderer again without the tag
(`apps/desktop/electron/startup-window.ts`). That document reads identity and
gateway through the preload, as every window's does, and mounts the
workspace. If a reload supersedes startup's navigation, Electron retries
the intended document once. Closing the window during its first load follows
the normal last-window policy. If startup fails while the tagged document is
open, the gate answers `startupState: "failed"` and the renderer shows its
existing "Orkestrator couldn’t connect" screen. Main waits for that screen's
marker for up to one second before running the startup-failure reporter.

The launch timeline gained `first-window-bound` (the window was bound to its
connection) and `workspace-mounted` (the renderer's new `[DesktopStartup]
mounted` marker, from the first commit into `#root`). `complete` now waits for
the workspace as well as the first window's load and paint, so the launch total
covers the whole path.

### Reads before the workspace mounts

Both documents apply the renderer log level from local storage and report
the debug setting to main. These operations need no backend.

| Read | Tagged startup document | Untagged workspace document before first commit |
| --- | --- | --- |
| Preload sync connection list and gateway snapshot | Both return `null`. The IPC-only API is available without backend identity, gateway or token. | Reads the bound connection's identity and the available gateway. Unavailable Local has no usable gateway, so desktop IPC stays available for recovery. |
| `connections.list` | `startupState: "starting"` resets the ten-second deadline. `"failed"` shows the failure screen immediately. A silent main process still times out. | Reads the current binding and availability from main. Ordinary IPC failures retry serially within the existing deadline. |
| `get_config` in `waitForDesktopConnection` | Skipped. | Required only when Local is selected and advertised available. A failed read retries serially, starting again with the connection list. A hung request times out. If the new list reports Local unavailable, the renderer can mount in degraded mode. |
| Startup diagnostics | Collects renderer errors locally. | Starts best-effort error and adapter-usage uploads once the connection check succeeds. These uploads run in the background and never gate the first commit. |
| Command-scope snapshot in `startRenderer` | Skipped. | Starts a local snapshot read for the proven or remembered node. It needs no live backend and resolves to no snapshot on a failed read or a one-second timeout. The normal workspace hydration path can still run. |
| `get_agent_model_catalog_cache` in `startApp` | Skipped. | Asks the command node for its saved catalogue and waits up to two seconds before rendering. A missing, failed or slow cache leaves the bundled fallbacks available. Catalogue seeding runs after render. |

### Auth file and event stream ordering

For Local, binding follows the ready line, the authentication-file read,
the event-listener start and connection-manager initialisation. The stream's
first successful response can arrive later. The `backend-connected` timing
mark records that response when it arrives. If the child exits before handoff,
startup handles the failed Local connection through the existing failure or
saved-remotes path. The tagged document receives no gateway or credentials.
The untagged document reads the gateway only after main has bound the window.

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
    closing it during the initial load, a failed bind, a quit during the
    bind, a partition chosen for another connection, a failed workspace load
    and a reload that aborts the workspace navigation;
  - `apps/web/src/lib/desktop-startup.test.ts`: keeps waiting past the
    deadline while main answers "starting", and emits the `mounted` marker;
  - `apps/desktop/tests/launch-timeline.test.ts` and
    `apps/desktop/tests/window.test.ts` cover the timeline marks and the
    first-load-only tag;
  - live, the log order above on `eff3005-after`.
- A backend that fails to start shows the existing failure path:
  - the gate answers `startupState: "failed"` once `startApplication` calls
    `fail()`, and the renderer ends the wait on its failure screen.
  - `e2e/agent-testing/startup-handoff-electron.spec.ts` uses real Electron,
    preload IPC and the Vite renderer on a disposable profile. It makes the
    backend child fail before readiness and exit after readiness while the
    tagged load is pending. Both cases require the failure screen before quit.
- The 2026-12-06 macOS suite for `b60b7a1cd` recorded 77 passed, 2 failed,
  11 skipped and 2 did not run. The relayed-events launch aborted during the
  workspace handoff. The seeded service-preview restart returned generation 4
  when the spec expected a newer generation. The package left that failure
  undetermined.
- The 2026-12-06 macOS rerun for `75d18abb7` passed with 83 passed,
  11 skipped and 0 failed, including both specs that failed at `b60b7a1cd`.
  The relayed-events spec and the two startup-handoff cases also passed three
  times each in a targeted run. Playwright reports for the reruns are under
  `output/agent-testing/eff3005-review-full-final/electron/` and
  `output/agent-testing/eff3005-review-repro/electron/`.
- `mise run test:agent:electron`, at c3eb0a5ef, passed on beelink (Linux,
  2026-12-06): 86 passed, 6 skipped, 0 failed, 0 flaky, in 1416 s. It ran
  under `xvfb-run` with a private openbox and `dbus-run-session`, because on
  mini the Electron specs would open windows on the signed-in desktop.
- `mise run typecheck` fails on `main` in `cursor-bridge#typecheck` (protocol's
  `Promise.withResolvers` against that bridge's ES2022 `lib`). This branch
  does not touch either file, and the desktop, web, protocol and backend
  typechecks pass. A Kanban ticket tracks the failure.

### Branch name

The pipeline owns `backend-startup-window-8a2f734e34bd-r1`, which lacks the
item ID required by the efficiency board. The delivery branch is
`efficiency-3005-backend-startup-window`. The pipeline still records its
original branch for this run. The item stays in progress until the PR's
source branch and title have been verified.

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
