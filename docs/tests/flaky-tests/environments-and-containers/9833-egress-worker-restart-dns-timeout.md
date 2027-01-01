# DNS timeout after an egress-filter worker restart

- **ID:** 9833
- **Status:** open
- **Date observed:** 2026-11-05
- **Test:** `M12 name checks at the egress gateway > SNI, Host and DNS are checked against the allowlist, edits apply in place, and a dead daemon fails closed`
- **File:** `apps/backend/tests/container-live-egress-filter.test.ts:668`

Image `orkestrator-review-egress:9ffb0fe96` identifies source commit
`9ffb0fe96c85388e942a3d0dff936053b024e0fa`. On Docker Desktop 29.9.2,
macOS arm64, the initial run failed after the worker was killed and the
listener-retention probes completed: expected `status: NOERROR` for
`registry.npmjs.org A`, received `;; no servers could be reached\nrc=0`.
The scenario took 15,056.18 ms. The file reported three passed, one skipped,
one failed and 86 assertions (34.8 s, one worker). It overlapped the default
aggregate and image smoke. Host contention or an upstream DNS failure are
possibilities, not established causes.

Original command:

```sh
RUN_LIVE_DOCKER_TESTS=1 ORKESTRATOR_QUALIFICATION_IMAGE=orkestrator-review-egress:9ffb0fe96 mise run test:logged -- --name egress-fixed-live -- bun test --cwd apps/backend --preload ../../tests/setup-node.ts ./tests/container-live-egress-filter.test.ts --parallel=1
```

After the other validation commands finished, the complete unchanged owning
file passed alone (exit 0, 33.7 s):

```sh
RUN_LIVE_DOCKER_TESTS=1 ORKESTRATOR_QUALIFICATION_IMAGE=orkestrator-review-egress:9ffb0fe96 mise run test:logged -- --name egress-fixed-live-isolated -- bun test --cwd apps/backend --preload ../../tests/setup-node.ts ./tests/container-live-egress-filter.test.ts --parallel=1
```

Passing output was deleted by the logged runner, so rerun counts are not inferred.
The original failure remains at
`/var/folders/hc/8ntcxqnj4916wj9cxy6vx16c0000gn/T/orkestrator-test-run.LWtglc/egress-fixed-live.log.gz`.
No assertion, timeout or skip was changed to obtain the pass. The optional
older-image case was not enabled. Both runs used suite-owned resources and
completed their cleanup.

## Recurrence: Container live qualification on pull request #2541 (2026-11-23)

Run 45175338998, job "Live suites (linux-x64)", head `297c7b885` (merged
with `main` at `d14e326bd`), step "Live egress name checks (M12)". The case
failed at `container-live-egress-filter.test.ts:518`, the first `dig` after
the worker restart: it expected `status: REFUSED` and received
`;; no servers could be reached`. The other four M12 cases passed. The same
step passed on this pull request's previous run (45091972830, head
`f1dee962c`) and on the run for #2543 (45092486300). The branch's only
change under `docker/` adds the Antigravity CLI to `docker/Dockerfile`; it
does not touch the gateway or the egress filter. `mise run flaky:recurrence -- 9833`
reported the case open.

## Flaky sweep — 2026-12-08 (stays open)

- **CI since the last recurrence:** the "Live egress name checks (M12)" step
  passed on both architectures in every run of "Container live
  qualification" from run 45517820144 (2026-11-25) to run 47851359550
  (2026-12-07): ten completed runs (one cancelled run excluded), 20 job
  executions, none failed. No change to the
  test, `docker/orkestrator-egress-filter.pl` or the gateway scripts after
  2026-11-11 addresses this case (`git log` since 2026-11-04 lists refactors,
  `646a64d15` from before the 2026-11-23 recurrence, and `c42ce97a9`, a start
  path change).
- **Live run on a 16-core x64 Linux machine:** a qualification image built from the base
  (`orkestrator-v2:flaky-sweep-<session>`, removed afterwards). The file ran
  with `RUN_LIVE_DOCKER_TESTS=1`: 1 pass, 1 skip, 4 fail. Every failure
  happened before any name check: `startRuntime` threw
  `ContainerLifecycleError:not-ready` ("The environment's egress gateway
  could not apply its network policy"). This host's rootless Docker cannot
  run the gateway's firewall, and this sweep may not change the host's
  network or firewall, so the case cannot be exercised here. The suite
  removed its own containers.
- **Needed:** a recurrence with the gateway's log and the filter worker's
  restart time beside the failing `dig`. Both recorded failures are the first
  `dig` after a worker restart answering "no servers could be reached".

## Investigation (2026-12-16, stays open)

Base `fc552f5ce`, macOS arm64, Bun 1.4.4, Git 2.55.0.

Inspected the restart sequence in `container-live-egress-filter.test.ts`. The 200 failed
binds establish that the listener stays held. They cannot show when the replacement
worker first processes a query. The scenario applies firewall rules and restarts the
worker and runtime, so no live rerun here. Needs a permitted live qualification run with
worker readiness and query timestamps alongside the first local refusal and forwarded
lookup. Keep the first-query assertion.

## Investigation (2026-12-30, stays open)

Base `575588b6d`, a 16-core x64 Linux machine, load average 20 to 50 from other work.

The container qualification passed in every completed CI run listed from 2026-12-21
to 29. Not reproduced, and no cause is established. The
qualification was not run here: this host's egress gateway refused its policy during the
sweep. It applied it later that day in the Docker fixture run
([0506](0506-container-settings-rebuild-operation-pending.md)), which does not hold this case.
