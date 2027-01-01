# Application menu case: the Electron window never appeared within 30 s (`e2e/agent-testing/application-menu-electron.spec.ts`)

- **ID:** 9938
- **Status:** resolved
- **Date observed:** 2026-11-15
- **Test:** `Help offers Open Developer Tools only while a renderer has debug logging on`
- **File:** `e2e/agent-testing/application-menu-electron.spec.ts:30` (line 30 at `a8b89f154` and now)
- **Original command:** `ORKESTRATOR_TEST_GROUP_TIMEOUT_MS=5400000 ORKESTRATOR_AGENT_TEST_SHOWN_WINDOWS=1 mise run test:logged -- --name t2181-mac-b-electron -- mise run test:agent:electron`,
  for to-do [2181](../../todo/cross-cutting/2181-dev-test-electron-opens-on-the-linux-desktop.md) task 1 (pull request #2288), observing branch base `a8b89f154`.
- **Worker configuration:** macOS 27.2 arm64 on Mac B (MacBook Pro, Apple M5 Max, 18 cores; the built-in display and two 6016x3384 external displays), Electron 45.2.3, Playwright 1.65.0, one worker, windows shown on the unlocked real display. The user's production Orkestrator was the front application and other builds kept the host heavily loaded (load averages 79 to 169 between runs).
- **Failure:** `electronApplication.firstWindow` timed out after 30 s: the
  fixture's Electron never reported its first window. Suite counts: 37 passed, 38 skipped, 7 failed, 952.6 s, plus `Worker teardown timeout of 120000ms exceeded` after the seeded preview case.
- **Isolated rerun:** after rebasing onto `47110af03`, the case alone
  (`application-menu-electron.spec.ts:30` through the same Electron config)
  passed. Its exact run ID was not recorded.
- **Evidence:** the run's compressed failure log, `t2181-mac-b-electron.log.gz`, was kept in a temporary `orkestrator-test-run.*` directory on Mac B and was not re-read for this case; the observation is as recorded in 2181's Current state ("Real-display run on Mac B") and in to-do 8300 (retired).
- **Recurrence check:** not a recurrence of an existing case. The same test
  has [9929](9929-windows-native-menu-devtools-app-closed.md) (open: Electron closing
  right after DevTools opened on Windows CI) and
  [9935](9935-linux-native-menu-devtools-open-poll.md) (resolved: DevTools not
  reported open on Linux CI); both are later in the case than a window that
  never appeared. `mise run flaky:recurrence -- 9935 --base a8b89f154 --registry-ref origin/main`
  answers "base predates fix 6302f96c69".
- **Hypothesis (unconfirmed):** host load. The window wait was 30 s, and
  Electron started under load averages above 79. Since this run,
  `6302f96c6` (#2306) gave this launch and its `firstWindow` a 60 s
  watchdog and the title wait 60 s; whether that is enough on a loaded
  shared Mac has not been observed, so the case stays open.

## Resolution (2026-12-08)

`mise run flaky:stale -- --group electron-and-desktop` listed this case (last
observed 2026-11-15, owning file changed since); it has not recurred.

- **Root cause:** Electron's start, from launch to its first window, took
  longer than Playwright's 30 s `firstWindow` default at load averages of 79
  to 169 on 18 cores. Nothing in the test raced.
- **Fix:** `6302f96c6` (#2306) gave this spec's `electron.launch` and both
  `firstWindow` waits a 60 s watchdog
  (`application-menu-electron.spec.ts:63` and `:158`). They wait on real
  signals, so the figure only bounds a hang. This is a raised timeout, which
  is weaker evidence than a fix to a race.
- **Reproduced:** no — the recorded load cannot be held on purpose, and this
  spec shows its windows on macOS, which this sweep does not run here.
- **Stress:** Seven runs of `.github/workflows/electron-qualification.yml` (the whole `mise run test:agent:electron` suite under `xvfb-run` on `ubuntu-latest`, one worker) ran between 2026-11-25 and 2026-12-07 (runs 45517819970, 46091207436, 46450708732, 47592531531, 47639200085, 47649684107 and 47853451976; the 2026-11-30 and 2026-12-07 ones are the weekly schedule on `main`). Their `results.json` artifacts, read for this sweep, show this test passing in all seven, first attempt, no retries. The pull request workflow `native-application-menu.yml`
  runs this spec five times per platform; in its runs from 2026-11-24 to
  2026-12-07 the only failed jobs were the later DevTools-closed symptom of
  [9929](9929-windows-native-menu-devtools-app-closed.md) and the separate
  [Windows cleanup observation](#windows-cleanup-observation-2026-12-06),
  with no first-window timeout. Two full `test:agent:electron` runs on a shared macOS host at load averages 20 to 30 list their failures, and this test is not among them: the UI-performance 1003 run of 2026-12-07, recorded in [1303](../previews-annotations-and-gateway/1303-vite-hmr-preview-fails-alone.md), and the UI-performance 2002 run of 2026-12-08, recorded on that branch (`ui-performance-startup-c9c40530f180-r1`, not yet on `main`). Those runs were not made in this sweep.

Reopen if the first window misses the 60 s watchdog at a load average below
the host's core count.

## Windows cleanup observation (2026-12-06)

The same qualification workflow also recorded a failure in
`bounded cleanup stops a real Electron close blocked by before-quit`
(`e2e/agent-testing/electron-cleanup.spec.ts:77`).

- **Original command:** `native-application-menu.yml` run 47596047870, job
  `Native menu (windows-latest)` (145913141863):
  `mise run test:logged -- --name native-menu-windows -- bunx playwright test --config e2e/agent-testing/playwright.electron.config.ts application-menu-electron.spec.ts electron-cleanup.spec.ts --repeat-each=5 --retries=0`
  on pull request branch `launch-path-b01dddf990d3-r1` at `4a93054d09af`
  (merge base with `main` `cd59fada5d`), one worker.
- **Failure:** repetition 4 of 5 (artifact `…-repeat3`):
  `expect(await readFile(attempted, "utf8")).toBe("blocked")` received `""`.
  The earlier assertions in the test passed: the helper process was in the
  owned tree, `closeElectronWithin(app, 500)` answered `killed`, within 10 s.
  Suite counts: 14 passed, 1 failed (1.6 min).
- **Later runs:** the next three runs of the same workflow on that branch
  (47638979933 at `b8282262c9`, 47639011004 at `1f3e23114c`, 47639035979 at
  `e79c926952`) passed every job, Windows included. The owning file was not
  rerun alone; this sweep has no Windows host.

The empty marker is consistent with the 500 ms bounded kill landing between
the fixture's file creation and write. The timing has not been measured.
A passing Windows run of `electron-cleanup.spec.ts` alone is required before
registering the failure as a flake.

A recurrence trace could show when the close reached `before-quit`.
Opening the marker's descriptor at fixture startup would remove the
create-before-write window, while starting the deadline after a
`before-quit` acknowledgment would change what the test measures.
