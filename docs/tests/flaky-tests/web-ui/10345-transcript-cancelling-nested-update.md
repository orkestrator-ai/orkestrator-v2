# Transcript row recorded a nested update while cancelling

- **ID:** 10345
- **Status:** resolved
- **Test:** `rows hold still whatever else the list is showing`
- **File:** `e2e/TranscriptListRenders.spec.ts:150`

## Observation (2026-12-16)

On macOS, branch base `7da8e2f13f55518e20f7e927d162fd6c0a043048`,
the six-worker Chromium run below saw one nested update instead of zero
at line 60 from line 166, just after setting the turn to cancelling.
The component suite finished in 24.2 minutes with 2,198 passes, 169 skips
and nine failures. Two were Graph Run keyboard cases and six were missing
trace files when a second invocation used the same output directory.

```sh
ORKESTRATOR_E2E_HOST_NETWORK=1 ORKESTRATOR_E2E_PORT=24629 ORKESTRATOR_PUBLIC_E2E_PORT=24630 mise run test:logged -- --name ci-browser-private-ports --show-output -- mise run test:browser
```

The owner passed alone in 85.2 seconds with 17 passes and 17 skips.

```sh
ORKESTRATOR_E2E_PORT=24635 mise run test:logged -- --name transcript-rerun --show-output -- bunx playwright test --config e2e/playwright.config.ts e2e/TranscriptListRenders.spec.ts --workers=1 --output=output/playwright/transcript-recheck
```

The count alone does not identify the component that scheduled the update.
Capture the commit source around the running-to-cancelling transition on
the next reproduction.

## Sweep note (2026-12-16)

Base `fc552f5` on Linux with `ORKESTRATOR_HOST_REACHABILITY_CHECK=off`. The [six-worker Chromium run](0382-component-browser-parallel-load.md#web-ui-sweep-2026-12-16) used four cores, four repetitions and no retries. Desktop row stability passed 4/4, including cancellation.

Still open. The original macOS run needs a profiler trace identifying which component scheduled the nested commit. Linux produced no extra commit to attribute.

## Recurrence (2026-12-20)

On macOS, branch base `2164996f4bc1b995cf8645118deab11deaa4d9cd` (backend
restart Address Findings; the branch changes the native tab's session
establishment, not the transcript list), desktop Chromium again saw one
nested update instead of zero at line 60 from line 166. It failed in a
desktop-only run of the 107 spec files from `MachinesSettings.spec.ts` onward
(705 passed, 26 skipped, six failed; the other five were StartupShape and
TranscriptPaging cases that also fail on the unchanged base), with default
workers:

```sh
mise run test:logged -- --name browser-desktop-tail -- env -u NODE_ENV bun scripts/loopback-network.ts --free-port ORKESTRATOR_E2E_PORT -- bunx playwright test --config e2e/playwright.config.ts <spec files> --project=desktop-chromium
```

The complete owner then passed alone on both projects with one worker in
96.0 seconds:

```sh
mise run test:logged -- --name transcript-list-renders -- env -u NODE_ENV bun scripts/loopback-network.ts --free-port ORKESTRATOR_E2E_PORT -- bunx playwright test --config e2e/playwright.config.ts e2e/TranscriptListRenders.spec.ts --workers=1
```

No profiler trace was captured, so the scheduling component is still
unidentified.

## Recurrence and root cause (2026-12-22)

On macOS, branch base `3779490eac7c89a1dd2dc3286ebe7d4c6e56aa29` (environment
links; the branch does not change the transcript list), desktop Chromium saw
one nested update instead of zero at line 60 from line 166, in the full
nine-worker component run (2,308 passed, 179 skipped, one failed, 27.7 minutes):

```sh
ORKESTRATOR_VALIDATION_GRANTED_WORKERS=9 ORKESTRATOR_TEST_GROUP_TIMEOUT_MS=4800000 mise run test:logged -- --name browser -- mise run test:browser
```

The complete owner then failed the same way **alone with one worker** (16
passed, 17 skipped, one failed), and 1 of 12 repeats of the test failed, so
this was not caused by parallel load.

A temporary probe logged every commit of the tab, with a second `Profiler`
around the turn's elapsed figure (`LiveElapsed`). It ran 100
running-to-cancelling cycles. In all nine measuring windows that counted a
nested update, the commit was the elapsed figure's own one-second tick,
0.0-0.3 ms long. A commit that renders the list takes about 20 ms. It
happened while running as well as while cancelling. React can label the tick's
commit `nested-update` when it lands among the test's store writes. The list
was not rendered, so the product is not at fault: the test counted the whole
tab, clock included.

**Fix.** The test holds `Date.now` still (`page.clock.setFixedTime`; timers
still run), so the figure does not change while commits are counted. The
strict zero stays. It then moves the time once and expects exactly one commit,
which keeps the check that a tick does not render the tab.

**Verification.** Same machine, load average 32-40:

- 60 of 60 repeats of the test passed (two batches of `--repeat-each=30 --workers=6`).
- The complete owner passed on both projects with one worker.
- Holding the tick in the tab's controller instead, as a deliberate break,
  failed 3 of 3 with three commits instead of one.
