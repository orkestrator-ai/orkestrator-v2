# `dev:test` opens its Electron window on the Linux desktop

## Task analysis

Analysed 2026-11-01 against `main` at `93b99bfba`. Acted on 2026-11-03 against
`main` at `4d9ff8690`, on 2026-11-06 against `main` at `c1724ab74` (task 1's
macOS half, tasks 2 and 3, on Mac A, Apple M5 Pro, 18 cores), and on 2026-11-11
against `main` at `498b68766` (task 1's Linux re-check and the CI real-display
run, on Linux host C, x64, 12 cores), and on 2026-11-13 against `main` at
`17d28238c` (task 4's agent checks on Mac A; 5460 task 3's Linux run moved into
task 1 when 5460 was retired; the same day's review repairs moved its
covered-window decision to 7568), and on 2026-11-15 against `main` at
`47110af03` (task 1's real-display run of the whole Electron suite on the
Mac B (a MacBook Pro, Apple M5 Max, 18 cores), at the user's
request; the suite itself ran at `a8b89f154`), and on 2026-11-28 against `main`
at `a8e5ea708` (task 1's Linux real-display run of the whole Electron suite on
Linux host A, x64, 16 cores, under Xvfb with openbox, once the user had
installed a disposable display there), and on 2026-12-02 against `main` at
`1d7dbe8fa` (task 1's terminal resume case on a small screen, fixed in the spec
and re-run on Linux host A), and on 2026-12-06 against `main` at `5124c9a58`
(task 1's terminal resume case re-run on macOS on Mac A with its window hidden).

### Tasks

1. **A headless mode for agent-test Electron**: an agent run of `dev:test` on a Linux desktop puts a window on the user's live session. Status: open. The Linux real-display run of the whole Electron suite was done on Linux host A on 2026-11-28 under Xvfb with openbox: 81 passed, 6 skipped, 1 failed. A covered window paused its polls under Xvfb with openbox. The decision in 7568 remains conditional on a covered window reporting `visible` in the Windows run or the first scheduled CI runs under Xvfb without a window manager. On Linux host A, `terminal-input-resume-electron.spec.ts` failed at 1280x800 under Xvfb with and without openbox, and passed at 1920x1200 with openbox. Fixed 2026-12-02 in the spec (the user chose to fix the test): it now fits its window to the screen and picks a resize the window's minimum cannot undo, and it passed 13 of 13 runs at 1280x800 and 8 of 8 at 1920x1200 on Linux host A (Current state, "Terminal resume on a small screen"). Re-run on macOS on 2026-12-06 on Mac A with its window hidden: 10 of 10 passed at `a16fe76cc`. The first ten runs (9 of 10) hit flake 1320, a spec race with a startup dialog, which was reproduced and fixed (Current state, "Terminal resume on macOS"). Implementation done 2026-11-03; macOS qualified 2026-11-06; Linux re-checked on current `main` and the CI real-display run repaired 2026-11-11; the Windows check moved to [7568](../manual-test/7568-manual-test-checklist.md) on 2026-11-10; the macOS real-display run of the whole suite done on Mac B on 2026-11-15 (hidden, minimised and covered windows all pause there; one spec defect fixed, the rest filed by 8300 (retired 2026-11-17) as flakes 9938 to 9942 and 9949 and a named focus-loss failure).
2. **Home terminal on a host without systemd OSC context**: qualify the repaired exact-line assertion outside Linux host A. Moved from 4741 (deleted 2026-11-06). Status: done (2026-11-06, passed on macOS).
3. **Audit other terminal snapshot line comparisons**: check for the same OSC-sensitive assertion elsewhere. Moved from 4741 (deleted 2026-11-06). Status: done (2026-11-06; every whole-line comparison already used visible text, so no spec changed).
4. **Keep agent-test Electron off the macOS desktop**: on macOS `--headless` changed nothing, so every agent's profile opened a window (and a detached DevTools window) on the user's desktop. Status: done (2026-11-13: the browser smoke and the native-dialog checks passed on macOS with the window kept hidden; implementation done 2026-11-06; the checks that need a person watching the Mac's screen are in [7568](../manual-test/7568-manual-test-checklist.md) since 2026-11-11).

### 1. A headless mode for agent-test Electron

**Problem.** `dev:test` spawned Electron with the caller's environment (`apps/desktop/scripts/dev/lifecycle.ts`, the `electron` spawn). On a Linux host with `DISPLAY` or `WAYLAND_DISPLAY` set, an agent's disposable profile opened a real window on the user's desktop, took focus and could receive the user's keystrokes. Several concurrent builds did this at once on a shared workstation. Found on 2026-11-01 while running [0048](../transcripts-and-observation/0048-recurring-work-qualification.md) tasks 3 and 4 on a Linux workstation (Hyprland, Wayland).

**Context.** The browser suites drive the gateway with their own headless Chromium; they need Electron only to own the backend and announce readiness. `chromiumSwitchesForRuntime` (`apps/desktop/electron/runtime-profile.ts`) adds switches per flavour but none for headless.

**Investigation.** 0048's run used a workaround outside the repository: `ELECTRON_OVERRIDE_DIST_PATH` pointing at a directory whose `electron` script unsets `DISPLAY` and `WAYLAND_DISPLAY` and execs the real binary with `--ozone-platform=headless`, plus `env -u DISPLAY -u WAYLAND_DISPLAY` around `mise run dev:test`. Electron 45 started, reported ready, and served both browser specs; no window appeared. By 2026-11-03 two opt-ins had landed separately: `--headless-electron` (to-do 0022) and `ORKESTRATOR_AGENT_TEST_HEADLESS_ELECTRON=1` (to-do 0036, retired). Neither was a default, they used different switches, and the flag was an error on macOS and Windows.

On 2026-11-11 the implementation was still in place on `main` at `498b68766`
and still behaved as recorded (Current state, "Linux re-check"). What remained
was the Electron specs under a real display. CI's native-menu workflow is the
only place they run under one (Xvfb on Linux, the real desktop on Windows), and
it had failed `electron-cleanup.spec.ts` five times out of five on Linux and
Windows since the Playwright 1.65.0 bump (#2107). That was a test-fixture
problem, fixed here (Assumptions and decisions). The full
`mise run test:agent:electron` under a disposable display needs a host with
Xvfb, which no agent host has and which is the user's decision
([7568](../manual-test/7568-manual-test-checklist.md), 2181 task 1 Linux display host;
until 2026-11-15 filed under 6303 task 2, now retired).

That run also answers what 5460 (retired 2026-11-13) left for Linux: whether
a real Electron window there reports `hidden`, so the renderer's polls pause,
when it is hidden, minimised or covered. The suite's
`window-visibility-polls-electron.spec.ts` checks this; its desktop case runs
on Linux whenever the suite has a display. On macOS it passed on 2026-11-13
(Current state), and on 2026-11-13 on Linux under Xvfb with openbox in a
throwaway container, where a covered window also reported `hidden` (Current
state). Whether Chromium sees a covered window on Linux depends on the display
server and window manager, so the spec records a covered Linux window's state
rather than asserting it and the fleet host's run still counts. Read the
`desktop-window-polls` attachment for the `covered` step and record it in
Current state. If the window stayed `visible`, choosing between an occlusion
relay and accepting it is the user's decision, on
[7568](../manual-test/7568-manual-test-checklist.md) ("2181 task 1: what to do
about a covered Linux window that stays visible"); an agent then applies the
choice here.

On 2026-11-15 the whole suite ran under a real display on macOS, on the
Mac B, at the user's request (Current state, "Real-display run
on Mac B"). The desktop case of `window-visibility-polls-electron.spec.ts` ran
there for the first time on a Mac: hidden, minimised and covered windows all
reported `hidden` and read nothing, and the window read again once back. The
one spec defect the run found is fixed; the failures that passed alone are
flake cases 9938 to 9942 and 9949, and the keyboard annotation case that
depends on the desktop's focus now names a lost window focus in its failure
(both from to-do 8300, retired 2026-11-17). Since 2026-11-15 CI
also runs the whole suite weekly on Linux under `xvfb-run`
(`electron-qualification.yml`, 0031 task 8), so the Linux run this task waits
on can come from that job's first runs, read in 7568 under 0031 task 8, as
well as from the fleet display host (7568: 2181 task 1 Linux display host). That job's Xvfb has no window
manager, so its desktop case cannot minimise the window (the spec records
`not-minimised`), but it still records the covered state.

On 2026-11-28 the fleet display host came first. The user installed a
disposable display on Linux host A (Xvfb, xauth, xdotool, ImageMagick and
openbox) and keeps it, and the whole suite ran there under Xvfb with openbox
(Current state, "Real-display run on Linux host A"). The desktop case of
`window-visibility-polls-electron.spec.ts` gave the same answer as the
2026-11-13 container run and as macOS: hidden, minimised and covered windows
all reported `hidden` and read nothing. Only one case failed:
`terminal-input-resume-electron.spec.ts` timed out at the native resize.
On Linux host A it failed again at 1280x800 under Xvfb with openbox and without
a window manager, and passed at 1920x1200 with openbox. That failure was fixed
in the spec on 2026-12-02 (Current state, "Terminal resume on a small
screen").

**Decisions.**

- **How should an agent-test profile avoid the desktop?**
  - **A `dev:test --headless` flag (default on when no TTY or when `ORKESTRATOR_AGENT_TEST_HEADLESS=1`) that clears the display variables and adds `--ozone-platform=headless` on Linux (recommended; implemented).**
    - Pros: explicit and testable; the one-shot isolated runners can always pass it.
    - Cons: Electron-window specs still need a display (Xvfb or a nested compositor), so the flag must stay off for them.
  - **Document the wrapper workaround.**
    - Pros: no code.
    - Cons: every agent has to rediscover it, and a missed step opens the window anyway.

### 2. Home terminal on a host without systemd OSC context

**Problem.** The repaired Home terminal assertion has only run on Linux host A,
whose login shell loads `/etc/profile.d/80-systemd-osc-context.sh`.

**Context.** Retired 4741's Needs verification explicitly owed a host without
that script. Its Linux host A pass does not establish this second host path.

**Investigation.** On such a host, start a unique `dev:test --fixture` profile,
confirm the login shell does not load that systemd script, and run the
`project Home retains background work and unread attention beneath the board`
case in `e2e/agent-testing/browser-gateway.spec.ts` through the logged runner.
Confirm the background operation completes while away from Home, the exact
visible output line is found, and attention survives returning and reloading.
Record host/shell, commit and result without terminal contents; stop and reset
the profile afterwards.

**Decisions.** Use another host (recommended): preserves the real login-shell
path, but requires that host. Disabling Linux host A's profile script is easier
but does not qualify a different host.

### 3. Audit other terminal snapshot line comparisons

**Problem.** Other specs may compare complete raw terminal snapshot lines and
fail when the host shell emits OSC sequences; 4741 did not audit them.

**Context.** `get_terminal_output_snapshot` includes control sequences. Matching
text anywhere is insufficient because the echoed command can contain the marker.

**Investigation.** Search the specs for `get_terminal_output_snapshot` and follow
each whole-line comparison. Record which already use `visibleText` or equivalent,
and which need a code-allowed repair. Keep exact-line assertions after stripping
control sequences, then run each affected owner on an OSC-emitting host and the
task 2 host. Do not change shell startup to hide the issue.

**Decisions.** Audit callers and use the established visible-text helper
(recommended): retains completion semantics, but needs an owner-by-owner check.
Substring matching costs less but can pass on the echoed command.

### 4. Keep agent-test Electron off the macOS desktop

**Problem.** Task 1 left macOS alone ("no shared desktop problem to solve").
In practice the user works on the Mac while agents run builds and QA there, and
each `dev:test` profile opened an Electron window plus a detached DevTools
window on that desktop, taking focus from whatever the user was doing.

**Context.** macOS has no headless Ozone platform, so task 1's switches do not
apply. The browser suites reach the app through `browserUrl`, not the Electron
window, so the window has no test value in these runs. Every window factory in
`main.ts` takes its `BrowserWindow` constructor as a parameter.

**Investigation.** On macOS the launcher now sets
`ORKESTRATOR_AGENT_TEST_HIDDEN_WINDOWS=1` whenever Linux would go headless.
Main honours it only for an agent-test profile on macOS
(`hiddenWindowsForRuntime`): it sets the `accessory` activation policy before
`ready`, passes a constructor that builds every window with `show: false`,
`paintWhenInitiallyHidden` and no background throttling
(`hidden-windows.ts`), and skips the development DevTools window. The paths
that call `show()`/`focus()` on an existing window are user-driven (Window
menu, Dock activation, notification click, second launch), and an accessory app
has neither a Dock icon nor a menu bar; dialog attention already does nothing
for agent-test.

The live check is the procedure in
[`agent-testing.md`](../../development/agent-testing.md#live-macos-hidden-profile-qualification).
Its steps 1, 2 and 5 are observations of the Mac's screen (focus staying put,
no Dock icon even for a moment, no window, and the `--no-headless` window
appearing); those are on [7568](../manual-test/7568-manual-test-checklist.md)
since 2026-11-11. Steps 3 (`mise run test:agent:browser` against a hidden
profile) and 4 (an instrumented disposable Electron run that triggers each
native dialog source and checks the `hidden-cancelled` events) are agent work
that needs a Mac; this Linux host cannot run them.

On 2026-11-13 both ran on Mac A and passed (Current state, "macOS
hidden profile"). Step 4 is now `hidden-dialogs-electron.spec.ts` in the
Electron suite, so it reruns with every `mise run test:agent:electron` on a
Mac.

**Decisions.**

- **How should a macOS profile stay off the desktop?**
  - **Hidden windows plus the `accessory` activation policy, from the existing `--headless` decision (recommended; implemented).**
    - Pros: no new flag; the same inputs decide on both platforms; the renderer still runs, so the profile behaves as on Linux.
    - Cons: windows exist, only unseen; hidden-mode native dialogs must be cancelled because macOS sheets surface even hidden parents. The shared dialog router now enforces this before parent lookup or host creation.
  - **Offscreen rendering (`webPreferences.offscreen`).**
    - Pros: no native window at all.
    - Cons: changes how the renderer paints and how `WebContentsView` previews attach; far more surface than the runs need.
  - **Leave it and document the window.**
    - Pros: no code.
    - Cons: the reported problem stays.

## Assumptions and decisions

### Task 1: hide the terminal resume window on macOS (2026-12-06)

The ticket asked for the spec to run "with the window hidden as the runner
does by default". The runner hides windows by default for `dev:test`
profiles on macOS, but this spec launches its own Electron, and it did not
hide its window. Running it unchanged would have put ten windows and Dock
icons on the Mac's desktop, which the ticket's standing constraints rule out.

- **Set `ORKESTRATOR_AGENT_TEST_HIDDEN_WINDOWS=1` in the spec's launch on macOS, and check window and Dock visibility after the initial title loads (implemented).**
  - Pros: the same mechanism `dev:test` and six other Electron specs use;
    the window keeps its native size and paints (`paintWhenInitiallyHidden`,
    no background throttling), so the native resize and the terminal grid
    change are still real. The startup assertion catches a window or Dock
    icon that is visible when the initial title has loaded.
  - Cons: the macOS run no longer covers a shown window. The 2026-11-15
    whole-suite run on Mac B's real display covered that case.
- **Set the variable from the shell.**
  - Pros: no spec change.
  - Cons: does not work: `scrubProfileEnvironment` drops it as a
    parent-profile variable.

### Task 1: fix flake 1320 in `openEnvironment` rather than record it (2026-12-06)

One of the first ten runs failed with flake 1320's symptom. The trace
showed the cause, and a stand-in modal reproduced it on demand, so the fix
went into the spec. `openEnvironment` now retries the expand click until
the entry shows, within the same 60 s.

- **Retry the expand until the environment entry is visible (implemented).**
  - Pros: survives a dialog that opens at any point; the button is named
    `Expand` only while the project is collapsed, so a retry cannot collapse
    it; the 60 s budget and every assertion are unchanged.
  - Cons: about 50 other call sites under `e2e/` keep the one-shot
    pattern; a Kanban ticket tracks them.
- **Wait for the startup dialogs to settle before opening the environment.**
  - Pros: removes the race at its source.
  - Cons: there is no signal that no dialog will open later, so the wait
    would be a sleep.

### Task 1: the Linux run on Linux host A, and its display (2026-11-28)

The run followed agent-testing.md's command and added three things. A
1280x800x24 screen, as the coordinator's brief asked. openbox, so that the
desktop case could minimise its window. And `dbus-run-session`, because an
agent shell on the signed-in Hyprland session inherits the desktop's session
bus, and a notification or portal request sent there would appear on the
real desktop. `DISPLAY`, `XDG_SESSION_TYPE` and `HYPRLAND_INSTANCE_SIGNATURE`
were cleared along with the two Wayland variables, so the only display
named in the run's environment was the one `xvfb-run` created.
`ORKESTRATOR_NATIVE_MENU_INPUT=1` was set, as in CI, because the Xvfb
display was isolated. The failure artifacts that `test:logged` wrote to an
`orkestrator-test-run.*` directory were not read; the brief put those
directories off limits. The evidence came from the run's
`output/agent-testing/<run>/electron/results.json`, the failure screenshots
and the attachments.

### Task 1: fit the terminal resume case's window to the screen (2026-12-02)

The user chose the first option below: fix the spec. Before its native
resize, `terminal-input-resume-electron.spec.ts` now fits the window to its
display's work area on a real display (`screen.getDisplayMatching(...)
.workArea`), never below the window's minimum, and leaves a window that
already fits alone. It then asks for a size from `nativeResizeTarget`
(`e2e/agent-testing/native-window-resize.ts`): shrink by 240x80 DIPs as
before when the window has room above its 800x600 minimum. It prefers
a smaller move within the work area when a full-size move will not fit,
and grows past the work area only when there is too little room to change
the terminal grid. The spec checks that the native window changes size
and that the terminal's rows or columns change in a new
`local_terminal_resize` command for the same session. It runs that check
while input is fenced and again after Resume, and records both attempts
as `native-resize` annotations. It still verifies that the fenced `Y`
never reaches the editor and that Resume preserves the PTY.
Headless Ozone keeps its fixed 1280x860 start.

- **Fit and choose the target from the window's real geometry (implemented).**
  - Pros: works on any screen and any display scale; a no-op where the
    window already fits and has room to shrink by the full step, which is
    the previous behaviour.
  - Cons: on a screen smaller than the window's minimum the resize grows the
    window past the screen edge.
- **Lower the window's minimum size from the spec.**
  - Pros: the window could always fit on screen.
  - Cons: drives the app's layout below the size it supports, which the
    ticket ruled out as changing app window sizing.
- **Force `--force-device-scale-factor=1` in the spec.**
  - Pros: removes the inherited scale.
  - Cons: fixes only the scaled case; a small unscaled screen (Arch's
    `xvfb-run` default is 640x480) would still put the window at its minimum.

### Task 1: the terminal resume case on a 1280x800 screen (2026-11-28)

On Linux host A, `terminal-input-resume-electron.spec.ts` timed out at its
native resize on a 1280x800 Xvfb screen with openbox and without a window
manager. It passed at 1920x1200 with openbox. The 1400x900 window's fit within
the display is a possible cause. The recorded runs leave the cause and minimum
working size unverified (Current state). The coordinator owns the choice.

- **Fit the starting window to the display's work area (recommended).**
  Use Electron's `screen.getPrimaryDisplay().workAreaSize` to size the window
  before the resize. The existing headless Ozone setup sets a fixed 1280x860,
  which exceeds the height of a 1280x800 screen.
  - Pros: could give the resize room to change the terminal layout without
    requiring callers to configure a larger Xvfb screen.
  - Cons: needs a spec change and verification on the failing 1280x800
    setup, scheduled CI and macOS.
- **Document the passing Xvfb configuration and pass `-s "-screen 0 1920x1200x24"`.**
  Apply it in agent-testing.md's command and in `electron-qualification.yml`.
  - Pros: no spec change.
  - Cons: every caller has to remember it, and CI's workflow changes.
- **Record it as environmental.**
  - Pros: nothing to change.
  - Cons: the observed 1280x800 Xvfb failure remains unresolved.

### Task 1: showing the desktop case's windows on Mac B (2026-11-15)

The user asked for this run on Mac B, so the suite ran with
`ORKESTRATOR_AGENT_TEST_SHOWN_WINDOWS=1` and the desktop case of
`window-visibility-polls-electron.spec.ts` put its small windows on that
Mac's unlocked desktop. The opt-in exists because a lock check is not a
person's agreement to a window; the user's request for a real-display run on
that machine is. Its windows take the `accessory` policy and cannot take
focus, and the case took about 18 s. The lock-screen case was not run: it
needs someone to lock the screen during the run, so it stays in 7568 for a
person. Running without the opt-in was not chosen: the desktop case would
have skipped, and its per-state answer on a Mac was what the run was for.

### Task 1: bound the fullscreen exit in `renderer-permissions-electron.spec.ts` (2026-11-15)

The case failed 3 of 3 on Mac B (120 s timeout), alone as well as in the
suite. A timed copy of its page steps showed why: under Playwright's
`electron.launch()` the native window never entered fullscreen
(`isFullScreen()` stayed false) while the document reported
`fullscreenElement`, so `document.exitFullscreen()` waited for good for a
transition that never came. The same steps launched without Playwright
finished, the exit taking about 1.5 s, except with
`--disable-backgrounding-occluded-windows`, which also left the exit pending.
The case asserts that fullscreen is granted, which it still checks; leaving
fullscreen was only cleanup, so it is now raced against 3 s. Passed 3 of 3
afterwards (8 s each).

- **Dropping the occlusion switch for this spec** was tried first and not
  kept: it did not help under Playwright (3 of 3 still failed).
- **Skipping the case on macOS** was not chosen: it is the only check of the
  renderer permission policy on a real window.

The shipping app sets neither condition (no Playwright, no such switch), so
no product change follows.

### Task 1: the run's flakes went to 8300, not the flake register (2026-11-15)

Five cases failed in the full suite and passed alone. The flake numbers given
to this pipeline (9850 to 9859) were all claimed before it ran, and the
register's four-digit numbers end at 9999, which is also taken, so no case
file could be added without taking a number given to other work. They are
recorded in Current state and in
8300 task 1, which files
them once numbers are free. The seeded preview case already had a case
(9902), which took its observation, so 8300 task 1 files the other four plus
two tests that failed only in the reruns: six cases. The keyboard annotation case failed alone
too, because the window lost the key focus mid-run on a desktop shared with
the user's app and other worktrees' Electron runs; 8300 task 2 makes that
failure say so, and 7568 has its run at an idle Mac.

Done on 2026-11-17 by to-do 8300 (now retired): the six cases are flakes
[9938](../../tests/flaky-tests/electron-and-desktop/9938-application-menu-first-window-timeout.md),
[9939](../../tests/flaky-tests/electron-and-desktop/9939-renderer-log-boundary-closing-window-destroyed.md),
[9940](../../tests/flaky-tests/previews-annotations-and-gateway/9940-service-preview-reattach-context-closed.md),
[9941](../../tests/flaky-tests/previews-annotations-and-gateway/9941-remote-terminal-link-failed-to-fetch.md),
[9942](../../tests/flaky-tests/electron-and-desktop/9942-desktop-window-restored-reads-hidden.md) and
[9949](../../tests/flaky-tests/electron-and-desktop/9949-never-shown-window-page-load-timeout.md),
and a keyboard annotation failure on a window that lost the key focus now
starts with `Lost window focus` and names macOS's front application
([agent-testing.md](../../development/agent-testing.md)).

### Task 1: the window-visibility spec reports how far its fixture got (2026-11-15)

Two solo runs of the never-shown-window case timed out at 90 s on the loaded
host, and the failure message held only Chromium's teardown lines. The
fixture's exit-code assertion now prints its step lines too, so a hang names
the step it stopped at. The assertions are unchanged.

### Task 1: the Linux run can come from CI (2026-11-15)

`electron-qualification.yml` (0031 task 8, merged 2026-11-15) runs this
suite weekly under `xvfb-run` on a GitHub Linux runner, which includes the
window-visibility desktop case. Waiting only on the fleet display host (7568: 2181 task 1 Linux
display host, then filed under 6303 task 2) would ignore a run that already exists, so task 1 now takes its Linux
answer from whichever comes first; both are already 7568 items, so no new
item was added for it.

### Task 4: step 4 as a spec, not a one-off script (2026-11-13)

Chose a spec in the Electron suite (`hidden-dialogs-electron.spec.ts`) over a
script run once and recorded. Pros: it reruns with the suite on any Mac and
fails if a later change opens a dialog in hidden mode. Cons: about 5 s more
for the Electron suite on macOS; it skips elsewhere, because hidden windows
exist only there. Its renderer is a one-line page from a server the spec keeps
bound, not Vite: the dialogs need only a page, and that avoids both a
released-and-rebound port (the `released-port-rebind` guard) and Vite's
exposure to host network churn (flake 2340). It launches the real main bundle as an agent-test profile
with `ORKESTRATOR_AGENT_TEST_HIDDEN_WINDOWS=1`, as `dev:test` does, and checks
what macOS reports (`lsappinfo` type and front application, the window
server's on-screen windows) as well as what main reports.

### Task 4: the remote-restart source (2026-11-13)

The remote-restart prompt runs only when a packaged build's host updater
receives a restart, which no development profile can reach. Adding a test
hook to main to raise it was not chosen: it would put test-only code in the
shipping process. The spec raises a box with a hidden parent through the same
router (`nativeDialogs.showMessageBox` via Electron's `dialog`), which logs
`source=unrouted`; the `remote-restart` label on that same path is covered by
`apps/desktop/tests/native-dialogs.test.ts`. No person is needed for this, so
nothing moved to 7568.

### Task 1: carrying 5460's Linux run (2026-11-13)

5460 task 3 asked for its spec to run on Linux under a disposable display:
exactly this task's real-display run, which includes the new spec. Keeping
5460 open for the same wait would have left two to-dos blocked on one 7568
item, so 5460 was retired and its Linux answer and its decision for a covered
window were moved here (task 1's Investigation). Its Windows and
unlocked-Mac runs need a person and are in 7568, and so, since the review
repair below, is the covered-window decision: choosing between building an
occlusion relay and accepting continued polling is the user's call, so it is a
7568 decision item and this file keeps only the agent run.

### Task 1 and 4: review repairs to the two specs (2026-11-13)

The multi-review of the first round found five problems; each was repaired
in the specs rather than documented around.

- **The lock-screen case now needs `ORKESTRATOR_AGENT_TEST_SHOWN_WINDOWS=1`.**
  It shows a window, and a lock check before the run is not permission to show
  one: an unlock during the run would have left the window on the desktop.
  Requiring the opt-in was chosen over keeping it unattended with an unlock
  guard alone, because only the opt-in proves that a person agreed to a window.
  The fixture also checks the lock before every step that shows a window and,
  on Electron's `unlock-screen`, hides its windows and exits; the case then
  skips. Cost: agents no longer run this case on their own, so it moved into
  the macOS item on 7568.
- **Windows cleanup.** The POSIX process-group helpers enumerate with
  `ps -axo`, which Git Bash lacks, so every Windows run would have failed in
  cleanup. On Windows the spec spawns Electron without `detached`, tracks the
  child itself and stops its tree with `taskkill /T /F` (also from
  `afterEach`, which runs when a test times out). macOS and Linux keep the
  process-group path. Skipping Windows was not chosen: 7568 asks for that run.
- **The macOS probes fail closed.** A failed or timed-out `lsappinfo` or
  `osascript` printed nothing, which read as "not front" and "no window on
  screen", exactly what the dialog spec asserts. Each probe now fails the spec
  unless it exits 0 and answers in the expected shape.
- **The windowless dialog phase is one synchronous section.** Counting
  windows, raising every dialog and counting again happen without an `await`
  in between (a hidden profile's router decides and logs inside the call), so
  no window startup creates can land inside the phase; the spec asserts there
  was none before it. Main creates its first window only after the local
  backend has started, seconds after the launch the phase follows. A
  test-only barrier in main was not chosen, for the same reason as the
  remote-restart hook above.
- **The covered-window decision moved to 7568** (above).

### Task 1: repair `electron-cleanup.spec.ts` rather than call it a flake (2026-11-11)

CI's native-menu workflow failed this spec 5 of 5 on Linux (Xvfb) and Windows
in every run after the Playwright 1.65.0 bump: the bump's own PR (run
42915046527), and the next two PRs, including the 2.37.5-beta release PR (runs
42919185176, 42938555611). The run just before the bump passed (42914911189). It
reproduced here, headless, 5 of 5. Two causes, both in the spec's fixture:

- Playwright 1.65's `electron.launch()` does not return while the app's only
  window has loaded no page. The fixture's window loaded nothing, so the case
  hung until its 120 s timeout. The window now loads `about:blank`, which the
  other inline fixtures (`electron-main.spec.ts`) already do.
- With a page to capture, the config's `screenshot: "only-on-failure"` held
  `app.close()` for about four seconds before Playwright called `app.quit()`,
  so `before-quit` never ran inside the spec's 500 ms bound. The spec now turns
  screenshots off: its window is hidden and draws nothing. Measured: about
  100 ms to `before-quit` with screenshots off.

Raising the 500 ms bound was not chosen: the bound is what proves the cleanup is
bounded, and four seconds of screenshot work is not what the case tests. The
spec also joins `HEADLESS_CAPABLE_ELECTRON_SPECS`, honouring
`ORKESTRATOR_AGENT_TEST_HEADLESS_ELECTRON=1` like the other two, because its
window is never shown; that is how it could be reproduced and proved on this
host without a display. Its CI runs keep their real display. Not recorded as a
flake: it failed every time.

### Task 1: the real-display run waits on a display host (2026-11-11)

The full `mise run test:agent:electron` under a disposable display cannot run
on any agent host: Linux host C and Linux host A have no Xvfb, an agent may not
install it, and the specs must never use the signed-in desktop. Whether a
fleet host gets Xvfb is already a user decision in 7568 (2181 task 1 Linux display host), so task
1 now waits on that item instead of adding a second one. The CI workflow covers
three of the specs under Xvfb. Once a display host exists, an agent runs the
suite there and records it here.

### Task 4: split the Mac check between a person and an agent (2026-11-11)

Moved steps 1, 2 and 5 of the macOS procedure to 7568, because they are
observations of the screen (a Dock icon that flashes for a moment, where focus
went). Kept steps 3 and 4 here, because an agent on a Mac can run and record
them without anyone watching. The alternative, moving the whole check, would
leave work an agent can do on the user's list.

### Task 4: cancel native dialogs while hidden (2026-11-06 review repair)

Chose cancellation at the shared native-dialog router before parent lookup,
host creation or attention requests. This preserves the off-desktop promise
for exceptions, renderer boxes and remote restart prompts. Logs name the
source and cancel response without dialog text. The alternative, allowing
sheets for error visibility, would surface hidden parents and defeat task 4;
cancellation means unattended errors must be diagnosed from logs. Unit tests
cover cancellation and main's constructor, dialog-gate and DevTools wiring.
Live macOS qualification remains open on this Linux host; the full procedure
now lives in `docs/development/agent-testing.md`, including unattended and
toolchain-bootstrap launches, browser smoke, native-dialog triggers and the
`--no-headless` opt-out. No live macOS evidence is claimed by this repair.

### Task 4: macOS hides windows instead of opening one (2026-11-06)

Supersedes "Task 1: macOS and Windows" for macOS: the shared-desktop problem is
real there too. The variable is set and cleared only by the launcher, so one
inherited from a shell cannot hide a `--no-headless` profile, and main ignores
it outside agent-test on macOS, so it cannot hide `mise run dev` or an
installed app. `BrowserWindow` is wrapped in a `Proxy` rather than subclassed,
which keeps Electron's statics and instances and stays clear of the
inheritance-chain rule. Windows is unchanged.

### Tasks 2 and 3: retain 4741's unrun checks (2026-11-06)

Keep both qualifications open here, beside the run that found the defect.
No new host run or spec audit is claimed by moving the work.

### Task 1: review repair and qualification status

Keep the task and index unfinished while the real-display Electron and native-platform
checks in Needs verification remain open. Unit coverage is useful but does not close
those live checks. The isolated runner now forces the environment setting as well as
the initial flag so spec-triggered restarts retain headless mode.

### Task 1: what counts as "no TTY"

Both stdin and stdout have to be terminals for a run to count as interactive.
Measured through `mise run` with a pseudo-terminal: mise passes all three streams
through, so a person's `mise run dev:test` stays interactive and `| cat` makes
stdout not a terminal while stdin still is. An agent's shell often captures stdout
while inheriting a terminal's stdin, so checking stdin alone would open the
window. The cost is that a person piping to `tee` goes headless; the launcher says
so and names `--no-headless`. A tool that gives its shell a pseudo-terminal cannot
be told apart from a person, so it has to pass `--headless` or set the variable.

### Task 1: how the inputs combine

Precedence is flag, then `ORKESTRATOR_AGENT_TEST_HEADLESS` (`1` or `0`), then the
earlier `ORKESTRATOR_AGENT_TEST_HEADLESS_ELECTRON=1`, then the terminal check. The
flag has to win so that a one-shot runner stays headless whatever the caller's
environment says. Another value of the variable is ignored, as the earlier
variable already did. `--headless` with `--no-headless` is an error.

### Task 1: keeping the earlier spellings

`--headless-electron` and `ORKESTRATOR_AGENT_TEST_HEADLESS_ELECTRON=1` still work,
because scripts, notes and other agents' habits use them. Removing them would
turn those into errors or, for the variable, into a silent window. It costs one
alias in the parser and one line in the decision.

### Task 1: one list of switches

`dev:test` had two lists and the Electron specs a third.
`HEADLESS_ELECTRON_SWITCHES` in `runtime-profile.ts` is now the only one:
`--ozone-platform=headless`, `--disable-gpu` and `--password-store=basic`. The last
two go beyond what the to-do asked for. `--password-store=basic` keeps `safeStorage`
off the signed-in user's keyring, whose unlock prompt would be a window on their
desktop. Its cost is that `ConnectionManager` treats Linux `basic_text` as insecure,
so the desktop's remote connection tokens last only for the session in this mode.
That manager lives in Electron's main process, which a browser client does not go
through. Only the two cases below that failed were rerun without the extra switches;
the other cases ran only with the full list.

### Task 1: macOS and Windows

`--headless` was an error there and is now accepted and ignored, as the ticket asks.
There is no Ozone to select and no shared desktop problem to solve.

### Task 1: the Electron specs

They launch their own Electron, so `dev:test`'s mode cannot reach them and they
keep whatever display they are given. They deliberately do not read
`ORKESTRATOR_AGENT_TEST_HEADLESS`, so a variable meant for a profile cannot take
away a window they assert on. To state what they need, the config's `globalSetup`
stops a Linux run with no display and says what to do, instead of letting each
spec report a launch timeout. The design canvas spec's own opt-in still skips that
check. CI's native-menu job already runs under `xvfb-run`, which sets `DISPLAY`.

### Task 1: proving headless from the running processes

`headless-profile.spec.ts` joins the browser config and runs only on Linux with
`ORKESTRATOR_AGENT_TEST_HEADLESS=1`, which the isolated runners set. A launcher's
arguments can claim anything; this reads `/proc` for the Electron tree the profile
reports, compares variable names only, and then loads the app in a browser. Every
isolated browser run therefore records the result in its own output, without a
person reading `hyprctl`. It cannot see a window directly: it proves Electron has no
display to open one on. `hyprctl clients` remains a manual, Hyprland-only check.

### Task 1: making the isolated suite finish

The review run's timeout came from the suite, not from headless mode: the Docker
reachability modal blocked several specs, some spending their full 120 s, until the
runner's 900 s budget ran out. Closing the modal in those specs (4221) fixes the cause, so the
budget stays as it was.

### Task 1: `NODE_ENV` in `test:browser`

`env = { NODE_ENV = false }` on the mise task, not an edit to any spec.
`scripts/test-all.ts` already removes the variable for the same reason, and CI does
not set it. It goes beyond the ticket's wording; it is here because it was the
demonstrated cause of two recorded validation failures on this branch, and the cost is
one line.

### Task 1: the one-shot runners

`isolatedProfileArguments` always adds `--headless`, and refuses `--no-headless`.
Every isolated task, the coordinator suite and the goals suite go through it.
`--headless` is accepted as a harmless pass-through because it is what a caller
would naturally type. `test:agent:docker:isolated` no longer needs its own variable.

### Task 1: fixing the gateway rather than the specs

The ticket scopes this work to dev and test tooling, and `gateway-proxy.ts` is
production code. Changed it anyway, by one guard, because it was the demonstrated cause
of the blank pages that kept the browser evidence from being clean. The alternative of
adding load waits or retries to each spec had already failed: the `load` wait reduced
the failures, and the next run hit the same 502 in another case. The same handler serves
browser previews, so they get the fix too.

### Task 1: surviving network churn in the headless check

The spec fetches scripts and styles with `route.fetch()`, and retries its navigation with a new single-use login link, rather than relying on a quiet host. Its `/proc` assertions run first and are not retried. That keeps the proof independent of other builds' Docker work, which failed the previous version every time when reproduced. Only this spec changed: applying it across the suite changes what those journeys exercise, so that choice was left to 4222 (done; deleted 2026-11-06) task 3, which has since applied it to the whole browser suite through `e2e/agent-testing/browser-test.ts`. Retries for the whole browser config were not used, since they would also pass real intermittent failures.

### Task 1: the runner's test budget

Raised the default in `isolated-browser.ts` from 15 to 25 minutes, which reverses "making the isolated suite finish" above on this one point. Runs on this host took 637 s, 760 s and 864 s, and one reached 900 s and was stopped. A hung suite is still caught sooner by the scheduler's 300 s no-progress limit when it runs through review preparation.

### Task 1: the terminal history assertion

Changed the spec rather than the 256-record bound. The bound and its gap report are the
documented contract for dropped output, and raising it is a product decision outside
this ticket, recorded as to-do 4223, since done: the archive now keeps this burst and
the spec requires it. Without a gap the marker must still be present, and a line printed
after the burst must always be.

### Task 1: saying so on macOS (2026-11-06)

On this Mac `--headless` was accepted and the profile reached ready, but the
launcher printed nothing about it: it spoke only when Electron actually went
headless. A caller who asked for headless, or an agent relying on the
no-terminal default, got a window with no word why. `electronHeadlessNotice`
(`lifecycle.ts`) now also prints, on macOS and Windows, that Electron opens a
window and which input (`--headless`, a variable, or running without a terminal)
changes nothing there. It asks the same decision as Linux would, so the message
cannot disagree with the Linux behaviour. A plain interactive run and
`--no-headless` stay silent. The alternative, leaving it silent and documenting
the no-op, was rejected because the ticket asks that the launcher say what it
did. Unit tests cover both platforms; the live run is in Current state.

### Task 2: which host and run (2026-11-06)

Mac A is the other host: its login shell is `/bin/zsh`, it has
no `/etc/profile.d`, and none of `/etc/profile`, `/etc/zprofile`, `/etc/zshrc` or
the user's zsh startup files mention the systemd OSC context script. An
interactive login zsh started under a pseudo-terminal emitted no OSC 3008
sequence (only the count was read, not the output). Shell startup was not changed.
The case ran against the task 1 profile, which was started with `--fixture`, so
one disposable profile served both.

### Task 3: no spec changed, the helper copies left as they are (2026-11-06)

Every whole-line comparison of `get_terminal_output_snapshot` output already strips
control sequences first, so the recommended repair had nothing to move and no owner
needed a rerun. The raw-snapshot reads that remain are substring checks of a
computed marker (`$((6*7))` and similar), which an OSC sequence on its own prompt
or `PS0` line cannot split. The visible-text helper exists as eight near-copies that
have drifted (some do not strip DCS strings or two-character escapes). Merging them
would change files with no failing assertion, several of which need Docker or a
real display to run, so it is recorded as 7340 rather than done here.

To-do 7340 (retired 2026-11-11) merged the copies into
`e2e/agent-testing/terminal-visible-text.ts` on 2026-11-10, and every owner
then passed live on Linux host B (x64, 16 cores):
`terminal-input-resume.spec.ts` (2026-11-10); `terminal-mobile-panes.spec.ts`,
`browser-gateway.spec.ts`'s project Home case, `client-outage.spec.ts`'s
backpressure cases, the three container terminal specs on a disposable Docker daemon, and `terminal-input-resume-electron.spec.ts` and
`local-gateway-transport-electron.spec.ts` headless (2026-11-11, after both were
made headless-capable). Its earlier record is
`git show 14df96544:docs/todo/cross-cutting/7340-shared-terminal-visible-text-helper.md`.

The review of that change (2026-11-11) noted that its validation ran these two
specs only under a display. They were then run headless at `13e4dd6ae` on
Linux host B (load average about 40), with the production bundles built:

```bash
env -u DISPLAY -u WAYLAND_DISPLAY ORKESTRATOR_AGENT_TEST_HEADLESS_ELECTRON=1 \
  bunx playwright test --config e2e/agent-testing/playwright.electron-headless.config.ts \
  terminal-input-resume-electron.spec.ts local-gateway-transport-electron.spec.ts --workers=1
```

Two runs through `test:logged` both passed (158.9 s and 162.5 s). The second
used Playwright's JSON reporter: 3 expected, 0 skipped, 0 unexpected, 0 flaky,
namely the relay and gateway cases of the local-gateway spec and `Electron
keeps a lost terminal write fenced until Resume, without restarting the PTY`.

## Current state

Durable behaviour is in
[`agent-testing.md`](../../development/agent-testing.md#headless-electron), and the
Electron specs' needs in
[its own section](../../development/agent-testing.md#electron-specs-and-their-display).
The decision is `resolveElectronHeadless` in `apps/desktop/scripts/dev/lifecycle.ts`.

Live evidence, 2026-11-03 on Linux host A (Hyprland), branch based on
`4d9ff8690`. Every run used a fake `DISPLAY=:4242` and
`WAYLAND_DISPLAY=ork-no-such-display`, so a launcher that failed to clear them
would crash rather than reach the real desktop.

| Run | Launcher | Electron | Window for the profile (`hyprctl clients`) |
| --- | --- | --- | --- |
| No TTY, `--headless` | Ready | The three switches; no display variables in `/proc/<pid>/environ` | None |
| No TTY, no flag | Ready, `headless (no terminal)` | Same | None |
| Pseudo-terminal, `ORKESTRATOR_AGENT_TEST_HEADLESS=1` | Ready | Same | None |
| Pseudo-terminal, no flag | Failed: `The platform failed to initialize`, as expected on a fake display | Unchanged: kept the display variables | None |
| No TTY, `--no-headless` | Failed the same way | Unchanged | None |
| `mise run test:agent:design:isolated` | Started with `--fixture --headless`; ready; stopped and reset | Headless | None |

### Full isolated run, 2026-11-03

`mise run test:agent:browser:isolated` on fake display values: started with
`--fixture --headless --no-agent-credentials --agent-platforms codex`, reached ready,
and stopped and reset its profile. The suite finished in 760 s, against a 900 s
timeout at case 88 of 143 before the reachability handlers. Hyprland listed no
window for the profile in any of 51 samples, taken every 15 s across the run.

It gave 46 passed, 94 skipped (opt-in Docker and live cases) and 4 failed. The
`/proc` half of `headless-profile.spec.ts` passed in that run, which reads the running
Electron tree: no display variable in any process, and the headless switches on the
launcher's child. The four failures:

| Case | Cause | State |
| --- | --- | --- |
| `headless-profile.spec.ts` | Its last check did not find the `DEV ·` label with `getByText`; it now checks for the project in the sidebar. | Fixed; passed alone against a `--headless` profile |
| `web-annotations-gateway.spec.ts`, `a desktop capture…` | The reachability modal, on a page the spec's own helper creates. | Fixed; passed alone against a `--headless` profile |
| `cli-ui.spec.ts`, `a CLI-initialized project…` | Flake [0901](../../tests/flaky-tests/web-ui/0901-cli-ui-fixture-project-hydration.md): a blank page after a second navigation. | Fixed; 10 of 10 across both cases that share the helper |
| `terminal-input-resume.spec.ts`, `a lost terminal write…` | The host has no `vim`. | Fixed 2026-11-04; see to-do 4222 (done; deleted 2026-11-06) |

`project Home retains…` (4741)
and the design canvas cases (4221)
passed. So did `capped file tree…`, in 71 s; flake
[2930](../../tests/flaky-tests/previews-annotations-and-gateway/2930-capped-file-tree-exceeds-test-budget.md)
stays open, since one pass does not settle it. The suite was not rerun in full after
the three fixes above.

### Repairs after the later isolated runs, 2026-11-04

Runs at `ae9974f79` and `0f586e738` failed `local environment move…`, then `persisted
diff baselines…`, `real browser gateway exercises…` and `a lost terminal write…`. The
last two were 47 passed, 94 skipped and 3 failed. All three causes are now found and fixed:

| Case | Cause | Fix | Result on a `--fixture` profile with no TTY |
| --- | --- | --- | --- |
| `local environment move…`, `persisted diff baselines…` | A client disconnect in `gateway-proxy.ts` destroyed a keep-alive socket already serving another request, which then answered 502 (flake [0901](../../tests/flaky-tests/web-ui/0901-cli-ui-fixture-project-hydration.md)) | Guard on `proxyRequest.destroyed`, with a regression test | Reload rounds with 502s: 3 of 40 before, 0 of 155 after. Both cases passed 3 of 3 |
| `real browser gateway exercises…` | The burst overran the archive's 256-record queue (flake [2401](../../tests/flaky-tests/previews-annotations-and-gateway/2401-browser-smoke-terminal-history-marker.md), to-do 4223, since done) | The spec checks what the archive promises, and a later line | Passed 3 of 3 |
| `a lost terminal write…` | The host has no `vim` (to-do 4222, done and deleted 2026-11-06) | Falls back to `nvim` | Passed 6 of 6 |

These were focused runs. The whole isolated suite is run by the next review preparation
and was not rerun here. `headless-profile.spec.ts` skipped in them because that run did
not set `ORKESTRATOR_AGENT_TEST_HEADLESS=1`; it passed in the `0f586e738` isolated run.

### Repairs after the `b16b51da1` isolated run, 2026-11-04

That run ended 44 passed, 94 skipped and 6 failed, and took 14.4 minutes of its 15-minute
budget; the run before it hit the budget and was stopped. Reading each saved trace gave:

| Case | Cause | Fix | Focused result |
| --- | --- | --- | --- |
| `a headless profile's Electron…` | Host network churn aborted its module loads (flake [2340](../../tests/flaky-tests/aggregate-validation-runs/2340-chromium-network-changed-under-docker-churn.md)); its `/proc` checks had already passed | Modules fetched outside Chromium; a retried navigation with a new login link | Under bridge churn: previous spec 0 of 3, repaired spec 3 of 3 in 8 s |
| `capped file tree…` | A 5 s assertion ended while the page took 17 s to handle a response (flake [2930](../../tests/flaky-tests/previews-annotations-and-gateway/2930-capped-file-tree-exceeds-test-budget.md)) | 240 s test budget, 30 s tree assertions | 3 of 3 at 81–84 s |
| `a lost terminal write…` | Expected `before-X` as one run of text, which `nvim` need not draw (to-do 4222, done and deleted 2026-11-06) | Checks `X` after `before-`; the saved buffer stays the precise check | 5 of 5 |
| `design-canvas.spec.ts:16`, `graph-designer.spec.ts:239`, `graph-run-view.spec.ts:48` | Host network churn, with 82, 119 and 133 aborted requests in their traces (2340) | None here: nothing is wrong with these cases. A run now prints which failed cases have this error. Handled across the suite since by 4222 (done; deleted 2026-11-06) task 3 (`e2e/agent-testing/browser-test.ts`) | Not rerun |

The runner's test budget went from 15 to 25 minutes, because a run cut off at the limit
reports nothing for the cases it never reached. These were focused runs; the whole
isolated suite is run by the next review preparation and was not rerun here. A run on a
busy host can still fail cases through 2340.

### `test:browser`

The four files the review package classified as undetermined fail the same way
alone, so they are not load flakes. `AgentsMdApproval.spec.ts` and
`SettingsMachineRouting.spec.ts` fail only with the agent shell's inherited
`NODE_ENV=production` and pass with it unset, which `mise run test:browser` now does.
The two Multi Review layout assertions fail either way, with no change on this
branch to anything they load. To-do 4222 (done; deleted 2026-11-06) found the fixture at fault (host font metrics) and fixed it.

### macOS, 2026-11-06

On Mac A (macOS 27.2, zsh), branch based on `c1724ab74`, profile
`t2181-mac-home` (`--fixture --no-agent-credentials --agent-platforms codex`,
`ORKESTRATOR_HOST_REACHABILITY_CHECK=off`), started from an agent shell with no
TTY on stdin or stdout. Nothing bound 34121 or 34122. The profile was stopped and
reset afterwards.

| Run | Launcher | Electron command line |
| --- | --- | --- |
| No TTY, `--headless`, before the notice | Ready; nothing said about headless | `electron apps/desktop/dist/electron/main.js`, no switches |
| No TTY, `--headless` | Ready; `Electron opens a window: headless mode exists only on Linux, so --headless changes nothing on darwin.` | Same |
| No TTY, no flag | Ready; `… so running without a terminal changes nothing on darwin.` | Same |

### Home terminal on macOS, 2026-11-06 (task 2)

`project Home retains background work and unread attention beneath the board`
(`e2e/agent-testing/browser-gateway.spec.ts`) through
`mise run test:logged -- --name t2181-home-terminal -- mise run test:agent:browser -- --grep "…"`
against `t2181-mac-home`: passed (38.3 s). A second run with `--reporter=json`
recorded 1 expected, 0 skipped, 0 unexpected, the case passing in 18.1 s. Passing
means the background `printf` completed while Kanban was showing, its exact
visible line was found in the snapshot, and the attention marker survived
returning to Home and reloading. No terminal contents were recorded.

### Terminal snapshot audit, 2026-11-06 (task 3)

Every `get_terminal_output_snapshot` read in `e2e/`:

| Owner | Comparison | State |
| --- | --- | --- |
| `browser-gateway.spec.ts`, Home case | Whole line (`line === marker`) | Already visible text (4741's repair) |
| `client-outage.spec.ts`, backpressure | Whole lines (`lastLines`: `^\d+$` after `trimEnd`) | Already visible text |
| `client-outage.spec.ts`, flood end, restart marker, in-page recovery | Substring of a computed marker | Raw, safe: not a line comparison |
| `terminal-mobile-panes.spec.ts`, `stty size` | Whole line (`^(\d+) (\d+)\s*$`, multiline) | Already visible text |
| `terminal-input-resume.spec.ts`, `terminal-input-resume-electron.spec.ts` | Prompt at end (`[%$#]\s*$`), substrings | Already visible text |
| `container-root-terminal.spec.ts` | Prompt at end, marker regexes | Already visible text |
| `container-claude-terminal-signal.spec.ts` | Whitespace-free screen, substrings | Already visible text |
| `local-gateway-transport-electron.spec.ts`, `local-gateway-transport-cpu-page.ts` | Substrings | Already visible text |

`idle-observation-live-support.ts` compares whole lines of an agent tool's output,
not a terminal snapshot, so it is outside this audit. The backend scripts under
`apps/backend/scripts/` read snapshots for measurement only and assert nothing.

### Linux re-check, 2026-11-11 (task 1)

On Linux host C (Linux, Hyprland), `main` at `498b68766`. Profile `t2181-linux`
(`mise run dev:test --profile t2181-linux --fixture --no-agent-credentials
--agent-platforms codex`, `ORKESTRATOR_HOST_REACHABILITY_CHECK=off`), started
with stdin from `/dev/null` and output to a file, with fake
`DISPLAY=:4242` and `WAYLAND_DISPLAY=ork-no-such-display`. Stopped and reset
afterwards.

| Check | Result |
| --- | --- |
| Launcher | Ready; `Electron is headless (no terminal); the app is at browserUrl and no window will open.` |
| Electron command line | `--ozone-platform=headless --disable-gpu --password-store=basic` |
| `/proc/<pid>/environ` of Electron and its five descendants | No `DISPLAY`, `WAYLAND_DISPLAY` or `ELECTRON_OZONE_PLATFORM_HINT`; core file limit 0 in each |
| `hyprctl clients` | No client for the profile (5 clients on the desktop, none matching) |
| `headless-profile.spec.ts` through `test:agent:browser`, `ORKESTRATOR_AGENT_TEST_HEADLESS=1` | 1 expected, 0 skipped, 0 unexpected |

### CI's real-display Electron run, 2026-11-11 (task 1)

| Run | `electron-cleanup.spec.ts` |
| --- | --- |
| Native menu workflow before the Playwright 1.65.0 bump (42914911189, 42811237362) | Passed on Linux (Xvfb) and Windows |
| The bump's PR and the next two PRs (42915046527, 42919185176, 42938555611) | Failed 5 of 5 on Linux and Windows, `Test timeout of 120000ms exceeded`; the menu and renderer-log specs passed |
| This branch, headless on Linux host C, before the repair | Failed 5 of 5 (no `before-quit` within the bound) |
| This branch, headless on Linux host C, after the repair | Passed 10 of 10 |

This branch's own native-menu run (Linux under Xvfb, and Windows) is the
real-display confirmation of the repair. It is still pending: the branch had not
been pushed when this was written, so no such run exists yet. Record its run ID
and result here once CI has run it on the pull request.

### macOS hidden profile, 2026-11-13 (task 4)

On Mac A (macOS 27.2, Electron 45.2.3), `main` at `17d28238c`, from an
agent shell with no terminal. The screen
was locked for part of the run and unlocked for the rest; nothing here depends
on which.

**Step 3, browser smoke against a hidden profile.** Profile `t2181-mac-hidden`:
`ORKESTRATOR_HOST_REACHABILITY_CHECK=off mise run dev:test --profile t2181-mac-hidden --fixture --no-agent-credentials --no-host-seed --agent-platforms codex`,
stdin from `/dev/null`. Stopped and reset afterwards.

| Check | Result |
| --- | --- |
| Launcher | Ready; `Electron's windows are hidden (no terminal); the app is at browserUrl, with no window or Dock icon.` |
| Electron app process (`lsappinfo info <pid>`) | `type="UIElement"` (the `accessory` policy: no Dock icon, no menu bar), at start and again after the last run |
| Its windows (`CGWindowListCopyWindowInfo`, every 30 s from 00:28 to 01:27) | 120 samples: one window owned by the process, on screen in none |
| `desktop.dialog` lines in the profile's `electron.log` | None: no native dialog was raised |
| Smoke, alone: `ORKESTRATOR_AGENT_TEST_PROFILE=t2181-mac-hidden mise run test:logged -- --name t2181-mac-browser-smoke -- mise run test:agent:browser -- --grep "real browser gateway exercises an authoritative local environment\|project Home retains background work\|host maintenance rehydrates task completion while Settings is closed \(1280px\)"` | 3 expected, 0 skipped, 0 unexpected (82 s) |
| Whole `test:agent:browser`, first run | Cut off by `test:logged`'s 30-minute group limit at case 77 of 185; 4 failed by then |
| The remaining 18 files (`ORKESTRATOR_TEST_GROUP_TIMEOUT_MS=5400000`) | 18 passed, 25 skipped, 1 failed (1107 s) |
| The 5 failures, rerun alone | 5 failed again |

The five failing cases drive Playwright's Chromium through the gateway and
none touches the Electron window. Their causes were found and fixed in
8015 (retired 2026-11-14; `git show dc90609bf:docs/todo/cross-cutting/8015-macos-browser-suite-failures.md`): one is macOS's
`vim -u NONE` starting with `noruler`, which every Mac would hit. The others
are two late gateway cases (flake 0484), the Docker tab under a busy Docker,
and a design-tree lookup. `headless-profile.spec.ts` skips on macOS by design.

**Step 4, native dialogs.** `hidden-dialogs-electron.spec.ts`, through
`mise run test:logged -- --name t2181-hidden-dialogs -- bunx playwright test --config e2e/agent-testing/playwright.electron.config.ts hidden-dialogs-electron.spec.ts`:
passed five times: twice with a Vite-served renderer (21 s and 23 s), then
three times in its final form, which serves a one-line page from a server
bound for the whole test (4 s alone, and twice beside the window-visibility
spec). From its `hidden-dialogs` attachment, the same in every run:

| Moment | Windows (count, visible, focused) | Responses |
| --- | --- | --- |
| Before any window | 0, 0, 0 before and after | windowless box 1 (the cancel id) |
| With the hidden main window | 1, 0, 0 before and after | windowless box 1, box with the hidden parent 1, renderer `confirm()` `false` |

`lsappinfo` reported `UIElement` and not the front application, and the window
server had none of its windows on screen, both before and after the dialogs.
Each source logged exactly its `hidden-cancelled` line:
`uncaught-exception response=0` ×2, `error-box response=0` ×2,
`unrouted response=1` ×4. No `opening`, `closed` or `open-failed` line, and
the dialog text appeared nowhere in the output. The remote-restart source is
the decision recorded in Assumptions and decisions.

**5460 task 3 on the same Mac.** `window-visibility-polls-electron.spec.ts`
(400 ms poll, 2 s windows), run through `test:logged` five times, passing every
time; the lock-screen case ran in the three runs made while the screen was
locked:

| Case | Result |
| --- | --- |
| Never-shown window | `hidden` from the first frame, coordinator paused, 0 reads; once Electron's `setBackgroundThrottling(false)` made it `visible`, first read after 579–602 ms and 5–8 reads in 2 s; `hidden` again with 0 reads once throttling was back on |
| Shown under the lock screen (run while locked) | `isVisible()` true but the document `hidden`, 0 reads in 2 s; read again 636 ms after throttling was turned off. Since the review repair the case needs `ORKESTRATOR_AGENT_TEST_SHOWN_WINDOWS=1`, so these runs predate it; later agent runs skip it |
| Hidden, minimised, covered on a desktop | Skipped: no disposable display on a Mac (ran on Mac B on 2026-11-15, "Real-display run on Mac B" below) |

**5460 task 3 on Linux, in a throwaway container (2026-11-13).** On the same
Mac's Docker (linux/arm64, the released image
`ghcr.io/orkestrator-ai/orkestrator-v2:2.37.4-beta`, Debian 13, run `--rm`
and never retagged), from this branch's commit `7542820b4` unpacked with
`git archive`: as root, `apt-get install` of `xvfb xauth openbox` and
Electron's GTK, NSS, ALSA and X libraries; as `node`, `bun install
--frozen-lockfile` and Electron's own `install.js`; then
`xvfb-run -a -s "-screen 0 1280x800x24"` running openbox and
`bunx playwright test --config e2e/agent-testing/playwright.electron.config.ts
window-visibility-polls-electron.spec.ts`. Chromium's sandbox needs the
container started with `--security-opt seccomp=unconfined`: under Docker's
default profile the zygote fails with `Failed to move to new namespace`, and a
setuid `chrome-sandbox` fails the same way without `CAP_SYS_ADMIN`. Result:
2 passed, 1 skipped (the lock-screen case, macOS only), 26.4 s, Electron
45.2.3:

| Case | Result |
| --- | --- |
| Never-shown window | `hidden`, 0 reads; `visible` with throttling off, first read after 422 ms and 5 reads in 2 s; `hidden` with 0 reads once it was back on |
| Hidden, minimised, covered on a desktop | Shown: `visible`, 5 reads in 2 s. Hidden: `hidden`, 0 reads. Shown again: read after 597 ms. Minimised (openbox minimised it): `hidden`, 0 reads. Restored: read after 348 ms, 5 reads. Covered: `isVisible()` true but the document `hidden`, coordinator paused, 0 reads. Uncovered: `visible`, 6 reads. No read while hidden in the whole run |

So on X11 with a window manager a covered window pauses its polls too, and
7568's covered-window decision is needed only if the fleet host's display
(another window manager, or a Wayland compositor) shows it staying `visible`.

Exploratory runs before the spec, without Playwright, gave the reasons for its
design. A window shown while the screen is locked is reported occluded within
40 ms. A window created while the screen is locked and never changed
stays `visible`, even when minimised or hidden, because macOS reports no
change of occlusion. And a page Playwright has attached to reports `visible`
even in a never-shown window. A hidden agent-test profile's windows turn
background throttling off (`hidden-windows.ts`), so their renderer keeps
polling, as intended.

### Real-display run on Mac B, 2026-11-15 (task 1)

On Mac B (a MacBook Pro, macOS 27.2, Apple M5 Max, 18 cores; the built-in
display and two 6016x3384 external displays; Electron 45.2.3), from an agent
shell, at the user's request. The screen was unlocked throughout and the
user's production Orkestrator was the front application. Other builds kept
the host heavily loaded (load averages from 79 to 169 between runs). The
desktop, backend and web bundles were built first (`bun run --cwd apps/desktop
build`, the same for `apps/backend` and `apps/web`). No profile was started
and nothing bound 34121 or 34122.

**Whole suite**, at `a8b89f154`:
`ORKESTRATOR_TEST_GROUP_TIMEOUT_MS=5400000 ORKESTRATOR_AGENT_TEST_SHOWN_WINDOWS=1 mise run test:logged -- --name t2181-mac-b-electron -- mise run test:agent:electron`
(one worker): 37 passed, 38 skipped, 7 failed, 952.6 s, and a worker
teardown timeout after the seeded preview case. A first attempt was cut off
when the agent's session ended and is not counted. The skips are the opt-in
and other-platform cases (Wayland, Linux headless, container environments,
the transport CPU measurement, the lock-screen case) and the serial cases
after a failure in the same file.

| Case | Full suite | Rerun alone (after rebasing onto `47110af03`) | Outcome |
| --- | --- | --- | --- |
| `application-menu-electron.spec.ts:30` | `firstWindow` timed out (30 s) | Passed | Flake [9938](../../tests/flaky-tests/electron-and-desktop/9938-application-menu-first-window-timeout.md) |
| `renderer-log-boundary-electron.spec.ts:204` | `Object has been destroyed` | Passed | Flake [9939](../../tests/flaky-tests/electron-and-desktop/9939-renderer-log-boundary-closing-window-destroyed.md) (resolved by #2299) |
| `renderer-permissions-electron.spec.ts:14` | Timed out (120 s) | Failed 3 of 3 | Fixed: Assumptions and decisions; then passed 3 of 3 |
| `service-preview-electron.spec.ts:944` | `Target page, context or browser has been closed` | Passed in its whole file (22 passed, 1 skipped), where `:3140` failed with `Failed to fetch` | Flakes [9940](../../tests/flaky-tests/previews-annotations-and-gateway/9940-service-preview-reattach-context-closed.md) and [9941](../../tests/flaky-tests/previews-annotations-and-gateway/9941-remote-terminal-link-failed-to-fetch.md) |
| `service-preview-seeded-electron.spec.ts:567` | `firstWindow` timed out (90 s) | Passed | Flake; added to 9902 |
| `web-annotations-electron.spec.ts:2221` | The preview never became the focused view | Failed: the window lost the key focus mid-case | Desktop focus; the failure now names it (8300, retired) and 7568 |
| `window-visibility-polls-electron.spec.ts:517` (desktop case) | `restored` read `hidden` | Passed 4 of 4 | Flake [9942](../../tests/flaky-tests/electron-and-desktop/9942-desktop-window-restored-reads-hidden.md) |

**`window-visibility-polls-electron.spec.ts`**, its `desktop-window-polls`
attachment (400 ms poll, 2 s windows). In a passing run alone (the first of
`--repeat-each=3`), and in the full suite:

| Step | Alone: state, reads | Full suite: state, reads |
| --- | --- | --- |
| Shown | `visible`, 5 reads | `visible`, 3 reads |
| Hidden | `hidden`, 0 reads, coordinator paused | `hidden`, 0 reads, paused |
| Shown again | `visible`, first read after 596 ms | `visible`, first read after 650 ms |
| Minimised | `hidden`, 0 reads, paused | `hidden`, 0 reads, paused |
| Restored | `visible`, first read after 896 ms, 5 reads | Reached `visible`, then `hidden` with 0 reads and no read within 3.4 s |
| Covered | `isVisible()` true, document `hidden`, 0 reads, paused | The same |
| Uncovered | `visible`, 4 reads | `visible`, 1 read |

No read while hidden in any run. The four passing desktop runs agree with the
first: first reads after 218 to 637 ms when shown again and 896 to 1207 ms
when restored. So on macOS a hidden, a minimised and a covered window all
pause their polls. The never-shown-window case gave the same answer as on
Mac A (`hidden` and 0 reads; `visible` with throttling off, first read
after 587 ms, 6 reads; `hidden` and 0 reads again) and passed in the suite
and in 4 of 6 runs alone; the other two timed out at load averages near 145,
before the fixture's page had loaded. The lock-screen case was not run (7568).

### Real-display run on Linux host A, 2026-11-28 (task 1)

On Linux host A (Omarchy 4.0.6, Linux 7.1.8-arch1-3, 16 cores, load average
below 2 before the run). The display was Xvfb from `xorg-server-xvfb`
21.1.25 with openbox 3.6.1 as its window manager; the user installed both
that day. The run used Electron 45.4.1 and this branch at `a8e5ea708`. It
ran from an agent shell on the signed-in Hyprland session, so every display
variable was cleared first and `DISPLAY` came only from `xvfb-run` (`:101`).
`dbus-run-session` gave the run a private session bus, so nothing it
started could reach the desktop's notification daemon or portals.
Hyprland's client list was read every few seconds throughout and never
showed a new window. The desktop, backend and web bundles were built first.
No profile was started, `ORKESTRATOR_HOST_REACHABILITY_CHECK=off` was set,
and nothing bound 34121, 34122 or 45507. The Xvfb and openbox processes
ended with the run.

The wrapper outside the repository started `openbox --sm-disable` in the
background, waited two seconds, ran `mise run test:agent:electron "$@"`
and then stopped the openbox it had started:

```bash
ORKESTRATOR_AGENT_TEST_RUN_ID=t2181-linux-host-a ORKESTRATOR_TEST_GROUP_TIMEOUT_MS=5400000 \
  mise run test:logged -- --name t2181-linux-host-a-electron -- \
  env -u DISPLAY -u WAYLAND_DISPLAY -u ELECTRON_OZONE_PLATFORM_HINT -u XDG_SESSION_TYPE \
    -u HYPRLAND_INSTANCE_SIGNATURE ORKESTRATOR_HOST_REACHABILITY_CHECK=off \
    ORKESTRATOR_NATIVE_MENU_INPUT=1 \
  xvfb-run -a -s "-screen 0 1280x800x24" dbus-run-session -- <wrapper>
```

**Whole suite** (one worker, 88 tests): 81 passed, 6 skipped, 1 failed,
1341 s. The skips are the opt-in and other-platform cases: the Wayland
rendering case, the hidden macOS profile's dialogs, the transport CPU
measurement, the two container-environment annotation cases and the
lock-screen case.

| Spec | Result |
| --- | --- |
| `application-menu-electron.spec.ts` | 2 passed |
| `artifact-host-electron.spec.ts` | 1 passed |
| `connection-outage-electron.spec.ts` | 1 passed |
| `design-canvas-electron.spec.ts` | 1 passed |
| `electron-cleanup.spec.ts` | 1 passed |
| `electron-main.spec.ts` | 10 passed, 1 skipped (Wayland) |
| `headless-stop-electron.spec.ts` | 2 passed |
| `hidden-dialogs-electron.spec.ts` | 1 skipped (macOS only) |
| `local-gateway-transport-cpu-electron.spec.ts` | 1 passed, 1 skipped (opt-in measurement) |
| `local-gateway-transport-electron.spec.ts` | 3 passed |
| `pull-request-pane-electron.spec.ts` | 1 passed |
| `relayed-events-electron.spec.ts` | 1 passed |
| `renderer-log-boundary-electron.spec.ts` | 2 passed |
| `renderer-permissions-electron.spec.ts` | 1 passed |
| `service-preview-electron.spec.ts` | 23 passed |
| `service-preview-seeded-electron.spec.ts` | 6 passed |
| `startup-recovery-electron.spec.ts` | 3 passed |
| `terminal-input-resume-electron.spec.ts` | 1 failed (below) |
| `web-annotations-electron.spec.ts` | 20 passed, 2 skipped (container environments) |
| `window-visibility-polls-electron.spec.ts` | 2 passed, 1 skipped (macOS lock screen) |

**The failure.** `Electron keeps a lost terminal write fenced until Resume,
without restarting the PTY` (`terminal-input-resume-electron.spec.ts:108`)
failed at line 339: `expect.poll(resizes).toBeGreaterThan(resizesBefore)`
timed out after 30 s with `Expected: > 2, Received: 2`. After the native
`setSize(width - 240, height - 80)`, the main process sent no
`local_terminal_resize`. The `X` write reached the editor and its response
was lost. The spec confirmed that `X` was visible in the editor and that the
recovery toast showed both buttons. The resize timeout came before the
assertions that a subsequent `Y` write was fenced and that Resume cleared the toast. The
timeout reproduced at 1280x800 with openbox and with no window manager.

| Run of the file alone | Result |
| --- | --- |
| 1280x800, openbox, twice | Failed both times at line 339 |
| 1280x800, no window manager | Failed at line 339 |
| 1920x1200, openbox | Passed (39 s) |

The full run and the two isolated openbox failures each captured screenshots
at 1600x1142 and 1280x776. The run without a window manager captured 1600x1142
and 1600x1200.

The main window requests 1400x900 at creation
(`apps/desktop/electron/window.ts`). That size exceeds the failing Xvfb
screen, so display constraints could explain why shrinking the native window
produced no terminal resize. The run did not record native window bounds
before and after `setSize`. The spec sets a fixed 1280x860 only under headless
Ozone. Flake cases 1320, 9937 and 0470 cover other steps of the same case.

The scheduled `electron-qualification.yml` workflow invokes `xvfb-run -a`
with no explicit screen size. Whether it reproduces the resize timeout is
open. Record the effective Xvfb dimensions from the first observed CI run
before comparing it with Linux host A.

**`window-visibility-polls-electron.spec.ts`**, its `desktop-window-polls`
attachment (400 ms poll, 2 s windows), in the whole suite and in a run of the
spec alone just before it (2 passed, 1 skipped, 27.7 s):

| Step | Whole suite: state, reads | Alone: state, reads |
| --- | --- | --- |
| Start | `hidden`, coordinator paused | The same |
| Shown | `visible`, 8 reads | `visible`, 11 reads |
| Hidden | `hidden`, 0 reads, paused | `hidden`, 0 reads, paused |
| Shown again | `visible`, first read after 368 ms | `visible`, first read after 311 ms |
| Minimised (openbox minimised it) | `hidden`, 0 reads, paused | `hidden`, 0 reads, paused |
| Restored | `visible`, first read after 494 ms, 11 reads | `visible`, first read after 573 ms, 12 reads |
| Covered | `isVisible()` true, document `hidden`, 0 reads, paused | The same |
| Uncovered | `visible`, 9 reads | `visible`, 9 reads |

No read happened while the window was hidden, in either run
(`hiddenReads: 0`). So under Xvfb with openbox on the fleet's display host,
as in the 2026-11-13 container and on macOS, a hidden, a minimised and a
covered window all paused their polls. The Linux host A run did not trigger
the covered-window decision in 7568. That decision remains conditional on
a covered window reporting `visible` in the Windows run or the first
scheduled CI runs under Xvfb without a window manager. The never-shown-window
case reported:
`hidden` with 0 reads; `visible` with throttling off, first read after
158 ms and 10 reads; `hidden` with 0 reads once throttling was back on.

### Terminal resume on a small screen, 2026-12-02 (task 1)

**Root cause.** The agent shell on Linux host A inherits `GDK_SCALE=2` from its
Hyprland session, and `xvfb-run` passes it on, so Electron sees a 1280x800
Xvfb screen as a 640x400 DIP work area and a 1920x1200 screen as 960x600.
The app's window asks for 1400x900 with an 800x600 minimum
(`apps/desktop/electron/window.ts`), so on the 1280x800 screen it opened at
800x600 (a diagnostic run read 801x600 with openbox). The spec's
`setSize(width - 240, height - 80)` asked for 561x520, which the minimum
clamped back to 800x600: the window did not change, so the renderer sent no
`local_terminal_resize`. At 1920x1200 the window was 960x600 and the same
request became 800x600, a real change, which is why that size passed. With
`GDK_SCALE` unset the unchanged spec passed at 1280x800 with openbox (one
run). Whether CI's `xvfb-run -a` screen is small enough to hit the same
clamp was not observed.

**Runs.** Each was the spec alone on Linux host A at `1d7dbe8fa` plus this
change, through `mise run test:agent:electron
terminal-input-resume-electron.spec.ts` under `xvfb-run -a -s "-screen 0
<size>x24" dbus-run-session`, with `DISPLAY`, `WAYLAND_DISPLAY`,
`ELECTRON_OZONE_PLATFORM_HINT`, `XDG_SESSION_TYPE` and
`HYPRLAND_INSTANCE_SIGNATURE` cleared and
`ORKESTRATOR_HOST_REACHABILITY_CHECK=off`, as in the 2026-11-28 run.
"openbox" means a wrapper started `openbox --sm-disable` on the Xvfb
display first. Sizes are the `native-resize` annotation, in DIPs.

| Screen | Window manager | `GDK_SCALE` | Spec | Runs | Window before, work area, target |
| --- | --- | --- | --- | --- | --- |
| 1280x800 | openbox | 2 | before the fix | 1 failed (resize count stayed 2) | 801x600, 640x400, 561x520 |
| 1280x800 | openbox | 2 | fixed | 4 passed | 800x600, 640x400, 1040x680 |
| 1280x800 | none | 2 | fixed | 1 passed | 800x600, 640x400, 1040x680 |
| 1280x800 | openbox | unset | fixed | 2 passed | 1278x775, 1280x800, 1038x695 |
| 1280x800 | none | unset | fixed | 1 passed | 1279x799, 1280x800, 1039x719 |
| 1920x1200 | openbox | 2 | fixed | 3 passed | 960x600, 960x600, 800x600 |
| 1920x1200 | none | 2 | fixed | 1 passed | 960x600, 960x600, 800x600 |
| 1920x1200 | openbox | unset | fixed | 1 passed | 1400x900, 1920x1200, 1160x820 |
| 1280x800 | openbox | unset | before the fix | 1 passed | — |
| 1920x1200 | openbox | 2 | before the fix | 1 passed | — |

So the fixed spec passed 8 of 8 runs at 1280x800 and 5 of 5 at 1920x1200,
each in about 38 s. The last fixed row is the case the old code already
handled: the window fits, and the target is the old 1160x820. On macOS the
fit leaves the window alone when the work area is at least 1400x900, and
the first resize still targets 1160x820. The confirming macOS run was made
on Mac A on 2026-12-06 instead of Mac B (below, "Terminal resume
on macOS"): the window fitted the 1920x960 work area untouched, and the
resizes targeted 1160x820 then 920x740.

The build pipeline re-ran the committed change on Linux host A the same day with
the same command and `--repeat-each`, with openbox throughout: 3 of 3 passed
at 1280x800 with `GDK_SCALE=2` (800x600, 640x400, 1040x680), 2 of 2 at
1280x800 with `GDK_SCALE` unset (1278x775, 1280x800, 1038x695) and 3 of 3
at 1920x1200 with `GDK_SCALE=2` (960x600, 960x600, 800x600). With these,
the first version of the fix passed 13 of 13 runs at 1280x800 and 8 of 8
at 1920x1200.

The review follow-up passed once at each resolution on Linux host A under Xvfb
with openbox and `GDK_SCALE=2`. Both runs observed a new grid for the same
terminal while input was fenced and after Resume. The requested sizes
were 1040x680 then 801x600 DIPs at 1280x800, and 800x600 then 960x600
DIPs at 1920x1200. The geometry unit test also covers both directions in
a 919x639 DIP work area.

### Terminal resume on macOS, 2026-12-06 (task 1)

On Mac A (macOS 27.2, Apple silicon, one 1920x1080 display, work
area 1920x960 DIPs; `/usr/bin/vim`, no `gh`), branch based on `main` at
`5124c9a58`. Every run was the spec alone through the repository's runner,
one worker, with the window hidden:

```bash
ORKESTRATOR_HOST_REACHABILITY_CHECK=off ORKESTRATOR_AGENT_TEST_RUN_ID=<run> \
  mise run test:logged -- --name <run> -- \
  mise run test:agent:electron terminal-input-resume-electron.spec.ts --repeat-each=10
```

The spec did not hide its window on macOS before this change. The runner
scrubs an inherited `ORKESTRATOR_AGENT_TEST_HIDDEN_WINDOWS`
(`scrubProfileEnvironment`), and the spec did not set it, so each run would
have put a window and a Dock icon on the Mac's desktop. It now sets the
variable on macOS, as `scope-proof-electron.spec.ts` and the packaged
design specs do. After the initial title loads and before the native resize,
the spec checks once that no window or Dock icon is visible (`a55a1aebd`).

| Commit | Runs | Result | Notes |
| --- | --- | --- | --- |
| `a55a1aebd` (hidden window) | 1 | 1 passed (14.3 s) | Probe run |
| `a55a1aebd` | 10 | 9 passed, 1 failed (run 7, 65.5 s) | Load average 11 to 21. The failure was flake 1320: the project stayed collapsed after a startup dialog |
| `a16fe76cc` (1320 fix) | 10 | **10 passed**, 0 flaky (122.4 s; each 11.6 to 12.1 s) | Load average 7 to 10; `output/agent-testing/resume-mac-final-x10/electron/results.json` |

Every passing run's `native-resize` annotations were the same: the window
opened at 1400x900, which fits the 1920x960 work area, so the fit left it
alone. The fenced resize targeted 1160x820 and the resumed one 920x740, and
each produced a new terminal grid for the same session. The failure was at
`openEnvironment`, before any resize. The trace showed the
`Continue without GitHub CLI` dialog opening between the spec's
expand-or-entry check and its `isVisible()` check on the expand button.
The modal hid the sidebar from role queries, so the expand was skipped.
A stand-in modal injected at that point reproduced it 2 of 2 on the old code
and passed 2 of 2 on the fix. Routine runs now open a stand-in modal at the
same point and verify that navigation recovers after dismissal.
Flake [1320](../../tests/flaky-tests/electron-and-desktop/1320-terminal-resume-environment-entry-startup.md)
has the trace, the reproduction and the fix, and is resolved. No Electron,
Vite or backend process from these runs remained afterwards.

## Needs verification

- The Electron specs under a real display on Linux ran in full on Linux host A
  on 2026-11-28 under Xvfb with openbox (Current state, "Real-display run on
  Linux host A"). The one failing case,
  `terminal-input-resume-electron.spec.ts`, was fixed in the spec on 2026-12-02
  and passed alone at 1280x800 and 1920x1200 there (Current state, "Terminal
  resume on a small screen"); a whole-suite run with it passing has not been
  made. On macOS it passed 10 of 10 runs alone on Mac A on 2026-12-06 with its
  window hidden (Current state, "Terminal resume on macOS"). On macOS
  the whole suite ran on Mac B on 2026-11-15 (Current state).
  The design canvas spec is intermittent on Linux host A (flake
  [4250](../../tests/flaky-tests/design-canvas-and-artifacts/4250-design-electron-reachability-dialog-race.md)),
  with and without this change. CI's native-menu job covers three of them under
  Xvfb; its run on this branch's pull request is still to confirm the
  `electron-cleanup.spec.ts` repair on a real display (see Current state). Until
  it has run, the repair's evidence is the headless 10-of-10 run on
  Linux host C.
- The Linux answer for `window-visibility-polls-electron.spec.ts` on the fleet
  host's display, from the same run: its `desktop-window-polls` attachment
  says whether a hidden, minimised and covered window reports `hidden` there
  (task 1's Investigation). Answered on Linux host A on 2026-11-28: all three
  paused under Xvfb with openbox (Current state). It had already run on macOS
  (the never-shown and lock-screen cases on Mac A, 2026-11-13; the
  desktop case on Mac B, 2026-11-15, where all three paused) and, on
  2026-11-13, under Xvfb with openbox in a throwaway container, where all
  three paused too. Coverage remains open for other Linux window managers,
  Windows and the scheduled CI job's Xvfb without a window manager. The
  decision in 7568 waits for a covered window to report `visible` in the
  Windows run or the first scheduled CI runs.

## Related

- 8300 (retired 2026-11-17; `git show 0265e7882:docs/todo/cross-cutting/8300-electron-suite-on-a-shared-mac-desktop.md`): the flakes (now cases 9938 to 9942 and 9949) and the desktop-focus failure message from task 1's run on Mac B, 2026-11-15.
- [0031](0031-live-provider-and-platform-qualification.md) task 8: `electron-qualification.yml`, the weekly Linux Xvfb run of the whole suite that can give task 1 its Linux answer.
- [Manual-test checklist](../manual-test/7568-manual-test-checklist.md): the human-only parts of this to-do: the Windows check of task 1 (moved 2026-11-10), the desktop observation of task 4 (moved 2026-11-11), the covered-window decision of task 1 (moved 2026-11-13), the keyboard annotation case at an idle Mac and the lock-screen case of the window-visibility spec (both 2026-11-15), and the Linux display host, one of the two Linux runs task 1 waited on (filed under 6303 task 2 until 2026-11-15; answered 2026-11-28: Linux host A).
- 6303 (retired 2026-11-15; `git show a8b89f154:docs/todo/cross-cutting/6303-window-close-during-request-throws.md`): its task 2 first asked for the display host; its own run was done on Mac B's real macOS display, and the crash it found is recorded in [process-crashes-and-kills.md](../../debugging/process-crashes-and-kills.md#7-a-native-dialog-during-a-quit-macos-sigsegv).
- [0048](../transcripts-and-observation/0048-recurring-work-qualification.md), where this was found.
- 7340 (retired 2026-11-11, see task 3 above), found in task 3's audit.
- 8015 (retired 2026-11-14), the browser-suite cases that failed on the Mac in task 4's run; its fixes are described in flakes 0484 and 0380.
- 5460 (retired 2026-11-13; `git show 17d28238c:docs/todo/cross-cutting/5460-renderer-polling-live-evidence.md`), whose Linux window-visibility run is now part of task 1.
- 4741 and 4221 (both deleted 2026-11-06) and 4222 (done; deleted 2026-11-06), found while qualifying this. To-do 4223, also found here, is done.
