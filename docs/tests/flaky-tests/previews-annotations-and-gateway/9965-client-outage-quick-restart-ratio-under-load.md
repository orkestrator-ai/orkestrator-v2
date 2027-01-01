# Client outage: quick-restart reconnect ratio misses on a loaded host

- **ID:** 9965
- **Status:** open
- **Date observed:** 2026-11-11

Test: `quick backend restarts: first reconnect against the banner's delay`
in `e2e/agent-testing/client-outage.spec.ts` (opt-in live spec,
`ORKESTRATOR_AGENT_TEST_LIVE_OUTAGE=1`).

## Observation

- **Host and branch:** a 16-core x64 Linux machine, a branch with
  base `963ffa6ab` (`main`). The
  branch fixes the spec's restart harness (to-do 7835, retired 2026-11-11) and
  moves the "To pipeline" toolbar poll onto the read coordinator; neither
  touches the reconnect ladder or the backend's start-up.
- **Original command:** the whole spec, one worker, on a disposable
  `dev:test --profile t7835-outage --fixture --no-agent-credentials
  --agent-platforms codex --headless` profile with
  `ORKESTRATOR_HOST_REACHABILITY_CHECK=off`:
  `mise run test:logged -- --name t7835-full-2 -- bunx playwright test --config e2e/agent-testing/playwright.browser.config.ts client-outage.spec.ts --workers=1`.
  Load average 28.8 at the start and 34.2 at the end.
- **Failure:** `expect(underDelay / all.length).toBeGreaterThan(0.5)`,
  received 0.4: 8 of 20 first reconnects landed inside the 4 s banner delay.
  The backend was down for 1,694 to 2,194 ms per restart, and first
  reconnects landed 3,235 to 5,890 ms after the stop.
- **Counts:** 10 passed, 1 failed, 13.0 min.

## Isolated rerun

`… client-outage.spec.ts --grep "quick backend" --workers=1` passed alone on
the same profile minutes later (load average 35.4 falling to 23.2): 11 of 20
under the delay, backend down 1,185 to 2,051 ms. Earlier the same day, at a
lower load, the four restart cases alone passed with the backend down 914 to
1,132 ms and 19 of 20 under the delay.

## Assessment

Hypothesis, supported by the three samples above but not proven: the rule
measures from the moment the spec stops the backend, so it includes the
replacement backend's own start-up. The event ladder's first rung lands 1 to
2 s after the drop; when start-up takes longer than that, the first answered
attempt is on the second rung, 3 to 6 s after the stop, and often past the
4 s banner delay. Start-up time follows host load. A user whose backend
restarts as slowly would see the banner flash on a quick restart, so this is
the product's behaviour under load, not only a slow test. No budget,
assertion or retry was changed for this record.

## Next evidence

If it recurs, compare `backendDownMs` with the 2026-10-31 run's restarts (not
recorded then) and decide, with that evidence, whether the rule should be
measured from the moment the backend listens, or whether the banner delay or
the ladder's first rung should change.

## Triage note (2026-11-15)

Not changed. Recorded failure: the first-reconnect-under-banner-delay rule, which counts backend start-up time (suspected, unproven). The specs run through `e2e/preview/playwright.preview.config.ts` or `e2e/agent-testing/playwright.browser.config.ts`, which this pass did not change (shared configs; a global assertion budget could loosen latency rules like the banner delay). Not run. Stays `open`.

## Sweep note (2026-12-08)

Stays `open`. Checked by the flake sweep of this group on `main` at `922113751`: `mise run flaky:stale -- --group previews-annotations-and-gateway`, then the commits after the last observation.

- **Checked:** `mise run flaky:stale` reports the owning spec unchanged since the last observation; nothing on `main` at `922113751` targets this symptom.
- **Tried:** Not run in this sweep: it is an opt-in live outage spec on a `dev:test` profile.
- **Needed, unchanged:** `backendDownMs` beside the first reconnect time in a recurrence, to decide whether the rule should be measured from when the backend listens or the ladder's first rung should change. That is a product decision as much as a test one.

## Sweep note (2026-12-16)

Linux, base `fc552f5ce`, `ORKESTRATOR_HOST_REACHABILITY_CHECK=off`. Reproduced with five real restarts and four clients on an isolated, credential-free profile (one worker). `ORKESTRATOR_AGENT_TEST_PROFILE=outage-f848 ORKESTRATOR_AGENT_TEST_RUN_ID=f848-out ORKESTRATOR_AGENT_TEST_LIVE_OUTAGE=1 mise run test:logged -- --name outage --show-output -- bunx playwright test --config e2e/agent-testing/playwright.browser.config.ts client-outage.spec.ts --workers=1 --grep 'quick backend restarts'` failed 0/20 under 4 s. Backend stop to listening took 16,442, 12,946, 8,505, 6,366 and 7,855 ms respectively. The first answer for each round was at 20,730, 21,815, 9,023, 10,068 and 9,632 ms. Evidence in `output/agent-testing/f848-out/browser/artifacts/client-outage-quick-backen-45582--against-the-banner-s-delay/quick-restarts.json` and `/tmp/orkestrator-test-run.YqWTMM/outage.log.gz`. The host load average exceeded 30 on 12 CPUs. Each backend outage already exceeded the banner delay. Moving the start to listening would change the user-visible metric. Needs profiling of shutdown and startup under contention and a separate decision on how to qualify a fast restart. The profile was stopped and reset.

## Investigation (2026-12-30, stays open)

Base `575588b6d`, a 16-core x64 Linux machine, load average 20 to 50 from other work.

Still fails: 4 of 20 first reconnects came under 4 s (0.2; the rule needs more than
half). The backend was down for 1.4, 2.1, 2.9, 4.8 and 5.3 s in the five rounds, and
first reconnects took 1.6 to 12.5 s. The measured time includes the restart itself,
so on a busy host the rule fails however fast the client reconnects.

This needs a decision: measure from the moment the backend listens again, or keep
a rule about what a person sees and accept that it depends on the host. Changing
it without that would only weaken the check.
