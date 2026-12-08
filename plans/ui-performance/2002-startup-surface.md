---
id: 2002
title: "Startup surface: non-blocking checks and a static frame"
phase: 2
plan: "LA-1, LA-2"
status: done
depends_on: [1001, 1003]
blocked_by: ""
owner: "build pipeline"
branch: "ui-performance-startup-c9c40530f180-r1"
pr: "#2702"
updated: 2026-12-08
---

# 2002 · Startup surface: non-blocking checks and a static frame

- **Report:** [LA. Launch and first screen](../../docs/reports/2026-12-07-ui-responsiveness.md#la-launch-and-first-screen)
- **Depends on:** [1001](1001-lazy-first-open.md), [1003](1003-launch-polish.md) (shared files)
- **Blocks:** [3003](3003-startup-shape.md)
- **Parallel with:** 2001, 2003, 2005, 2007
- **Size:** M
- **Area:** `apps/web/src/App.tsx`, `apps/web/index.html`, `apps/web/src/lib/desktop-startup.ts`, `apps/desktop/electron` (the permission probe result). Read [`docs/architecture/renderer-security.md`](../../docs/architecture/renderer-security.md) first.

## Goal

At every launch the sidebar is readable and clickable in the first React
frame, and the window shows the app's frame from its first paint. A check
blocks the window only when the user has a decision to make.

## Findings covered

| ID | What | Where | Evidence | Payoff |
| --- | --- | --- | --- | --- |
| LA-1 | From the first render until `check_docker` answers, a `fixed inset-0` overlay covers the window. `check_docker` runs `docker info` with a 10 s timeout and no cache. On macOS the Docker check waits for the renderer to repeat the file-access probe the main process already ran, behind its own opaque full-screen state. A third overlay can follow for the CLI check. | `apps/web/src/App.tsx:268-273`, `:478-515`, `:530-540`, `:556-563`, `:583`, `:926-929`, `:1000-1026`, `:1192-1205`, `:1208-1215`; `apps/backend/src/core/commands/registry-docker.ts:146-161`, `:195-199`; `apps/desktop/electron/main.ts:409-414`, `:1559-1587`, `:1622`; `apps/desktop/electron/ipc.ts:570`; `apps/web/src/components/layout/WorkspaceContent.tsx:205` | re-checked (overlays, `check_docker`); traced (main-process probe) | High |
| LA-2 | `index.html` is an empty `#root`, so nothing is drawn until JavaScript runs. The desktop then shows a text-only starting screen, twice; the browser client shows nothing between sign-in and the shell. | `apps/web/index.html:11-13`; `apps/web/src/lib/desktop-startup.ts:97-123`, `:132-142`, `:153-172`; `packages/protocol/src/renderer-content-security-policy.ts:19-21` | re-checked (`index.html`); traced (the rest) | Medium |

## Work

- [x] Re-open each cited site on the current tree and record drift in Notes.
- [x] **Baseline.** With `apps/desktop/scripts/measure-launch.ts` on a throwaway `dev:test` profile, record first window shown and first React render over five warm and five cold launches.
- [ ] Record a verified sidebar click on the original desktop baseline. The saved browser baseline used hit-testing.
- [x] **LA-1, permissions.** Hand the main process's probe result to the renderer so that, when every permission is granted, the renderer does not repeat the walk before starting its other checks. Keep "Check again".
- [x] **LA-1, Docker.** Replace the "Checking Docker availability…" overlay with a small status in the title bar or sidebar footer. Keep the Docker-not-available dialog for a `false` answer.
- [x] **LA-1, unknown state.** Make every action that needs Docker treat `null` (not yet known) as "not yet", with a short message, as it already treats `false`: starting a container (`WorkspaceContent.tsx:205`), creating a container environment, and anything else found by searching for `dockerAvailable`.
- [x] **LA-1, CLI tools.** Replace the "Checking CLI tools installation…" overlay with the same status; keep the not-installed onboarding for a tool that is missing.
- [x] **LA-1, remote window.** A remote window's "Connecting to …" message uses the same overlay today. Give it the same non-blocking status, with the sidebar showing the snapshot.
- [x] **LA-2.** Put a static frame in `index.html` with inline CSS only: title bar, sidebar column and main area in the real sizes and colours, with a muted "Starting…" line. React replaces it on mount.
- [x] **LA-2.** Make the `[DesktopStartup] mounted` marker ignore the static frame, so it still fires only for a mounted app, and make the failure screen replace the frame.
- [x] Measure again and record all three figures.

## Tests

- [x] With Docker's answer pending, the sidebar is rendered and receives pointer events; no `fixed inset-0` loading overlay is in the tree.
- [x] With Docker's answer pending, starting a container is refused with the "not yet" message and starts nothing.
- [x] A `false` Docker answer still opens the Docker-not-available dialog; a missing CLI still opens its onboarding.
- [x] A missing macOS permission still blocks the window with the existing panel.
- [x] With every permission granted, the renderer runs no second probe before its Docker check.
- [x] The environment sync that follows the Docker answer runs in the same order as today.
- [x] The built `index.html` contains the frame and no inline script; the `mounted` marker does not fire for the frame alone.
- [x] A backend that fails to start still shows the failure screen.

## Invariants to keep

- Invariant 16: nothing reports ready before it is. The status says "checking" until the answer arrives; the window never implies Docker is available.
- `isContainerRunning` is still not gated on Docker availability (the comment at `WorkspaceContent.tsx:388-397` explains why); the daemon state gates actions only.
- Invariant 15: the Docker poll and probe keep their explicit stop.
- No inline script in `index.html`; the Content Security Policy is unchanged.
- The permission gate still appears before any step that would trigger a macOS privacy prompt mid-work.
- Visual change: before and after images of launch at each stage (frame, checking status, Docker unavailable, permission missing), desktop and narrow viewport.

## Decisions

1. **What may still block the window at launch.** This needs the maintainer's sign-off because it changes what a user can do before Docker has answered.
   - Only states that need a decision: a missing permission, Docker not installed or not running, a CLI not installed (recommended). Checks in progress show a status and gate the actions that need them.
   - Keep the Docker overlay but make it transparent to the sidebar: smaller change. Con: the main area is still blocked for no decision.
   - As today: every check blocks.
2. **Where the status lives.**
   - The title bar, beside the system usage meters (recommended): always visible, already a status area.
   - The sidebar footer: closer to the environments it affects. Con: hidden when the sidebar is collapsed.
3. **The static frame's content.**
   - Frame and a "Starting…" line (recommended): stable from first paint and cannot go stale.
   - A fuller skeleton with fake rows: looks more complete. Con: it can differ from the snapshot that replaces it, which adds a shift.

## Done when

- [x] On a profile whose Docker answer is delayed, the sidebar is clickable at the first React frame, recorded before and after.
- [x] The launch images are in the pull request.
- [ ] `mise run test:agent:electron` passes. Not met: 75 passed and 4 failed on 2026-12-08; see Notes for each failure.

## Validation

`mise run format:check`, `mise run lint`, `mise run typecheck` (web, desktop,
backend if the probe hand-off touches it), the owning tests through
`mise run test:files`, `mise run test:agent:electron`, and
`mise run test:browser`. Follow the frontend-to-browser cycle on an isolated
`dev:test` profile with `--fixture`, including a reload and the browser
client. Review preparation runs `mise run test`.

## Needs live evidence or user approval

- Decision 1 is the maintainer's. Taken on 2026-12-08: only states that need
  a decision block.
- The macOS file-access prompt path with a permission actually missing, and
  launch on the real install, are the user's to check: macOS privacy prompts
  and the production install are not agent work.

## Notes

### 2026-12-08, build pipeline (branch `ui-performance-startup-c9c40530f180-r1`)

**Decisions taken.** The maintainer chose the recommended option of each
decision in the ticket: (1) only decision states block the window (a missing
macOS permission, Docker not installed or not running, a CLI not installed);
(2) the status sits in the title bar, beside the usage meters; (3) the frame
plus a muted "Starting…" line.

**Drift.** Re-opened on `main` at `f30dc91ae` (after 1001 and 1003 merged).
The App.tsx sites had moved: the permission/connection blocker is at
`App.tsx:1001-1026`, the Docker overlay at `:1195-1205` and the CLI overlay at
`:1209-1215`. Two things the report did not list: the permission blocker also
covered an unresolved connection scope with "Starting Orkestrator...", and
`desktop-startup.ts:119-128` drew its own "Starting Orkestrator…" text screen
into `#root`. `WorkspaceContent.tsx:207` refused only `dockerAvailable ===
false`. `check_docker` is still `docker info` with a 10 s timeout
(`registry-docker.ts:161`). The main-process probe is `main.ts:409-414`, served
on `orkestrator:permissions:macos-status` (`ipc.ts:570`). `index.html:12` was
an empty `#root`.

**What changed.**

- *Permissions.* `createMacOsPermissionSource` wraps the serialized probe.
  The first Local workspace can take the launch walk's fully granted result
  once, within ten minutes. Later Local windows and "Check again" run a fresh
  walk. Progress appears in the title bar and permission-dependent host actions
  wait until it resolves. A missing permission or probe error opens the
  existing decision panel.
- *Startup checks.* `TitleBarStartupStatus` (`role="status"`) names connection,
  macOS file access, Docker and CLI progress beside the usage meters and in the
  phone header. The Docker-not-available dialog and CLI onboarding still handle
  decisions.
- *Docker status.* Container starts, creates, forks and builds use the shared
  readiness messages for a pending check, failed check or confirmed outage.
  Create and build defaults preserve the container selection while waiting.
  The preview's environment-start action uses the Docker state of its own node.
  Running containers keep their recorded state until Docker is known to be down.
- *Static frame.* `index.html` carries a title bar, sidebar column and main
  area in inline CSS (mobile-first, with a `min-width: 768px` query, so the
  minified CSS contains no "<"), using the app's colours and the
  37 px title bar, with a muted "Starting…". React's first commit replaces it.
  `showStartupScreen` keeps the frame instead of drawing its own text screen,
  the failure screen still replaces it, and `onFirstRootCommit` ignores
  mutations while the frame is still in `#root`, so the `mounted` marker fires
  only for the app.
- The environment sync after the Docker answer is unchanged
  (`check_docker` then `sync`, pinned by an App test).

**Measurements.** Throwaway profiles only, fake/no credentials,
`ORKESTRATOR_HOST_REACHABILITY_CHECK=off`; Docker on this host answered within
the window in every run.

Desktop (`apps/desktop/scripts/measure-launch.ts`, profile `ui-perf-2002`,
`--headless --agent-platforms claude`, five runs each, medians in ms from
launch):

| Mode | Build | First window shown | Backend ready | First window loaded | App mounted (first React render) |
| --- | --- | --- | --- | --- | --- |
| warm | before | 936 | 1814 | 1883 | 3825 |
| warm | after | 631 | 1248 | 1312 | 2563 |
| cold | before | 966 | 2051 | 2142 | 4073 |
| cold | after | 410 | 1127 | 1188 | 2439 |

`measure-launch.ts` records workspace mount. The desktop figures in this
table are mount timings. The browser figures below used hit-testing to measure
when the sidebar would accept a click. The host's load
average was about 25 during the before runs and about 15 during the after
runs, and the backend's own start (which this item does not touch) was also
faster. The figure this item owns is loaded→mounted, which fell from about
1940 ms to about 1250 ms in both modes; one before-warm run (3423/8958) was an
outlier and is excluded by the median.

**Desktop sidebar interaction after review fixes.** On the credential-free
`startup-review-2002-dc8f4b` fixture profile, Playwright attached to the real
headless Electron renderer over loopback. It clicked the sidebar's **Add
project** button on each launch and waited for the menu or dialog to appear.
Where startup decision dialogs were present, the run dismissed them first.
The cold runs reset profile storage and kept the installed toolchain.

| Mode | Verified sidebar opens | Median from workspace navigation | Range |
| --- | ---: | ---: | ---: |
| warm | 5 | 2051 ms | 1971–2526 ms |
| cold | 5 | 2235 ms | 1940–3320 ms |

The measurements include test-driver and decision-dismissal time. The original
desktop baseline has mount timings only, so there is no comparable desktop
click timing from before the startup-surface change.

Browser client (profile `ui-perf-2002-browser`, Playwright Chromium at
1440×900, ms since navigation, medians of five; "sidebar clickable" is when
`elementFromPoint` at the sidebar's centre hits the sidebar, ignoring the
profile's "Claude Code is not logged in" decision dialog, which covers both
builds):

| Mode | Build | First contentful paint | First React render | Sidebar clickable |
| --- | --- | --- | --- | --- |
| warm | before | 360 | 512 | 900 |
| warm | after | 60 | 313 | 313 |
| cold | before | 1000 | 1121 | 1545 |
| cold | after | 16 | 562 | 562 |

With `check_docker` held for 20 s (a Playwright route delay), the before build
kept the blurred "Checking Docker availability..." overlay over the whole
window for the full 20 s; the after build showed the usable sidebar with
"Checking Docker…" in the title bar (images below).

In the review-fix profile `startup-review-browser-dc8f4b`, Playwright opened
the real sidebar's **New environment** dialog at 1440 × 900 and 390 × 900
while the first Docker reply was held. In both viewports, submitting showed
the pending notice and sent no create request. The container default stayed
selected when the probe returned available. The authenticated browser smoke
also passed through a local environment start and a reload during backend work.

**Evidence.** Images (not committed; attached to the pull request), each at
1440×900 and 390×844, before and after: `first-paint`, `docker-checking`,
`docker-unavailable`, `permission-missing`, in
`output/visual-previews/ui2002/`. The permission state was faked onto the
browser client's desktop API, so it shows the panel, not a real macOS prompt.
At the phone width the real UI leaves a thin strip of the drawer that the
frame does not draw; cosmetic only.

**Electron suite.** `mise run test:agent:electron` (one worker, this Mac,
shared host): 75 passed, 4 failed, 11 skipped, 6 did not run, 10.6 min. The
two startup specs this item edits (`startup-handoff-electron.spec.ts`,
`startup-recovery-electron.spec.ts`) passed, 7 of 7, also on their own. The
four failures, each rerun alone:

- `local-gateway-transport-electron.spec.ts`: the precondition
  `apps/backend/dist/main.js is missing`. After building the backend and web,
  3 of 3 passed.
- `terminal-input-resume-electron.spec.ts`: the stand-in startup dialog's
  dismiss click waited 60 s; passed alone. Recorded as a recurrence of flake
  [1320](../../docs/tests/flaky-tests/electron-and-desktop/1320-terminal-resume-environment-entry-startup.md),
  with the hypothesis that a real startup modal hid the button and that this
  item can move the spec's steps earlier against that modal.
- `service-preview-electron.spec.ts` "keeps HMR updates": `HMR v2 not
  applied in place`, failed alone too. Open case
  [1303](../../docs/tests/flaky-tests/previews-annotations-and-gateway/1303-vite-hmr-preview-fails-alone.md),
  which fails on `main` as well; recurrence recorded.
- `relayed-events-electron.spec.ts:132`: fails alone on this branch and on a
  clean `origin/main` worktree (`c9a58b95e`). The leaf's second terminal
  output never arrives (line 543); the cleanup's `ENOTEMPTY` hides that
  error. A Kanban ticket tracks it.

**Not done here.** The real macOS file-access prompt path with a permission
missing, and launch on the real install (see below). Remote windows were
covered by an App test and the status text, not by a second machine.
