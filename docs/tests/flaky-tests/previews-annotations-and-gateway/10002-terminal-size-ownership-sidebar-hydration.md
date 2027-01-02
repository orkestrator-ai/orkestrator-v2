# The shared terminal browser check can start with an empty project sidebar

- **ID:** 10002
- **Status:** resolved
- **Observed:** 2026-11-19 on `terminal-dimensions-cbc4f770a47d-r1`, base
  `0007f0e669b0f9ac0c1abc215ff466c17c3bfc07`, tested fix `665a5aaa0`.
- **Test:** `the client the user last interacted with sets a shared terminal's size, and both see its output`
- **File:** `e2e/agent-testing/terminal-size-ownership.spec.ts`
- **Original command:** `ORKESTRATOR_AGENT_TEST_PROFILE=address-size-cbc4f770 ORKESTRATOR_AGENT_TEST_RUN_ID=address-size-cbc4f770-final mise run test:logged -- --name address-size-two-client -- mise run test:agent:browser -- terminal-size-ownership.spec.ts terminal-mobile-panes.spec.ts --workers=1`
- **Configuration:** one headless Chromium worker on Linux, against a disposable
  local dev profile. The component browser suite was running concurrently.
- **Failure:** the desktop sidebar rendered “No projects yet” and the seeded
  project did not appear within 30 seconds, although the setup commands found
  the fixture and started the environment. Playwright reported 1 passed, 1
  failed in 141.2 seconds. Failure capture also exceeded the trace sanitization
  bound. Logged diagnostics were saved at
  `/tmp/orkestrator-test-run.1Q61gf/address-size-two-client.log.gz`.
- **Isolated rerun:** `ORKESTRATOR_AGENT_TEST_PROFILE=address-size-owner-proof ORKESTRATOR_AGENT_TEST_RUN_ID=address-size-owner-proof mise run test:logged -- --name address-size-ownership-only -- mise run test:agent:browser -- terminal-size-ownership.spec.ts --workers=1 --trace off`.
  The owning file passed on the same commit using a fresh disposable profile
  (1 passed, 42.2 seconds for the logged command). Tracing was disabled to
  keep failure capture inside the sanitization bound.
- **Open question:** the fixture was visible through direct backend commands,
  but the desktop sidebar had no projects. The browser's project hydration
  path needs reproduction before attributing this to a missed update or adding
  test synchronization.

## Sweep note (2026-12-08)

Stays `open`. Checked by the flake sweep of this group on `main` at `922113751`: `mise run flaky:stale -- --group previews-annotations-and-gateway`, then the commits after the last observation.

- **Checked:** The owning spec changed in #2478 and #2533 after the observation. #2558 (`2478cf993`) keeps an environment listed while a list read is in flight; this case's empty list was of projects, so that change is not shown to address it.
- **Tried:** Not run in this sweep: it needs a real-stack `dev:test` profile.
- **Needed:** the sidebar's project-list reads and events in a failing run, to show whether the list was read before the fixture project existed and never refreshed.

## Sweep note (2026-12-16)

Linux, base `fc552f5ce`, `ORKESTRATOR_HOST_REACHABILITY_CHECK=off`. Passed 1/1 with two clients on the isolated credential-free fixture. `ORKESTRATOR_AGENT_TEST_PROFILE=flake-f848 ORKESTRATOR_AGENT_TEST_RUN_ID=f848-gw mise run test:logged -- --name gw --show-output -- bunx playwright test --config e2e/agent-testing/playwright.browser.config.ts browser-gateway.spec.ts terminal-size-ownership.spec.ts --workers=1 --grep 'host picker creates|capped file tree|persisted diff baselines|the client the user last'` (two passed, three failed, trace exceeded sanitizer bound). No empty project list here. The desktop picker failure in that run had not finished importing the app, which is different from rendering an empty list. Need project snapshot and change event ordering when the sidebar actually shows zero projects.

## Resolution (2026-12-30)

Base `575588b6d`, a 16-core x64 Linux machine, load average 20 to 50 from other work.

- **Root cause:** at the observed base the sidebar showed "No projects yet" whenever it had
  no projects, also when its first read had failed or not finished, and nothing
  read again. Since `517e2ae0c` (#2684) that text appears only after a read that
  answered with none.
- **Fix:** `517e2ae0c` (#2684), on `main` since 2026-12-07. No change here.
- **Reproduced:** yes, for the symptom — losing the first project read leaves the old
  text in place for good; present code recovers from one lost read by itself, and
  after more says "Could not load projects" with Retry. Why the read failed in
  the recorded run was not kept.
- **Stress:** `terminal-size-ownership.spec.ts` passed 7 of 7 with 0 retries.

## Reopened: the first command runs at 80 columns, 2027-01-01

**Base.** `6a9b00ca9cdcdf44a81ce2834b3de04a99928505`, branch
`fix-report-acceptance-725fc4d89160-r1` at `c121c5aac9`.
`mise run flaky:recurrence -- 10002` called it a real recurrence, so the case is
open again. The test is the same; the symptom and cause differ from the empty
sidebar above, which did not return.

A build pipeline's Test step ran `mise run test:agent:browser:isolated` on macOS,
three profiles side by side (1,042 s). The test failed at line 210,
`expect(desktopSize!.cols).toBeGreaterThan(100)`, with 80 received. Its profile
finished with 56 passed, 147 skipped and this one failed; the other two had no
failure (23 and 18 passed). It was not rerun alone. The same command had passed this
test twice on the branch that day, at `b6930b3880` and `b20e5906cb`. Only two
files of this registry differ between `b20e5906cb` and the failing commit.

**The trace shows the command reaching the shell before its size.** Times are
milliseconds on the trace's clock. Requests are listed at their recorded time.

| Time | Event |
| --- | --- |
| 744,364 | The desktop creates the terminal session with 80 columns and 24 rows. |
| 744,428 | It sends its real size, 120 by 38. The answer is `delivered: false`, because the shell has not started. |
| 744,495 | It starts the shell. That request takes 339 ms. |
| 744,538 to 744,747 | The test clicks the terminal, types `echo DESKTOP-1; stty size` and presses Enter. |
| 744,799 | The typed line is sent and delivered. |
| 744,826 | The size is sent again and applied, 28 ms after the line. |
| 744,937 | The output holds `24 80`. The line was echoed before the shell's first prompt. |

**Cause.** `create_local_terminal_session` stores the size it was given, and
`start_local_terminal_session` starts the shell with it. A resize that arrives in
between finds no process and is dropped (`resizeTerminalSession` in
`registry-terminal.ts`), so the shell starts at 80 by 24 until the renderer resizes
it again. A command typed in that gap sees the old size. The test waits for the
terminal to be visible, not for an applied resize.

**Needed.** Decide where to close the gap. Keeping the size of a resize that arrives
before the start, and starting the shell with it, would also help a user who types
ahead. Waiting in the test for an applied `local_terminal_resize` would only hide it.

**Not caused by the branch.** It changes how a refused Fix report is handled and
shown. It changes no terminal code and not this browser test. No test was changed.

## Same cause in the phone pane test, 2027-01-01

**Base.** `6a9b00ca9cdcdf44a81ce2834b3de04a99928505`, branch
`fix-report-acceptance-725fc4d89160-r1` at `6dc0681505`.
`mise run flaky:recurrence -- 10002` called the case open.

- **Test:** `a shell in a hidden phone pane keeps working and its size while away, and shows the result on return`
- **File:** `e2e/agent-testing/terminal-mobile-panes.spec.ts`

The next Test step ran the same command (772 s). The shared terminal test passed, and
this one failed at line 258, `expect(whileAway).toEqual(onScreen)`: the first size read
was 80 by 24 and the later one 43 by 33. Its profile finished with 56 passed, 147
skipped and this one failed. It was not rerun alone. It had passed in the three earlier
runs on the branch that day, the last at `c121c5aac9`; only two files of this registry
differ between that commit and the failing one.

The later size is the right one. The first command ran before the shell had its size:

| Time | Event |
| --- | --- |
| 489,662 | The page creates the terminal session with 80 columns and 24 rows. |
| 489,852 | It sends the real size, 43 by 33. The answer is `delivered: false`. |
| 490,281 | It starts the shell. That request takes 295 ms. |
| 490,526 to 490,553 | The test types `echo PID=$$; stty size` and presses Enter. |
| 490,576 | The typed line is sent and delivered. |
| 490,618 | The size is sent again and applied, 42 ms after the line. |

No resize was sent while the pane was hidden: the check for that, two lines earlier,
passed. The cause and what is needed are those of the section above.

**Not caused by the branch**, which changes no terminal code and not this browser test.
No test was changed.

## Resolution: a size sent before the shell starts is kept (2027-01-02)

Base `d87c24b5b`, fix `2131d727c`, a 16-core x64 Linux machine, load average 20 to 39
from other work.

This closes the cause of the two 2027-01-01 sections above: the first command ran at
80 by 24, in both tests.

- **Root cause:** the page sends its real size after it creates the session and before
  the shell runs. `resizeTerminalSession` found no process and dropped that size, so the
  shell started at the 80 by 24 the session was created with. A command typed before the
  next resize ran at that width.
- **Fix:** the size is now kept, if the size owner allows it, and the shell starts with
  the latest one. Container terminals lost an early size in the same way, and so did setup
  terminals shown while their workspace is prepared; both are fixed by the same change.
  Claude's tmux terminal already kept it. Neither browser test was changed.
- **Reproduced:** yes. With a temporary change that applied any size reaching a shell in
  its first 1.5 seconds 1.5 seconds late, the code before the fix failed both tests 3 of 3
  times, at the recorded lines (210 and 258) with the recorded 80 by 24.
- **Same condition with the fix:** the phone pane test passed 3 of 3, the shared terminal
  test 2 of 3. The third got past line 210 and failed at line 271: the shell started at
  123 by 40, and the page then sent 115 by 38 because the terminal font had loaded. The
  temporary change held that new size back until after the command. Without it, the
  backend applies that size at once; the page sent it 480 ms before the first key.
- **Stress:** without the temporary change,
  `mise run test:agent:browser:isolated -- <spec> --repeat-each 10` passed 10 of 10 for
  `terminal-size-ownership.spec.ts` and 10 of 10 for `terminal-mobile-panes.spec.ts`, with
  no retries. The two runs overlapped.
- **Left open:** a font that loads only after the shell started still changes the size
  once. A command that finishes before that runs at the earlier size, which is then also
  the size on screen.
