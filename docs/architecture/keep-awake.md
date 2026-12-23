# Keep awake

The desktop title bar has a flame between the alerts icon and the agent info
button. While it is lit, the computer the desktop app runs on does not go to
sleep on its own; while it is out, the computer sleeps as normal. It is a
manual switch: nothing turns it on because agents are working.

## What it promises

- **One computer.** It acts on the computer running the desktop app, whichever
  machine's workspace the window shows. The tooltip says so. A browser or a
  phone has no switch.
- **The system, not the screen.** Electron's
  `powerSaveBlocker.start("prevent-app-suspension")` keeps the system running
  and lets the screen turn off and lock.
- **Idle sleep only.** Closing the lid, an empty battery or choosing Sleep can
  still put the computer to sleep. The tooltip names the lid and the battery.
- **Only while the app is open.** Quitting releases it. The choice is saved, so
  the next start turns it on again.

## Who owns the state

Electron's main process does (`apps/desktop/electron/keep-awake.ts`), because
only main can hold the blocker and the switch must outlive any window. The
backend is not involved.

| Part | Where |
| --- | --- |
| Channel names and types | `packages/protocol/src/keep-awake.ts` |
| Blocker, saved choice, release on quit | `apps/desktop/electron/keep-awake.ts` |
| IPC handlers and the preload API (`window.orkestrator.keepAwake`) | `apps/desktop/electron/keep-awake-ipc.ts` |
| Window state and messages | `apps/web/src/hooks/useKeepAwake.ts` |
| The flame | `apps/web/src/components/layout/KeepAwakeButton.tsx`, motion in `apps/web/src/index.css` |

A window reads the state when it mounts and follows `changed` broadcasts, which
go to every window. Requests run one at a time in main, so two windows cannot
start two blockers. The control is absent when the preload API is.

When that first read fails, the state is unknown, not off: the button is dimmed,
has no pressed state and is named "Check whether this computer is kept awake".
A click reads again and switches nothing; a broadcast also makes it known. A
broadcast takes down any keep-awake message in the window, because the switch
has changed since.

In a narrow window the switch is in the tools popover, which stays open on its
click: the flame there is the only sign that it worked.

The choice is `keep-awake.json` in the desktop's data directory. It is written
at the click, not at quit, so a crash or an update keeps it. A missing or
unreadable file means off.

When it cannot be written, the switch still changes and the answer carries
`unsaved`. The window that asked warns that the next start may use the earlier
choice.

## When it cannot be turned on

The flame stays out and a message says that it could not be turned on, and why:

- `refused`: Electron did not start the blocker.
- `no-service` and `unknown-service`: Linux only, see below.

A click that fails saves "off". A restore that fails at startup keeps the saved
"on", tells the first window that asks, and tries again at the next start.

### Linux needs a session service

Measured with Electron 45.8.2 on private D-Bus sessions with stand-in services:
Electron asks `org.gnome.SessionManager` when it is running, otherwise
`org.freedesktop.PowerManagement`. It starts neither, and does not ask
`org.freedesktop.ScreenSaver` or systemd-logind. With neither service running
it asks nobody, yet `powerSaveBlocker.isStarted()` still returns true, so the
flame would light for nothing.

Main therefore checks whether either service is on the session bus before it
starts the blocker. It asks with `busctl`, and with `dbus-send` when `busctl` is
missing or fails. When neither service is there, the switch reports
`no-service`. When neither tool gives an answer, it reports `unknown-service`
and stays off: Electron's own answer cannot tell the two cases apart.

Desktops that run only a compositor, such as Hyprland or Sway, usually have
neither service, so the switch refuses there. Holding a
`systemd-inhibit --what=sleep` lock instead would work on them, but it also
blocks a suspend the user asks for, so it is not built.

## Motion

The flame animates `transform` and `opacity` on two HTML boxes, so the
compositor can run it without repainting the title bar. It pauses while the
window is hidden. Under reduced motion or forced colors it is lit but still. The
button is a toggle named "Keep this computer awake" with `aria-pressed`.

## Tests

- `apps/desktop/tests/keep-awake.test.ts`: blocker, saved choice, quit, refusal
  and the Linux check, with a fake `powerSaveBlocker`.
- `apps/desktop/tests/main-keep-awake-wiring.test.ts`: main builds the switch,
  hands it to IPC and restores the choice before the first window.
- `apps/web/src/components/layout/KeepAwakeButton.test.tsx` and
  `e2e/KeepAwake.spec.ts`: the control, its messages and its motion.
- `e2e/agent-testing/keep-awake-electron.spec.ts`: a real Electron process with
  two windows.

None of them puts a computer to sleep. That check is in the
[manual-test checklist](../todo/manual-test/7568-manual-test-checklist.md#cross-cutting).
