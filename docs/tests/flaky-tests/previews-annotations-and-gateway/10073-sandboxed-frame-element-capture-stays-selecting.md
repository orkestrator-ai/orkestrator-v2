# A click inside a sandboxed frame leaves the element capture `selecting` under CI load

- **ID:** 10073
- **Status:** open
- **Date observed:** 2026-11-26
- **Test:** `element targets inside iframes, in Chromium > a click inside a sandboxed frame captures only the frame element, unsupported`
- **File:** `apps/desktop/tests/browser-preview-frame-targets.integration.test.ts`
- **Host:** GitHub Actions `ubuntu-latest`, job `Tests (workspace)` of CI run
  45725309461, Bun 1.4.4.
- **Observing head:** `8950e12e2` (`main`, a push).
- **Observing branch base:** `8950e12e2` (a push to `main`).

## Observation

The workspace shard ran `mise run test:full` (`bun scripts/test-all.ts`, the
workspace group: web, desktop, web-public, cli, protocol and toolchain). It
reported 25888 pass, 1 fail and 50 skip; desktop had 2506 pass and 1 fail.
This case failed after 5161.78 ms at line 198 in the harness's `selected`
helper, which polls the capture status until it leaves `selecting`:

```
not selected: {"v":1,"captureId":"capture-13","nonce":"nonce-1","mode":"element","status":"selecting"}
```

The click inside the sandboxed frame never produced a selection before the
poll gave up, so the capture was still `selecting`.

The runner's automatic rerun of the owning file alone passed (4.7 s, "PASSED
ALONE … likely a load flake"). Locally on 2026-11-26 (Linux,
headless) `bun test tests/browser-preview-frame-targets.integration.test.ts`
from `apps/desktop` passed: 13 pass, 0 fail.

## Recurrence on PR #2583 (2026-11-28)

- **Host:** GitHub Actions `ubuntu-latest`, job `Tests (workspace)`
  ([job 140803162068](https://github.com/orkestrator-ai/orkestrator-v2/actions/runs/46088355590/job/140803162068)) of CI run 46088355590.
- **Observing head:** `bc22606c2` (PR #2583).
- **Observing branch base:** `36cdf8860`.
- **Failing command:** `ORKESTRATOR_TEST_GROUPS=workspace mise run test:full`,
  with one workspace scheduler slot and one Bun worker for the desktop task
  (`1x PARALLEL`). The workspace group reported 25892 pass, 1 fail and 50 skip.
- **Recurrence check:**
  `mise run flaky:recurrence -- 10073 --base 36cdf8860 --registry-ref origin/main`
  answered "open. Record the failure as a recurrence".

The same case failed at line 198 after 5169.12 ms, again in the `selected`
helper, with the same status:

```
not selected: {"v":1,"captureId":"capture-13","nonce":"nonce-1","mode":"element","status":"selecting"}
```

The runner reran the owning file alone with one worker slot, and it passed in
5.6 s. The failure duration again matches the length of the status poll, so
this adds no evidence about whether the click was delivered late or missed the
frame.

## Assessment

The cause is unconfirmed. The test's duration (5.16 s) is about the length of
the `until` poll, so either the click's handler in the page had not run when
the poll ended, or the click missed the frame. Under a loaded runner the
headless Chromium page may take longer than the poll allows to deliver the
click to the sandboxed frame. Nothing in the run's output says which.

## Next step

Reproduce under contention (`bun scripts/test-under-contention.ts` with the
file and `--rerun-each`), and on failure record the capture status timeline
and whether the frame received the `mousedown`. Raise the poll only if the
page work is shown to be genuinely slow, and say so beside the budget.

## Investigation (2026-12-03, flake sweep)

Branch `fix-flaky-tests-bff3e5a6cf93-r1`, base `7bf5f8aee`, on a Linux
desktop host (16 cores).

- **Which browser CI runs.** The file launches the first Chromium it finds,
  starting with Playwright's `chromium.executablePath()`. CI's test job
  installs no Playwright browsers, so there it falls back to the runner's
  system Chrome. Locally, the Playwright build (`chromium-1255`) is found
  first.
- **Process layout.** Counting renderer processes with
  `SystemInfo.getProcessInfo` for one page each: under system Chrome
  (`/usr/bin/google-chrome-stable`, and `/usr/bin/chromium`) a sandboxed
  `srcdoc` frame and a cross-site frame each add a renderer process. A
  same-site frame (the fixture's `other.fixture.test` beside
  `frames.fixture.test`) does not. Under the Playwright build no frame
  added one. So in CI the sandboxed fixture frame is the only out-of-process
  frame in the file, and it is the only case that has failed.
- **Reproduction attempts, all passed (Reproduced: no):**
  - the file under `bun scripts/test-under-contention.ts --burners 10` with
    `--rerun-each=10` (Playwright build): 130 pass;
  - the frame cases with `--rerun-each=20` under system Chrome: 40 pass;
  - the file under `--burners 8` with `--rerun-each=8`, system Chrome:
    104 pass;
  - system Chrome, with the top page's main thread blocked for 1.5 s in the
    same task that showed the capture's overlay, and the click sent 200 ms
    into the block: 6 pass.
- **Change.** Unconfirmed suspicion: a click sent straight after the overlay
  appears can be routed into the out-of-process frame, where the top
  document never sees it. `clickAt` now waits, up to 10 s, until the top
  document has received a `pointermove` at the click point before clicking.
  It nudges the pointer while waiting. A user, likewise, clicks once the hover
  highlight shows. After the initial pointer probe change: 13 of 13
  with the Playwright build, and 65 of 65 (`--rerun-each=5`) under system
  Chrome.

Status stays open pending a reproduction of the CI failure. A
`no pointermove observed in the top document` error identifies missing hover
evidence at the click point. After hover is observed, a separate capture-phase
listener records whether it saw a trusted click in the top window before
the capture handler can consume it. A `not selected` error includes that
observation. A missing click leaves click delivery open as a cause, while
an observed click confirms delivery to the probe and leaves the handler's
outcome open. The integration test exercises the diagnostic by suppressing
the click before both the probe and the capture handler.

## Sweep note (2026-12-08)

Stays `open`. Checked by the flake sweep of this group on `main` at `922113751`: `mise run flaky:stale -- --group previews-annotations-and-gateway`, then the commits after the last observation.

- **Checked:** Nothing on `main` at `922113751` targets this symptom; the 2026-12-03 investigation's local attempts with system Chrome did not reproduce it.
- **Tried:** Not run in this sweep: it has failed only in CI with the runner's system Chrome.
- **Needed:** a CI run of the frame cases with the capture's selection events recorded, as the case's next step says.

## Sweep note (2026-12-16)

Linux, base `fc552f5ce`, `ORKESTRATOR_HOST_REACHABILITY_CHECK=off`. Both Chromium owners passed together under contention, 165/165 across five runs per file. `NODE_ENV=test mise run test:logged -- --name frames --show-output -- bun scripts/test-under-contention.ts --burners 2 -- bun test --cwd apps/desktop --preload ../../tests/setup-node.ts ./tests/browser-preview-frame-targets.integration.test.ts ./tests/browser-preview-shadow-text.integration.test.ts --parallel=2 --rerun-each=5` The sandboxed clicks passed 5/5. Need event delivery and frame hit-test evidence on the CI system Chrome build when selection stalls.

## Investigation (2026-12-30, stays open)

Base `575588b6d`, a 16-core x64 Linux machine, load average 20 to 50 from other work.

The owner passed 3 of 3 with two busy processes on its core, with Playwright's
Chromium. It has failed only in CI with the runner's own Chrome. The selection code
in the page was read and shows no path that drops a delivered click. Needs the
click record this test already keeps, from a CI failure.
