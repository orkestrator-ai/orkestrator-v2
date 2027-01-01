# Ubuntu lost the Electron target while closing DevTools

- **ID:** 10369
- **Status:** resolved
- **Test:** `a real window sends its startup markers to the main process and none of its logger lines`
- **File:** `e2e/agent-testing/renderer-log-boundary-electron.spec.ts:345`

## Observation (2026-12-15)

PR #2843, base `36cd8cd68`, [job 152561835311](https://github.com/orkestrator-ai/orkestrator-v2/actions/runs/49550132526/job/152561835311), Ubuntu Xvfb, one worker. 24 passed, one failed in 2.8 min. The third repetition reported `electronApplication.evaluate: Target page, context or browser has been closed` at the call closing DevTools after inspector capture.

```sh
xvfb-run -a mise run test:logged -- --name native-menu-linux -- bunx playwright test --config e2e/agent-testing/playwright.electron.config.ts application-menu-electron.spec.ts electron-cleanup.spec.ts renderer-log-boundary-electron.spec.ts --repeat-each=5 --retries=0
```

The following two repetitions succeeded. Ubuntu job 153136531196 on #2852 also reported `PASS native-menu-linux (187.2s, 5239 output bytes)` on December 16 with the same spec. This differs from the destroyed-window exception in 9939 and the quit deadline in 9984. The log does not establish whether the process exited or its debugging connection closed. Preserve the failure and collect the main-process exit code and signal if it recurs. No isolated rerun on Linux host B (x64, 16 cores) because this host lacks Xvfb and a shared display cannot be used.

## macOS investigation (2026-12-16, still open)

Base `fc552f5ce`, macOS arm64, Electron 45.4.1. The [0470](0470-electron-launch-title-timeout-under-load.md)
baseline passed both inspector runs under contention. The spec already
records the process exit. Added a marker before failure cleanup so an
exit observed before the test asked Electron to quit can be identified.
After that change the command below passed 15/15 tests in 297.3 s,
including 6/6 in this file and 3/3 inspector captures and closes.

```sh
ORKESTRATOR_HOST_REACHABILITY_CHECK=off ORKESTRATOR_AGENT_TEST_RUN_ID=c28e-boundary-relay mise run test:logged -- --name boundary-relay -- bunx playwright test --config e2e/agent-testing/playwright.electron.config.ts renderer-log-boundary-electron.spec.ts relayed-events-electron.spec.ts --workers=1 --repeat-each=3 --retries=0
```

No target loss in five attempts. The fixture launches the Electron CLI,
which forwards a normal exit code and prints a child signal on stderr.
On an Ubuntu Xvfb recurrence preserve both the trace and
`electron-diagnostics.txt`. Check the exit code, any signal line and the
cleanup marker together. An exit observed after cleanup begins is ambiguous
(see the controlled exit in [9929](9929-windows-native-menu-devtools-app-closed.md)).
The original report does not establish a crash or a close-order defect.

## Recurrences (2026-12-22)

Three `ubuntu-latest` runs, each losing one repetition of this test at the
`closeDevTools()` evaluate: 50943767553 (`d118e00df`), 50876965971
(`6fcfe85ca`) and 50906014826 (`43210e175`). `electron-diagnostics.txt` records
`SIGTRAP` in all three, so Electron crashed; the connection was not the first
thing to go.
`mise run flaky:recurrence -- 10369 --base 2dd4df2d8 --registry-ref origin/main`
answered "open".

## Resolution (2026-12-22)

- **Root cause:** Playwright's `evaluate` ran as a V8 interrupt while the
  DevTools contents was notifying its observers, and `closeDevTools()` destroyed
  that contents. Chromium stops the process on
  `CHECK(!observers_.is_notifying_observers())`. The stack is in
  [9929](9929-windows-native-menu-devtools-app-closed.md#recurrences-and-cause-2026-12-22-still-open-for-windows).
  It is a test problem: the product never calls `closeDevTools()`.
- **Fix:** `closeDevToolsWindows` in `e2e/agent-testing/electron-devtools.ts`
  closes from `setImmediate` and waits for `devtools-closed`.
- **Reproduced:** yes, outside the spec — a script with the same two calls
  crashed in 16 of 20 launches, and other runs of it gave CI's SIGTRAP. With
  the close deferred, 0 of 40 crashed.
- **Stress:** the workflow's Linux command (`--repeat-each=5 --retries=0`) on a
  private Xvfb passed 25 of 25, including five of this test.
