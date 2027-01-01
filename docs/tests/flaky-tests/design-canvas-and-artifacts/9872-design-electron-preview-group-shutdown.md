# Design Electron preview process-group shutdown

- **ID:** 9872
- **Status:** open
- **Date observed:** 2026-10-22
- **Test:** `design canvas opens, edits, exports, downloads, takes shortcuts and opens a host .orkdes in Electron` in `e2e/agent-testing/design-canvas-electron.spec.ts`.
- **Original command:** `mise run test:logged -- --name review-electron -- mise run test:agent:electron`.
- **Worker configuration:** one Playwright worker on macOS, alongside the repository suite and isolated design qualification.
- **Failure:** the UI journey completed, but cleanup's `SIGKILL` to the detached Vite process group returned `EPERM`. Full suite duration: 151.5 seconds.
- **Suite counts:** 31 total; 25 passed, two failed, one skipped, three did not run. The other failure was an unchanged Notes focus assertion.
- **Isolated rerun:** `ORKESTRATOR_AGENT_TEST_RUN_ID=design-review-shutdown-rerun mise run test:logged -- --name review-design-electron -- bunx playwright test --config e2e/agent-testing/playwright.electron.config.ts design-canvas-electron.spec.ts` passed (16.8 seconds). Only error-message context had changed before this rerun.
- **Evidence:** initial bounded failure log at `orkestrator-test-run.al9Dk3/review-electron.log.gz` under the host temporary directory. The Notes owner also failed alone, so that observation is not classified as a flake.
- **Hypothesis:** probing a process group with signal zero may observe a group with no live members during shutdown. The original process table was not captured, so the cause remains unconfirmed. A standalone `bun run dev` shutdown diagnostic did not reproduce the failure.
- **Mitigation:** cleanup now enumerates the exact owned group's live members, excludes zombies, checks membership before signaling, and waits for the runtime to reap the leader. `EPERM` is accepted only after enumeration proves that no live group member remains. Errors with live members still fail qualification and prevent profile removal.
- **Verification:** the owning Electron scenario passed three repetitions (50.7 seconds) after the membership check. `tests/unit/design-qualification-processes.test.ts` also covers an exited group whose mocked kernel signal probe would report it present, as well as live descendants, early exit, forced termination and repeated cleanup. Retain this case open until the original `EPERM` condition is directly characterized.

## Triage note (2026-11-15)

Not changed. The cleanup mitigation recorded above (enumerating the owned group's live members before `SIGKILL`, and accepting `EPERM` only when none remain) is already in place. The case waits on the original `EPERM` condition being characterized, which needs an Electron run this sweep does not make. Stays `open`.

## Sweep note (2026-12-08): not reproduced on Linux, still open

`env -u DISPLAY -u WAYLAND_DISPLAY ORKESTRATOR_AGENT_TEST_HEADLESS_ELECTRON=1 ORKESTRATOR_AGENT_TEST_RUN_ID=flaky-sweep-design-electron mise run test:logged -- --name design-electron-x5 -- bunx playwright test --config e2e/agent-testing/playwright.electron-headless.config.ts design-canvas-electron.spec.ts --repeat-each=5 --retries=0`
  on Linux (12 cores, no display), at `922113751`: exit 0 in
  224.6 s; its `results.json` reports 5 expected, 0 unexpected, 0 flaky, with
  journeys of 53.6, 40.4, 38.7, 42.3 and 44.2 s; every cleanup stopped the Vite group without an error.
The original `EPERM` came from macOS. This case's hypothesis is that the
group signal reached a group with no live member left (only exited members
not yet reaped); that is unconfirmed, and on Linux a signal to such a member
succeeds, so this host cannot show the original condition. The mitigation already accepts
`EPERM` only after enumeration finds no live member, and a timeout in
`waitForStopped` now lists the surviving group members (see
[1131](1131-design-electron-graceful-quit-deadline.md)). Characterizing it
needs a macOS run of the same command that captures
`ps -axo pid,ppid,pgid,stat,comm` for the Vite group at the moment `SIGKILL`
returns `EPERM`.

## Investigation (2026-12-16)

Linux, base `fc552f5ce0`, host reachability check off. Ran
`env -u DISPLAY -u WAYLAND_DISPLAY ORKESTRATOR_AGENT_TEST_HEADLESS_ELECTRON=1 ORKESTRATOR_AGENT_TEST_RUN_ID=design-2a31ba7a mise run test:logged -- --name electron1131 -- bunx playwright test --config e2e/agent-testing/playwright.electron-headless.config.ts design-canvas-electron.spec.ts --repeat-each=3 --retries=0`
alongside Chromium and gateway tests. Neither the quit timeout nor Vite
`EPERM` occurred in three cleanups. The journey passed once and failed twice
before shutdown at the frame drag (x stayed zero for 15 s, line 364 of
`design-canvas-electron-journey.ts`, `orkestrator-test-run.JtfOHl/electron1131.log.gz`).
A separate focused run with `--repeat-each=1` and run ID
`design-2a31ba7a-single` passed in 162.9 s, including shutdown.
`mise run test:logged -- --name design-cleanup -- bun test ./tests/unit/design-qualification-processes.test.ts --parallel=1 --rerun-each=5 --only-failures`
also passed 5/5. The drag failure is separate from this open case.

Linux did not exhibit the macOS group-signalling error. A macOS recurrence needs the Vite group membership and process states at EPERM. The existing guard must continue to fail when the group has live members.

## Investigation (2026-12-30, stays open)

Base `575588b6d`, a 16-core x64 Linux machine, load average 20 to 50 from other work.

The journey's cleanup passed 7 of 7 on Linux. The refused signal is a macOS
behaviour. Needs a Mac, with the group's members at that moment.
