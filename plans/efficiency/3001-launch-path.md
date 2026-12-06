---
id: 3001
title: "Desktop launch path"
phase: 3
plan: "D-2, D-3, D-4, D-9, D-10"
status: done
depends_on: []
blocked_by: ""
owner: "pipeline launch-path-b01dddf990d3"
branch: "launch-path-b01dddf990d3-r1"
pr: "opened by the build pipeline from launch-path-b01dddf990d3-r1"
updated: 2026-12-06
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

- [x] Re-open each cited site on the current tree and record drift in Notes.
- [x] **Measure first.** Add content-free timing marks along the chain (main evaluated, toolchain ready, permissions settled, backend spawned, backend ready line, connection initialised, first window created, first window shown) and a way to read them from a `dev:test` profile: a log line through `createLogger`, or a field in the status manifest. Record five cold and five warm launches of a throwaway profile. This is the required baseline; every later box is judged against it.
- [x] **D-2.** Start the login shell with an asynchronous spawn at the same point, and await it just before the first step that spawns a PATH-dependent child. Keep the timeout and the agent-tool variable handling.
- [x] **D-3.** Start the permission probe alongside the toolchain check; create the splash window only if the probe has not settled within a short delay or a permission is missing.
- [x] **D-9, double pass.** Make one `ensure` call cover the required and support artifacts, keeping today's behaviour that a failing support tool (`gh`) does not block launch. See Decisions.
- [x] **D-9, weekly full check.** Run the periodic full hash after the first window is up (or in a maintenance task), not before the backend starts. The stamp-based check stays on the launch path.
- [x] **D-10.** Attach the scope to the connection that is already established and do not dial it a second time.
- [x] **D-4, small part.** Run the unused `get_config` (or remove it if nothing reads its result) and the partition sweeps concurrently with connection setup.
- [ ] ~~**D-4, large part.** Only if the measurement shows the backend wait dominates: load the renderer shell while the backend starts, with the shell showing its connecting state. See Decisions. Give this its own ID in Phase 3 if it is taken on.~~ Moved to [3005](3005-window-during-backend-start.md) on 2026-12-06: the measurement shows the backend wait is the largest part of launch, and this box asks for its own ID when it is taken on (see Notes).

## Tests

- [x] `fixPath` resolves the same PATH asynchronously as it did synchronously, on the existing fix-path tests, and no PATH-dependent child is spawned before it settles.
- [x] A slow or failing login shell (stubbed) delays only the PATH-dependent step, and the timeout still applies.
- [x] With all permissions granted and a fast probe, no splash window is created; with a missing permission the splash appears as before.
- [x] One `ensure` call activates the combined bin directory; a failing support artifact still lets launch continue and is logged.
- [x] The weekly full check runs after the startup window loads and paints. A corrupted toolchain is withdrawn from the live activation and repaired during a later startup.
- [x] The last-active remote connection is dialled once.
- [x] `mise run test:agent:electron` passes.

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

- [x] Launch timings exist and are recorded before and after, cold and warm, on a throwaway profile.
- [x] The login shell, the granted-permissions splash, the second toolchain pass and the second remote dial are off the path to the first window.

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

### Drift (2026-12-06, against `main` at `cd59fada5`)

Every cited site was where the report put it: `fixPath` at
`apps/backend/src/main.ts:95` and its `execFileSync` at `fix-path.ts:43`; the
splash at `main.ts:1467`, the toolchain check at `:1434`, `get_config` at
`:1571` and the first `createWindow` at `:1610`;
`createBootstrapHtmlWindow` at `toolchain-bootstrap-window.ts:216`; the probe
at `macos-permissions.ts:128` and its gate at `:236`; the two `ensure` calls
at `toolchain-startup.ts:126`; `FULL_CHECK_INTERVAL_MS` at
`file-stamps.ts:38`; `ensurePinnedToolchains` at `manager.ts:1653` (the
report's `:1691`–`:1866` sites are inside it); the remote dial in
`connection-manager.ts` `initialize` (`:275`) and again in
`activateForScope` (`:1390`–`:1398`) through `bind` (`:1255`), with
`CONNECTION_TIMEOUT_MS` at `:140`; the window constructor at `window.ts:92`.
`get_config`'s result was read by nothing, so it was removed rather than run
concurrently.

`packages/cli/bin/orkestrator-launcher.js:209`, cited under D-9, is the
published CLI's launcher running `toolchain install` before it starts a
backend. It is not on the desktop's path to its first window and was left as
it is; it already makes one call for the set it needs.

### How launch is measured

The marks are `desktop.launch` log lines (Decision 3, recommended): one
`mark` per stage with `atMs` since the main process started and `stepMs`
since the previous mark, each backend startup phase marked as its stdout line
arrives, and one `complete` line once the first window has loaded and shown.
`docs/architecture/logging.md` ("Desktop launch timings") describes them.
`apps/desktop/scripts/measure-launch.ts` starts a throwaway `dev:test`
profile repeatedly and writes per-stage medians;
`apps/desktop/scripts/measure-toolchain-check.ts` times the desktop's launch
toolchain check directly on a stopped profile's toolchains. That second
script exists because `dev:test`'s launcher runs its own toolchain check
before Electron, which absorbs a due weekly check, so a launch measurement
cannot show D-9's weekly cost.

All runs: macOS on mini, profile flags `--headless --no-agent-credentials
--no-host-seed --agent-platforms claude`, `ORKESTRATOR_HOST_REACHABILITY_CHECK=off`.
Cold resets the profile (keeping toolchains) before each launch.

### Results

**Sequential sets** (five launches each; baseline is commit `78b15689f`,
marks only; after is `8ddb2cfdb`). Medians, ms:

| Stage | Baseline warm | After warm | Baseline cold |
| --- | --- | --- | --- |
| toolchain-ready (step) | 241 (85) | 199 (45) | 257 (81) |
| backend.process (step) | 850 (585) | 719 (516) | 981 (702) |
| backend-ready-line | 1015 | 886 | 1162 |
| partitions-swept (step) | 1039 (6) | 903 (0) | 1189 (3) |
| first-window-shown | 1273 | 1113 | 1428 |

The after cold set ran while other sessions' test suites pushed the host's
load average to 27; every stage slowed, including backend phases this item
does not touch (`backend.recovery` 90 → 419 ms), so it is not comparable and
was replaced by the interleaved run below. Its raw output is kept with the
others under `output/launch-3001/`.

**Interleaved A/B** (2026-12-06, five pairs per mode, base and after
alternated in each pair from two checkouts with their own profiles, so both
saw the same load; load averages 5–32). Medians, ms:

| Stage | Base warm | After warm | Base cold | After cold |
| --- | --- | --- | --- | --- |
| main-evaluated | 368 | 288 | 205 | 195 |
| toolchain-ready (step) | 500 (31) | 382 (29) | 300 (26) | 274 (11) |
| backend-spawned | 510 | 392 | 308 | 291 |
| backend.process (step) | 1690 (1255) | 1570 (1205) | 1710 (1437) | 1664 (1373) |
| backend-ready-line | 2096 | 2061 | 2211 | 2180 |
| connection-initialised | 2138 | 2088 | 2252 | 2226 |
| partitions-swept (step) | 2173 (21) | 2088 (0) | 2258 (7) | 2226 (0) |
| first-window-created | 2284 | 2165 | 2328 | 2307 |
| first-window-shown | 2574 | 2408 | 2573 | 2575 |

Under that load single launches ranged from 1.0 to 4.5 s, so the
end-to-end difference (−166 ms warm, +2 ms cold) is inside the noise. The
stages this item changed show it consistently: the toolchain step (one pass
instead of two) and the partition sweep (now 0 ms on the path, run during
backend start). This profile's login shell answered in 11–88 ms
(`loginShellMs`), so D-2 saves little here; its gain is on a user whose
shell profile is slow, up to the 5 s timeout, which only their install
shows (7568).

**Weekly full toolchain check** (`measure-toolchain-check.ts`, claude + gh,
three runs each, median):

| Launch check | Baseline | After |
| --- | --- | --- |
| Stamps current | 2 ms | 8 ms |
| Full check due | 186 ms | 11 ms |

On the week's due launch the full hash (about 175 ms here, more on a larger
toolchain set) now runs after the first window
(`desktop.launch` `toolchain.full-check-ready`). The audit fences failed tools
in the current activation and leaves repair to startup. The stamp check stays
on the launch path. The values above are the original implementation's
measurements, taken before the review fixes.

**Not measurable on `dev:test`:** D-3, because an agent-test profile skips
the macOS permission probe (its splash path is covered by
`apps/desktop/tests/macos-permission-gate.test.ts`), and D-10, because a
profile has no remote machine (covered by the new
`connection-manager.test.ts` case, which fails on the old code). Both go to
the user's checks in 7568.

### Backend wait and D-4

In the original measurements, backend spawn → Local client setup was 686 of 1113 ms (warm, quiet) and about 1.7 of
2.4 s under load: the largest part of launch, and most of it is Bun starting
and evaluating the backend (`backend.process`). Decision 2 recommends the
large part only when the backend wait dominates, and the box asks for its own
ID, so it moved to [3005](3005-window-during-backend-start.md).

### Decisions taken

- D-9 double pass: one `ensure` call with support artifacts optional inside
  it (Decision 1, recommended). `ensurePinnedToolchains` gained
  `optionalArtifacts` and `onOptionalFailure`: an optional artifact that
  fails to install, refresh, verify or activate is left out of the activation and
  reported; a required one still rejects.
- D-9 weekly: `deferPeriodicFullCheck` makes the launch check trust current
  stamps when only the weekly interval is due (a missing stamp file or a
  future `fullCheckAt` still forces a full check), and reports the deferral;
  the desktop runs `runPeriodicToolchainFullCheck` after the startup window
  loads and paints, with cancellation on quit. A failure fences the invalid
  tool in the live activation and leaves repair and verification due.
- D-3: the probe starts before the toolchain check; the splash is created
  only when the probe has not settled within 300 ms or reports a missing
  permission. The backend still waits for the probe.
- D-2: the login shell is spawned asynchronously in its own process group at
  startup. It overlaps ownership and lease setup, then settles before SSH-agent
  discovery can invoke PATH-dependent helpers. Timeout or startup cancellation
  terminates the owned shell group.
- Timing marks: log lines (Decision 3, recommended); no manifest change.
- Nothing in this item needed maintainer or user sign-off.

### Open for the user

The two checks only the user's install can answer are in
[7568](../../docs/todo/manual-test/7568-manual-test-checklist.md)
(Cross-cutting): launch timings on the real install, and the macOS privacy
prompt path.

## Work log

- 2026-12-06: Re-opened every cited site (no drift). Added the
  `desktop.launch` marks, the backend phase marks, `loginShellMs`, and the
  two measurement scripts (`78b15689f`); took the baseline.
- 2026-12-06: D-2, D-3, D-4 small part, D-9 (one pass; weekly check after
  the window) and D-10 (`8ddb2cfdb`), with their tests.
- 2026-12-06: Measured after, sequentially and as an interleaved A/B; moved
  D-4's large part to 3005; added the user's checks to 7568.
- 2026-12-06: `mise run test:agent:electron` on beelink under Xvfb with
  openbox and a private D-Bus session (1280x800): 86 passed, 6 skipped, 0
  failed.
