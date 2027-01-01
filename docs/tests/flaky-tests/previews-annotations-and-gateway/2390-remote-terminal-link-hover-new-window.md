# Remote terminal link hover lost in a newly opened window

- **ID:** 2390
- **Status:** resolved
- **Date observed:** 2026-11-01
- **Test:** `a remote terminal link opens the native localhost forward in a
  separate browser` in `e2e/agent-testing/service-preview-electron.spec.ts`.
- **Original command:** `ORKESTRATOR_AGENT_TEST_RUN_ID=d5ab-final-full-2 bunx playwright test --config e2e/agent-testing/playwright.electron.config.ts service-preview-electron.spec.ts --workers=1`,
  on Linux, branch `preview-flakes-d5abda30c5f5-r1` from `main` at
  `93b99bfba`. One worker, other builds on the host; Electron on a private
  Xvfb display inside a private, loopback-only network namespace. Found while
  working on [0620](0620-service-preview-keyboard-picker-register-item.md) and
  [0622](0622-service-preview-window-close-remote-release.md) (to-do 0042,
  task 11).
- **Failure:** after the mouse moved over the link,
  `expect(locator).toHaveClass(/xterm-cursor-pointer/)` on
  `#external-preview-terminal .xterm-screen` received `xterm-screen`. In one
  run the hover matched, but the Ctrl+click then opened nothing (the captured
  `shell.openExternal` list stayed empty).
- **How often:** the complete owner failed this test in 2 of 4 runs; one of
  those failures came from the host-reachability dialog that 0620's fix turns
  off. Run alone, unchanged, it failed 4 of 4. It does not meet the
  registry's "passes alone" rule; it is recorded here because it fails the
  owning file intermittently and has a single cause.
- **Cause:** two races with the start of the second window the test opens:
  - **A startup dialog.** "GitHub CLI Not Found" opens in every new
    agent-test window once its host-tool check finishes
    (`dismissStartupDialogs`). While it is open, the Radix modal turns off
    pointer events on the page. The trace shows the handler clicking
    **Continue Without GitHub CLI** during the Ctrl+click, about a second
    after a successful hover. xterm had lost the link hover, and a move to the
    same point did not restore it.
  - **An early measurement.** Measured straight after the terminal was
    created, `.xterm-viewport` was still `position: static` (xterm's
    stylesheet not yet applied in the new window). The screen sat at y=96
    instead of y=4, so the hover point (y=106) fell outside the 100-pixel
    terminal host; `elementFromPoint` there returned one of the app's SVG
    icons.
- **Fix (2026-11-01):** the test waits up to 15 seconds for that dialog to
  appear, using a page-side `waitForFunction` (a locator wait would let the
  dismiss handler close it first and then wait out its timeout), and for no
  dialog to be open. It then measures the terminal again and hovers until
  xterm shows the link pointer, within 15 seconds. The Ctrl+click is sent
  once, as before; no assertion on the forward was relaxed.
- **After the fix:** alone, 5 of 5, and 3 of 3 on two pinned CPU cores; the
  complete owner passed 18 of 18 in both runs that followed.

## Recurrence (2026-12-23)

- **Command:** `mise run test:agent:electron` in the "Electron qualification"
  workflow ([run 51460893016](https://github.com/orkestrator-ai/orkestrator-v2/actions/runs/51460893016)),
  `ubuntu-latest` under Xvfb, one worker, at `4b5a1b49b` on branch
  `machine-settings-check-c291cb041a6d-r1`. Base commit `a2c24ed51`, which
  contains the fix above (`8c9869bf7`).
- **Failure:** the hover never showed the link pointer within 15 seconds. The
  trace shows the first try measured the screen low again (y=106). The nine
  later tries all moved to the same point (y=14), and none got the pointer.
- **Elsewhere:** the test passed in the same workflow on `a2c24ed51`
  ([run 51456897650](https://github.com/orkestrator-ai/orkestrator-v2/actions/runs/51456897650))
  and in the whole owning file on a Mac.

## Resolution (2026-12-23)

- **Root cause:** the retry could not work. xterm's `Linkifier` looks for a
  link only when the pointer enters another cell, and asks its link providers
  afresh only when the row changes. Once one hover on a cell is lost, moving
  to the same point again does nothing, so a single lost hover failed every
  later try. What took the first hover in this run is not established: the
  trace holds no page snapshots.
- **Fix:** each try now moves to the row below the link first, then onto the
  link, as a real pointer would. No assertion or timeout changed.
- **Reproduced:** yes. A temporary step before the retry loop hovered the link
  and then sent the terminal a `mouseleave`, so the hover was lost with the
  pointer still on its cell. With the old loop the test failed as recorded;
  with the new loop it passed under the same step (macOS, `-g "remote terminal
  link"`, one run each).
- **Regression step (2026-12-24):** the test now does this itself on every run.
  Once the link shows the pointer, it sends the terminal screen a `mouseleave`
  and hovers again. With the old same-point loop that second hover failed (one
  run); with the new loop the test passed 3 of 3 (macOS, `-g "remote terminal
  link" --repeat-each 3`).
- **Stress:** none run; the evidence is the controlled reproduction above.

## Recurrence and resolution (2026-12-31): the stylesheet lands between hover and click

- **Observed:** `mise run test:agent:electron` in the Test step of a review of
  `23a195d54`. Both hovers showed the link pointer, the Ctrl+click was sent, and
  `shell.openExternal` was never called. The trace has the screen at y=96 for both
  hovers, so xterm's stylesheet was not in yet, 0.1 s before the click.
- **Root cause:** in the test. It makes its terminal without the component that imports
  `xterm.css`, so the styles come from the app's idle preload, at any time. When they
  apply, the screen moves from y=96 to y=4. xterm drops the link then, and the click goes
  to the cell it saw last, for which it does not look again. In the app a terminal always
  comes with that component.
- **Fix:** the test imports `PersistentTerminal.tsx` before it makes the terminal, and
  checks that the styles apply before it hovers. No assertion or wait was relaxed.
- **Reproduced:** yes. With the stylesheet switched off after the terminal was made and on
  again between the hover and the click, the old test failed 2 of 2 at the same line with
  the same message. Unforced, the styles arrived about 0.12 s after the click in 2 of 4
  runs. With the fix 3 of 3 passed (all on Linux, private Xvfb display).
