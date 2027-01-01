# SIGHUP quit took over five seconds on a loaded Mac (`quit-signals-electron.spec.ts`)

- **ID:** 10480
- **Status:** open
- **Date observed:** 2026-12-22
- **Base:** `22210132201238a9472d022a82e2699baa8ea5ef`.
- **Observed head:** branch `interactive-visuals-b7c32e060471-r2`. It adds one
  WebRTC policy call when the main window is created and changes nothing on the
  quit path.
- **Test:** `real SIGHUP and a repeat finish Electron shutdown despite an unload
  veto and a slow backend` in `e2e/agent-testing/quit-signals-electron.spec.ts`
  (line 28).
- **Failure:** `expect(quitMs).toBeLessThan(5_000)` at line 101, received
  6245.135917. The exit code and signal were already checked and correct.
- **Original command:** `mise run test:logged -- --name agent-electron -- mise
  run test:agent:electron`, one worker, on macOS, beside `mise run test` and the
  backend artifact tests: 2 failed, 12 skipped, 85 passed in 23.3 minutes. The
  other failure is not a flake (it fails every time, on `main` too).
- **Alone:** `mise run test:agent:electron --
  pull-request-pane-electron.spec.ts quit-signals-electron.spec.ts` a few minutes
  later: both quit-signal cases passed.

## Hypothesis (unproven)

The backend stand-in is slow on purpose and quitting may wait 3 seconds for it,
which leaves 2 seconds for everything else. The one-minute load average was still
25 shortly after the run, so the remaining steps may only have been slow.
Not reproduced.

## Investigation (2026-12-30, stays open)

Base `575588b6d`, a 16-core x64 Linux machine, load average 20 to 50 from other work.

The quit cases passed 9 of 9 for each signal on Linux. The 6.2 s was on a loaded Mac, where 3 of the
5 s are the app's deliberate wait for a slow backend. Needs the time of each quit
step from a Mac.
