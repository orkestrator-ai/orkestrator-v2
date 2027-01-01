# Windows native menu: Electron closes after DevTools opens

- **ID:** 9929
- **Status:** resolved
- **Date observed:** 2026-11-10

Test: `Help offers Open Developer Tools only while a renderer has debug logging on`
in `e2e/agent-testing/application-menu-electron.spec.ts`.

Workflow: "Native application menu", job `Native menu (windows-latest)`. No
existing index entry matched this test; this records a new case, not a
counted recurrence.

## Observations

Both failures are on `windows-latest` only, in one of the five
`--repeat-each=5 --retries=0` repetitions. The Linux and macOS jobs of the same
runs passed.

| Run | Branch | Head | Merge base with `main` | Repetition | Result |
| --- | --- | --- | --- | --- | --- |
| 42751443658 | `effect-adoption-abb590f0b0d0-r1` | `962d512b` | `04639b12` | 3 of 5 | 1 failed, 14 passed (1.0 m) |
| 42811193704 | `electron-sigtrap-crash-15d5092711e3-r1` | `12447425` | `4dc220f7` | 2 of 5 | 1 failed, 14 passed (1.1 m) |
| 42846589920 | `chore/release-2.37.4-beta` | `28ed0507` | `a57ea870` | 3 of 5 | 1 failed, 14 passed (1.2 m) |

Original command (from the workflow):

```sh
mise run test:logged -- --name native-menu-windows -- bunx playwright test --config e2e/agent-testing/playwright.electron.config.ts application-menu-electron.spec.ts electron-cleanup.spec.ts --repeat-each=5 --retries=0
```

Failure, identical in both runs: the menu item opened DevTools,
`expect.poll(devToolsOpen).toBe(true)` passed, and the next main-process call
(line 88, `closeDevTools()` over `electronApplication.evaluate`) failed with
`Target page, context or browser has been closed`. The Electron browser log's
last line in both runs was
`ERROR:third_party\crashpad\crashpad\client\crashpad_client_win.cc:887] not connected`.

The next run of the same workflow on each branch passed every repetition on
Windows (42811237362 on `electron-sigtrap-crash-15d5092711e3-r1`; 42782130200
and 42782180949 on `effect-adoption-abb590f0b0d0-r1`). Those are reruns of the
whole job on a later head, not an isolated rerun of the owning file on the
same host. The failure could not be rerun here: this host is Linux, and the
spec's DevTools path is only exercised under the Windows job.

## Recurrence (2026-11-10)

Run 42846589920, the release pull request for 2.37.4-beta (merged as
`53340356c`), failed the same way: repetition 3 of 5 (`-repeat2`), the
`closeDevTools()` evaluate at line 88 answered `Target page, context or
browser has been closed`, and the Electron log's last line was the same
crashpad `not connected`. The release branch changed only version numbers.
`mise run flaky:recurrence -- 9929 --base 53340356c --registry-ref origin/main`
answered **open**, so this is counted as a recurrence. Still Windows only;
the Linux failure of the same test on run 42833338750 has a different
symptom and is [9935](9935-linux-native-menu-devtools-open-poll.md).

## Assessment

The Electron process (or its only window) went away between DevTools opening
and the test closing it; the test did not reach its own close. Cause
unconfirmed. Neither failing branch touched the fixture
(`e2e/fixtures/application-menu-electron.ts`) or the spec. No assertion,
timeout or retry was changed for this record.

## Next evidence

- Download the `error-context.md` and `trace.zip` artifacts from a failing run
  and check whether the main process exited (exit code, crash dump) or only
  the window closed.
- If it recurs, run the spec alone on `windows-latest` with
  `--repeat-each=20` to measure the rate before changing the fixture.

## Note, 2026-11-15 (no fix, case stays open)

`application-menu-electron.spec.ts` now waits on the `devtools-closed` event instead of polling after `closeDevTools()` (see [9935](9935-linux-native-menu-devtools-open-poll.md)), but the recorded failure is the Electron process dying with a crashpad `not connected` line at the close call, which a different wait cannot address. It was seen only on `windows-latest` and cannot be reproduced or run on this Linux host. It stays open for the evidence listed under "Next evidence".

## Recurrences (2026-11-23)

Two more, both `Native menu (windows-latest)`, repetition 4 of 5
(`-repeat3`), one failed and 14 passed, with the same
`electronApplication.evaluate: Target page, context or browser has been
closed` and the same last crashpad line. The failing call is now the
`devtools-closed` evaluate at line 100.

| Run | Branch | Head | Merge base with `main` |
| --- | --- | --- | --- |
| 45193487343 | `upgrade-packages-0a3b6266bb77-r1` (#2547) | `6814d3aec` | `307d19317` |
| 45188273227 | `environments-domain-refactor-9cd761aba937-r1` (#2545) | `617551ce6` | `b8473d21e` |

`mise run flaky:recurrence -- 9929 --base a2609f28b --registry-ref origin/main`
answered "open". No other job of either run failed; the second run's macOS
job was cancelled. The artifacts hold `error-context.md` and `trace.zip` but no
exit code or crash dump, so the question under "Next evidence" is still open.
Nothing was changed.

## Recurrence on Linux (2026-12-03), recorded 2026-12-08

First seen off Windows. `Native menu (ubuntu-latest)` in
`native-application-menu.yml` run 47081388477 (job 144165962471), pull
request branch `validation-host-conflicts-193b15811c86-r1` at `0db36cb0e30b`,
merge base with `main` `11ffd16be3`. Command:
`xvfb-run -a mise run test:logged -- --name native-menu-linux -- bunx playwright test --config e2e/agent-testing/playwright.electron.config.ts application-menu-electron.spec.ts electron-cleanup.spec.ts …`
with `--repeat-each=5 --retries=0`: 24 passed, 1 failed (repetition 5 of 5,
artifact `…-repeat4`). The failure is the same as on Windows:
`electronApplication.evaluate: Target page, context or browser has been
closed` at line 100, the `devtools-closed` evaluate, right after
`expect.poll(devToolsOpen).toBe(true)` passed. The browser log ends with
Chromium's D-Bus and WebGL blocklist lines; there is no crashpad line, as
there is none on Linux. The only other run of this workflow on that branch,
47009645472 (2026-12-03 01:12, before this one), passed every job.
`mise run flaky:recurrence -- 9929 --base 11ffd16be3 --registry-ref origin/main`
answered "open", so this counts as a recurrence.

So the process or its only window goes away right after DevTools opens on
Linux too; the cause is still unconfirmed. "Next evidence" above still
applies: a failing run needs the main process's exit code or a crash dump,
which neither platform's artifacts hold. This sweep could not run the spec on
`windows-latest` or a Linux display, so nothing changed.

## macOS investigation (2026-12-16, still open)

Base `fc552f5ce`, macOS arm64, Electron 45.4.1. The Help case passed
15/15 before and 20/20 after adding diagnostics. The other case in the
file is Windows/Linux native input and skipped 15 and 20 times respectively.

```sh
export ORKESTRATOR_HOST_REACHABILITY_CHECK=off
ORKESTRATOR_AGENT_TEST_RUN_ID=c28e-menu mise run test:logged -- --name menu -- bunx playwright test --config e2e/agent-testing/playwright.electron.config.ts application-menu-electron.spec.ts --workers=1 --repeat-each=15 --retries=0
ORKESTRATOR_AGENT_TEST_RUN_ID=c28e-menu-after mise run test:logged -- --name menu-after -- bunx playwright test --config e2e/agent-testing/playwright.electron.config.ts application-menu-electron.spec.ts --workers=1 --repeat-each=20 --retries=0
```

The spec now uses the existing failure attachment fixture and records
Electron's process output, exit code and signal from launch. It marks the
start of cleanup. In a separate diagnostic check, temporarily calling
`app.exit(23)` after the DevTools-open assertion made the next evaluation
fail with a missing window. The attachment contained `exited (code 23,
signal none)`. That exit event arrived **after** the cleanup marker, so
event ordering alone cannot tell who initiated an exit. Removed the probe.

No spontaneous target loss occurred. Keep open for an isolated
`--repeat-each=20 --retries=0` on Windows or Ubuntu Xvfb. Compare the
failure's `electron-diagnostics.txt` with the trace and any crash dump
before attributing it to the process, its window or the debugger connection.

## Recurrences and cause (2026-12-22, still open for Windows)

Two more runs, both one failed repetition at the same `devtools-closed`
evaluate. The process diagnostics added on 2026-12-16 now show that Electron
itself died, not the debugger connection.

| Run | Job | Head | Electron exit |
| --- | --- | --- | --- |
| 50900433965 | `windows-latest` | `75e30b8df` | code 4294930435 (`0xFFFF7003`) |
| 50876965971 | `ubuntu-latest` | `6fcfe85ca` | `SIGTRAP` |

`mise run flaky:recurrence -- 9929 --base 2dd4df2d8 --registry-ref origin/main`
answered "open".

**Cause, confirmed on Linux.** Reproduced on Linux with Electron 45.4.1 and a
private Xvfb, by a script that opened and closed DevTools through Playwright.
The dumps were read with Electron's published symbols. The SIGTRAP is
Chromium's `CHECK(!observers_.is_notifying_observers())` in
`WebContentsImpl::~WebContentsImpl`, reached from
`InspectableWebContents::CloseDevTools`. The stack below it holds:

1. the DevTools contents telling its observers that the cursor changed;
2. Electron emitting `cursor-changed` to JavaScript for that;
3. a V8 interrupt inside that JavaScript, in which Node's inspector runs
   Playwright's `evaluate`;
4. the evaluate calling `closeDevTools()`, which destroys the contents that is
   still notifying.

The same script also died with SIGSEGV, in
`RenderWidgetHostImpl::NotifyObserversOfInputEventWithSource`, when it kept
opening and closing. That stack does not show the evaluate, but it
stopped with the same change.

| How DevTools was closed | Launches that crashed |
| --- | --- |
| Directly in the evaluate | 16 of 20 (four open and close cycles each) |
| From `setImmediate` in the evaluate | 0 of 40, and no dumps |
| By plain Electron, with no Playwright attached | 0 of 42 |

**Product impact:** none found. The interrupt needs an inspector client, and
the product never calls `closeDevTools()`.

**Fix:** `closeDevToolsWindows` in `e2e/agent-testing/electron-devtools.ts`
closes from `setImmediate`, which is an event-loop task of its own, and waits
for `devtools-closed`. This spec and `renderer-log-boundary-electron.spec.ts`
([10369](10369-ubuntu-close-devtools-target.md)) use it. The workflow's Linux
command passed 25 of 25 with it. The unfixed Help test also passed 15 of 15 on
this host, so that run alone proves little; the evidence is the table above.

**Why this stays open:** no Windows dump exists, so the Windows exit has only
the same call site and timing in common. Resolve it once `Native menu
(windows-latest)` has passed for several runs with the fix. If it recurs, the
cause there is different.

The other specs that closed DevTools directly in an evaluate now defer it too.
`log-controls-packaged-electron.spec.ts` and
`local-gateway-transport-electron.spec.ts` use the helper.
`local-gateway-transport-cpu-electron.spec.ts` (a bare inspector client) and
`service-preview-electron.spec.ts` (a view, not a window) call `setImmediate`
themselves. `git grep closeDevTools -- e2e` finds no direct close.

## Resolution (2026-12-30)

Base `575588b6d`, a 16-core x64 Linux machine, load average 20 to 50 from other work.

- **Root cause:** as established on 2026-12-22: DevTools was closed inside the evaluate that
  Electron was still answering.
- **Fix:** `1ef257996` (2026-12-22). No change here.
- **Reproduced:** yes on Linux, on 2026-12-22 (above); no on Windows.
- **Stress:** this case's own rule was several Windows passes with the fix.
  `Native menu (windows-latest)` passed in the fully green runs 51482378946,
  51864862898, 51878922078, 51880171816, 51883004007 and 51910563818 (2026-12-24
  to 26), and in 51647047856, 52586182189 and 52640600597, whose red mark is a
  cancelled macOS job. On this host the owner passed 5 of 5.
