# Gateway harnesses not ready within ten seconds on a starved host

- **ID:** 11112
- **Status:** open
- **Date observed:** 2027-01-01
- **Tests:** the four `emits only its JSON readiness record on stdout` cases
  (`sse-route-probe.ts`, `preview-baseline-harness.ts`, `data-saving-gateway-server.ts`
  and `sse-gzip-gateway-server.ts`)
- **File:** `apps/backend/src/gateway-result-channels.test.ts`
- **Command:** `mise run test:slow` in a pipeline's Test step, beside other suites on a
  busy 16-core x64 Linux machine, with 4 worker slots for the workspace group.
  Branch commit `edda60d41`, base `45a9b88dc`.
- **Failure:** `Harness readiness timed out` in all four, each after 10 s. No harness
  had written its line.
- **Isolated rerun:** the file passed alone (5.8 s).

## Evidence

- At the same commit, 13 minutes earlier, the slow tier passed. These four cases took
  1.6 to 3.3 s there.
- The whole file took 49.6 s instead of 11.2 s. Files that ran beside it in the same
  two minutes were as slow: `agents-md-pr.test.ts` 44.4 s instead of 11.1 s, and
  `preview-fidelity.test.ts` 49.1 s instead of 11.1 s.
- The case before the four, which starts a process in the same way with a limit of
  20 s, passed after 8.8 s. It took 2.1 s in the earlier run.

## Assessment

Each case starts a Bun process that loads the gateway from source, and gives it ten
seconds of the host's time to say that it is ready. On this host that start took too
long. This is not [3008](3008-sse-readiness-sigterm-race.md), where the process was
ready and a signal came too early. The test is not changed.

- **Needed:** what each start spends its time on when the host is this slow, or a
  limit that counts progress of the process instead of the host's time.
