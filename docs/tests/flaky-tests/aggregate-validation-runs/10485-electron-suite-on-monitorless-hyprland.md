# Electron suite on a Hyprland desktop with no monitor: four failures

- **ID:** 10485
- **Status:** open
- **Date observed:** 2026-12-22
- **Base:** `222101322`; observed head `d3019e797`.
- **Original command:** `mise run test:logged -- --name agent-electron --
  mise run test:agent:electron` (99 tests, one worker), started from an agent
  shell on Linux host B (x64, 16 cores) with the signed-in user's display
  variables (`WAYLAND_DISPLAY=wayland-1`,
  `ELECTRON_OZONE_PLATFORM_HINT=wayland`).
- **Result:** 82 passed, 4 failed, 6 skipped, 7 did not run, 1052 s.

| Test | File | Failure |
| --- | --- | --- |
| `a pull request link opens the PR pane without moving native window focus` | `pull-request-pane-electron.spec.ts:413` | `page.screenshot: Timeout 20000ms exceeded` after `fonts loaded` |
| `a local window on the gateway transport shows terminal output and recovers` | `local-gateway-transport-electron.spec.ts:860` | `Execution context was destroyed` |
| `real SIGTERM and a repeat finish Electron shutdown despite an unload veto and a slow backend` | `quit-signals-electron.spec.ts:102` | the `veto-overridden` marker was missing |
| `focus-loss diagnostics recognise another window in the same Electron main process` | `web-annotations-electron.spec.ts:2631` | the second window's `isFocused()` stayed false for 30 s |

## Rerun on a private display

The same 99 tests on private Xvfb displays (1920x1200, no window manager),
split with `--shard=1/3` to `3/3` and run at the same time under host load 50 to
80: 92 passed, 7 skipped, 0 failed. All four tests above passed.

## What is known

- **Local gateway transport: resolved, a test race.** The first window loads a
  tagged startup document, which already has the native API, and main then
  navigates it to the renderer. The spec waited only for the API, so its call
  could be lost to that navigation. `log-controls-packaged-electron.spec.ts`
  failed the same way once in ten cases on 2026-12-22. Both now wait for the
  renderer document (`e2e/agent-testing/electron-startup-document.ts`). After
  that the gateway test passed 2 of 2 and the packaged spec 15 of 15.
- **PR pane screenshot: open, cause unproven.** The main window produced no
  frame for 20 s, and the runner's own failure screenshot of it was missing
  too, while its DevTools window was captured. Read shortly after the run, every
  DRM connector was `disconnected` and Hyprland had only its `FALLBACK` output.
  A compositor that stops asking a window for frames would explain it, but this
  was not reproduced. The test passed 18 of 18 on Xvfb, leaving out one run
  broken by an edit to a Vite config file during it. It now checks the window's
  state before it takes pictures, so a stall can no longer hide that result.
- **Focus-loss diagnostics: open.** Not the case fixed in
  [10057](../previews-annotations-and-gateway/10057-focus-diagnostics-host-still-focused-under-xvfb.md).
  Wayland lets a compositor refuse a window's request for focus, which fits, but
  it was not checked.
  Checked on 2026-12-23 (`d27ab3c5f`): it failed again on a Hyprland desktop
  with a monitor and a locked session, and on a private headless sway, unlocked.
  On a private X11 display (rootful Xwayland, no window manager) it passed, with
  the rest of its file. So it fails on native Wayland, whatever the monitor or
  the lock; how the compositor answers the request was not traced.
- **Quit signals: open.** No cause established.

## Next evidence

Run these specs on a private display, as
[agent-testing.md](../../../development/agent-testing.md#electron-specs-and-their-display)
asks. If one fails there, the desktop is not the cause. On a Wayland desktop,
record `hyprctl monitors` and `hyprctl locked` with the failure.

## Recurrence (2026-12-23), with a monitor attached

Base `0fc289553933619d741a145f9b25f690f543647b`, branch
`keep-awake-toggle-900a12e06478-r1`, on a Hyprland laptop whose screen is on
(`eDP-1`, 1920x1080, scale 1.25), so a missing monitor is not needed for the
focus failure.

- `focus-loss diagnostics recognise another window in the same Electron main process`
  failed in `mise run test:agent:electron` at `5dcab3d53`: the second window's
  `isFocused()` stayed false for 30 s. It failed the same way on a private
  headless sway display with Electron on native Wayland, and passed on the same
  kind of display with Electron on X11 (`WAYLAND_DISPLAY` and
  `ELECTRON_OZONE_PLATFORM_HINT` removed). The failure follows native Wayland,
  not the desktop.

## Settlement (2026-12-31)

How the tests were run is in the
[group index](0000-index.md#settlement-of-2026-12-31).

| Test | Owner | Now |
| --- | --- | --- |
| The pull request pane screenshot, focus-loss diagnostics and quit signals | `e2e/agent-testing/{pull-request-pane,web-annotations,quit-signals}-electron.spec.ts` | **Not run:** needs an Electron desktop. |
| `a local window on the gateway transport shows terminal output and recovers` | `e2e/agent-testing/local-gateway-transport-electron.spec.ts` | Fixed on 2026-12-22, as recorded above. |

**Still missing:** the pull request pane, focus-loss and quit-signal Electron
tests were not run: they need an Electron desktop.
