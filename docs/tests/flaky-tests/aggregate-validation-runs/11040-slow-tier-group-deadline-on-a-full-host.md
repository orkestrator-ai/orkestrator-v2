# The slow tier ran out its group deadline on a full host

- **ID:** 11040
- **Status:** environmental
- **Date observed:** 2026-12-31
- **Test:** the whole slow tier; seven files failed beside other work
- **Command:** `mise run test:slow`, without a logged name, in a pipeline's Test step
  on a 16-core x64 Linux machine. Branch commit `02a3d58c5`, base `45a9b88dc`.
- **Failure:** the workspace group was ended at 1801.1 s by the runner's 30-minute group
  deadline (`DEFAULT_TEST_GROUP_TIMEOUT_MS` in `scripts/test-all.ts`), so the
  command gave no complete result. What had run of it was reported as
  595 passed, 0 failed and 12 skipped.
- **Host:** 15 of 16 worker slots were reserved when it started. The bridges group
  waited 1772.7 s for two slots, with "the machine is too busy to lend those running
  commands do not use".
- **Same suite, same commit:** as the logged `slow-tier` it finished in 789 s, with one
  unrelated failure ([11031](../design-canvas-and-artifacts/11031-webrtc-escape-listener-single-tls-hit.md)).
  An earlier `slow-tier` run was also cut, at 1800 s.

Every file that failed passed when the runner repeated it alone:

| File | Failure under load | Alone |
| --- | --- | --- |
| `apps/backend/src/core/review/validation-worker.capacity.test.ts` | a busy loop got 100 ms of processor time in 2.5 s; more than 100 is expected | 46.6 s |
| `apps/backend/tests/account-switch-claude-live.test.ts` | `Server on port … did not become healthy` | 38.0 s |
| `apps/backend/src/main-logging.integration.test.ts` | `spawnSync … ETIMEDOUT` after 20 s, three cases | 3.9 s |
| `apps/backend/tests/container-log-service.test.ts` | the log writer dropped a line the script expected | 7.2 s |
| `apps/backend/src/core/transcript-artifacts/preview-admission.test.ts` | a queued preview job did not succeed | 3.1 s |
| `tests/unit/test-diagnostic-bounds.test.ts` | over its 10 s limit | 0.6 s |
| `bridges/claude-bridge/src/sdk-compatibility.test.ts` | the probe ended with 143 after 10 s | 2.7 s |

No test hung as far as the output shows, and no limit was raised. A file that fails
again on a quiet host needs its own case.

Since then each group of the slow tier has 90 minutes
([11049](11049-slow-tier-group-deadline-on-busy-mac.md)). This case has not been run with that limit.
