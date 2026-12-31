# Pane switch: the terminal's size was recorded before its font arrived

- **ID:** 10931
- **Status:** resolved
- **Test:** `switching panes on a phone keeps each pane's scroll position and the terminal's size`
- **File:** `e2e/PaneBreakpoint.spec.ts`
- **Date observed:** 2026-12-31
- **Base:** `e8955630f`

The nightly run on macOS failed at phone size: the test expected 44 x 37 and
read 43 x 35 until its 120 s limit. The file failed the same way when run
alone, with the same numbers. Host load was high. The run the night before, on
`e08e6a906`, passed. The report of the failure gave neither the command nor the
worker count, for the nightly run or for the rerun, so they are not known.

## Resolution (2026-12-31)

- **Root cause:** the test, not the app. A terminal opens in a fallback font
  while the bundled one downloads, and is refitted when that arrives
  (`apps/web/src/lib/terminal-fonts.ts`). On macOS the fallback's rows are 19 px
  high and the bundled font's 20 px. In the same 390 x 710 pane that is 44 x 37
  before and 43 x 35 after. The test took the first size below 80 columns as
  the final one, so it could record the fallback's size. 43 x 35 is the right
  size.
- **No resize on a pane switch.** A frame-by-frame log of size, pane box and
  font state showed one change, right after the font loaded, whether the pane
  was hidden or shown at that moment. With the font loaded, 121 phone widths
  (320 to 440 px) kept their size when the terminal was shown and hidden again.
- **Not a recent regression.** The log on `e08e6a906` shows the same change, with
  the wrong size in place for about 200 ms on both commits, and the same forced
  failure. Between the two commits the pane and terminal components changed
  only in how tabs close.
- **Fix:** the test holds the font back, releases it while the pane is hidden,
  and waits until the terminal has the size that a second terminal, opened with
  the font loaded, fits to in the same pane
  (`window.fittedBreakpointTerminalSize` in the fixture). Every run now goes
  through the late-font order. After each switch it waits three frames before
  reading the size once: a refit runs on the frame after a switch, and the
  earlier read could come before it. No timeout or tolerance changed.
- **Added in review:** the app's stylesheet prefers an installed copy of the
  font, which needs no download to hold back. The test now removes those
  `local()` sources from the stylesheet and waits until both font requests are
  held. It also records every resize of the terminal from the settled size on
  (`window.recordBreakpointTerminalResizes`), so one that is undone before the
  size is read fails it too.
- **Same race elsewhere:** the Nerd Font icon cases in `e2e/StartupShape.spec.ts`
  recorded the columns once the font was usable, which can be a frame or two
  before the refit. They wait for the fitted size too. They were not seen
  failing.
- **Reproduced:** yes — delaying the two text fonts by 1 s made the old test
  fail with exactly 44 x 37 expected and 43 x 35 received, on both commits. The
  new test holds the fonts itself and passes.
- **Still catches a real resize:** the new test failed against each of four
  temporary faults in the app: the hidden pane 60 px shorter, the shown terminal
  shorter than the hidden one, no refit for a font that arrives while hidden,
  and no fit at all while hidden. This was before the additions made in review.
- **Stress:** two runs, both before the additions made in review. They served a
  fixture built beforehand (`ORKESTRATOR_E2E_FIXTURE_SERVER=prebuilt`) and also
  set a line reporter and an output folder, which are left out here.
  - `mise run test:browser:files -- e2e/PaneBreakpoint.spec.ts --project=mobile-chromium --grep "switching panes" --workers=3 --repeat-each=30 --retries=0`
    passed 30 of 30 (37.2 s), with no added load.
  - `bun scripts/test-under-contention.ts --burners 12 --duration 240 -- mise run test:browser:files -- e2e/PaneBreakpoint.spec.ts e2e/StartupShape.spec.ts --grep "switching panes|Nerd Font icon" --workers=4 --repeat-each=15 --retries=0`
    passed 75 (48.4 s): this test 15 of 15 and the icon cases 60 of 60. The 15
    skips are this phone-only test in the desktop project.

  The 18-core host was shared, with a load average near 40 during both.
  Chromium on macOS only; not run on Linux or in WebKit.
