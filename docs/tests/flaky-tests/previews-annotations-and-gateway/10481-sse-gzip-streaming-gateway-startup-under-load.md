# SSE gzip streaming spec: disposable gateway startup timed out under host load

- **ID:** 10481
- **Status:** open
- **Date observed:** 2026-12-22

Test: `a real browser decodes gzip SSE frame by frame` (mobile-chromium) in
`e2e/SseGzipStreaming.spec.ts`.

No existing index entry matched this file; this records a new case, not a
counted recurrence.

## Observation

- **Branch:** `optimize-data-transfer-90363530e8b7-r1`, base `222101322`, with
  uncommitted changes to node transfers, the node relay and terminal WebSocket
  compression.
- **Original command:** `mise run test:browser` on an 18-core host shared with
  other sessions. The load average was 71 during the run and 35 after it.
- **Failure:** `Error: Disposable gateway startup timed out` at line 38: the
  spawned gateway fixture printed no manifest within the spec's 10 s.
- **Counts:** 2,286 passed, 179 skipped, 9 failed in 22.1 min. The other eight
  failures are four `e2e/PipelineFlow.spec.ts` cases in both projects. They
  also fail on an unmodified copy of `222101322`, so they are not part of this
  case.

## Isolated rerun

The owning file alone passed in both projects (2 passed, 22.0 s), beside two
other Playwright runs on the same host.

## Assessment

Unconfirmed hypothesis: starting the fixture process took more than 10 s on
the overloaded host. The failure is before any stream is opened.

## Next evidence

Time the fixture's start under `scripts/test-under-contention.ts`. If the start
is only slow, wait on the child's own exit or manifest with the test's timeout
as the watchdog instead of a fixed 10 s.

## Recurrence 2026-12-23 (worker settings layout review, address findings)

`responsive-machine-settings-d9089790791c-r1` at `b8d0cab79`, merge base
`0fc289553`. The branch changes the machine settings popup, not the gateway.
Mobile `a real browser decodes gzip SSE frame by frame` failed with
`Disposable gateway startup timed out` in a rerun of shard 3/3 of the mobile
suite (two workers, no retries, host load about 27 on 12 cores). The complete
owner then passed with one worker (2 passed, 18.7 s). `mise run
flaky:recurrence -- 10481 --base 0fc289553933619d741a145f9b25f690f543647b
--registry-ref origin/main` reported `open`. No assertion, deadline, retry or
skip changed.

## Investigation (2026-12-30, stays open)

Base `575588b6d`, a 16-core x64 Linux machine, load average 20 to 50 from other work.

Not examined: a component browser spec outside the whole-app suites this sweep
covered.
