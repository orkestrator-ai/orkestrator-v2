# Pending rename recovery validation

- **ID:** 1247
- **Status:** resolved
- **Date observed:** 2026-10-28
- **Command:** `mise run test`, after commits `6566274cf` and `88f8b5c04`.
- **Host admission:** workspace/root waited about 1,410 seconds; protocol waited
  1,626 seconds and passed. Bridges never ran: the 1,800-second capacity wait
  expired. The aggregate exited 1 after 1,970 seconds.
- **Evidence:** `orkestrator-test-run.4SKTfO/summary.json`,
  `workspace-web-backend-desktop-web-public-cli-protocol-toolchain.log.gz` and
  `root-and-agent-support-tests.log.gz` under the host temporary directory.

| Owner | Aggregate failure | Complete unchanged owner rerun |
| --- | --- | --- |
| `tests/unit/disk-report.test.ts` | Isolated-checkout report timed out at 5,087 ms; subprocess status was null, with a between-test error. Recurrence of [0259](../environments-and-containers/0259-disk-report-aggregate-timeout.md). | `mise run test:logged -- --name disk-report-failure-owner -- bun test ./tests/unit/disk-report.test.ts --parallel=1 --only-failures` passed (5.2 s). |
| `apps/backend/src/core/storage/writer-guards.test.ts` | `name the store they write` timed out at 5,109 ms. Earlier aggregate observations appear in [1003](1003-legacy-migration-0058-validation.md). | `mise run test:logged -- --name workspace-failure-backend-owner -- bun test --cwd apps/backend --preload ../../tests/setup-node.ts ./src/core/storage/writer-guards.test.ts --parallel=1 --only-failures` passed (1.6 s). |
| `apps/web/src/components/native-agent/AgentNativeTab.commands.test.tsx` | Maximal-list filtering expected one projection read and observed two (2,036 ms). Recurrence of [0722](../native-agents-and-transcripts/0722-native-command-filter-projection-read.md). | Passed with the federation owner below (2.9 s total). |
| `apps/web/src/components/federation/node-action-requests.test.tsx` | Over-limit root-change approval timed out at 5,555 ms, followed by a missing-button error between tests. | `mise run test:logged -- --name workspace-failure-web-owners -- bun test --cwd apps/web ./src/components/native-agent/AgentNativeTab.commands.test.tsx ./src/components/federation/node-action-requests.test.tsx --parallel=1 --only-failures` passed (2.9 s). |

No implementation, assertion, wait, timeout or skip in these four owners changed.
Their isolated passes establish intermittent failures; the aggregate remains
non-green, and bridges remain unqualified by this run. Related rename tests and
backend static checks passed separately. The earlier preparation retention
timeout was reproduced alone and repaired by batching fixture inserts in one
transaction, without changing retention assertions.

## Replaces

Originally numbered 1245; renumbered to 1247 while merging `main`
to preserve both cases after parallel branches reused the number.

## Triage (2026-11-15)

Left open. Bridges never ran because the 1,800 s host capacity wait expired, a host-capacity condition, not a test budget. The native-commands failure is an assertion mismatch (0722) and `storage-writer-guards.test.ts` is diagnosed in [1309](../backend-services-and-tooling/1309-storage-writer-guard-raw-scan-timeout.md).

## Resolution (2026-12-08)

Closed by the 2026-12-08 aggregate-validation-runs flake sweep: covered by
owning-group cases.

- **Root cause:** each of the four failures is a flake already tracked by its
  owning case. The bridges group never ran because the 1,800 s host-capacity
  wait expired, a host condition with no failing test.
- **Fix:** none in this change.
- **Owning cases:**
  - `disk report > reports an isolated checkout and only fixes named legacy
    Turbo artifacts` (`tests/unit/disk-report.test.ts`):
    [0259](../environments-and-containers/0259-disk-report-aggregate-timeout.md)
    (resolved).
  - `name the store they write` (`apps/backend/src/core/storage/writer-guards.test.ts`):
    [1309](../backend-services-and-tooling/1309-storage-writer-guard-raw-scan-timeout.md)
    (resolved).
  - `AgentNativeTab commands > typing after the sigil filters a maximal list
    without fetching, refreshing or scanning`
    (`apps/web/src/components/native-agent/AgentNativeTab.commands.test.tsx`):
    [0722](../native-agents-and-transcripts/0722-native-command-filter-projection-read.md)
    (resolved).
  - `root-change approval handles over-limit and still permits rejection`
    (`apps/web/src/components/federation/node-action-requests.test.tsx`):
    [2402](../web-ui/2402-root-change-approval-over-limit.md) (resolved).
- **Reproduced:** no - sweep closure from the recorded evidence.
- **Stress:** none run. A new failure of one of these tests is recorded
  against its owning case (or, with no owning case, as a new case in the
  owning group).
