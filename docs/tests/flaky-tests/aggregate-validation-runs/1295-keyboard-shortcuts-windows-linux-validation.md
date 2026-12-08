# Keyboard shortcuts Windows/Linux (todo 0325) branch validation

- **ID:** 1295
- **Status:** resolved
- **Date observed:** 2026-10-28
- **Command:** `mise run test:logged -- --name full-test -- mise run test` on
  branch `todo-0325-keyboard-shortcuts-desktop-7ea8707afcbb` (one commit on
  `6a6009a09`). The diff touches the desktop application menu, the shortcut
  catalog's platform detection, tests and docs.
- **Host admission:** every group waited 989 seconds for other worktrees'
  exclusive test leases. Load average was about 46. Root and agent-support
  and the Codex protocol lockfile passed. The workspace group failed after
  1,746 seconds. The bridges group started at 1,760 seconds, and
  `test:logged`'s 1,800-second absolute deadline terminated the aggregate.
- **Bridges completion:** `mise run test:logged -- --name bridges -- bunx turbo run test:bridge --cwd . --filter='./bridges/*' --concurrency=2`
  then ran the group's command alone and passed (228.5 s).
- **Workspace counts:** desktop 1,288 passed, 14 skipped, 0 failed. Protocol
  2,124 passed. Toolchain, web-public and CLI had 0 failures. Backend: 10,143
  passed, 89 skipped, 2 failed. Web: 10,292 passed, 10 skipped, 2 failed.
- **Evidence:** `orkestrator-test-run.HKpv4c` (uncompressed: terminated before
  finalization) and `orkestrator-test-run.xkqZHE` (aggregate summary) under
  the host temporary directory.

| Owner | Aggregate failure | Rerun |
| --- | --- | --- |
| `apps/backend/src/core/storage/writer-guards.test.ts` | `raw StorageDatabase writers outside StorageService > name the store they write` timed out at 5,000 ms. | Failed alone on the branch (7.8 s) and on a clean `origin/main` worktree at `92f8c25a7` (12.1 s). Not a flake; same as 1003, 1010 and 1247. |
| `apps/backend/tests/codex-subagent-cards.test.ts` | Cold projection was `recovering`, expected `idle` (2,834 ms). | Passed alone. Recurrence recorded in [0310](../native-agents-and-transcripts/0310-codex-subagent-cards-projection-wait-timeout.md). |
| `apps/web/src/components/native-agent/AgentNativeTab.commands.test.tsx` | `typing after the sigil filters a maximal list without fetching, refreshing or scanning`: projection read count was 2. | Failed alone on the branch and on clean `origin/main` `92f8c25a7`, matching [0722](../native-agents-and-transcripts/0722-native-command-filter-projection-read.md). |
| `apps/web/src/components/federation/node-action-requests.test.tsx` | `root-change approval handles over-limit and still permits rejection` timed out at 5,000 ms. The `Apply 501 files` button was not found. | Failed alone on the branch (6.3 s) and on clean `origin/main` `92f8c25a7` (6.4 s). |

Branch reruns used `mise run test:logged` with `bun test --cwd apps/backend`
and `bun test --cwd apps/web` and two workers. The `origin/main` reruns used
the same `bun test` commands in a detached worktree. None of these owners, or
the code they exercise, changed on this branch, and no assertion, timeout or
skip was changed. The aggregate result remains failed. No passing full
`mise run test` was established under this host load.

## Diagnosis (2026-10-29)

The `storage-writer-guards.test.ts` timeouts here are diagnosed in
[1309](../backend-services-and-tooling/1309-storage-writer-guard-raw-scan-timeout.md):
the test runs a CPU-bound scan of the whole backend source within the 5 s
default budget, and the scan only finishes in time when the host is lightly
loaded.

## Triage (2026-11-15)

Left open. The group ended on `test:logged`'s 1,800 s absolute deadline after a 989 s capacity wait for other worktrees' leases, which is a host-capacity condition, not a test budget. The `storage-writer-guards.test.ts` and `node-action-requests.test.tsx` timeouts failed alone on a clean `origin/main` too, and the Codex cards and native-commands failures are assertion mismatches.

## Resolution (2026-12-08)

Closed by the 2026-12-08 aggregate-validation-runs flake sweep: fixed on main
and covered by owning-group cases.

- **Root cause:** the two 5,000 ms timeouts (2026-10-28) were deadlines of
  Bun's 5 s default budget, diagnosed for the writer-guard scan in 1309 as a
  CPU-bound scan that only fits 5 s on a lightly loaded host; the two
  assertion mismatches are tracked by their owning cases. The group's end on
  `test:logged`'s 1,800 s absolute deadline after a 989 s admission wait is a
  host-capacity condition, not a test failure.
- **Fix:** `6302f96c6` (#2306) raised the default test and hook budget to a
  60 s hang watchdog (`tests/default-test-timeout.ts`); otherwise none in this
  change.
- **Owning cases:**
  - `raw StorageDatabase writers outside StorageService > name the store they
    write` (`apps/backend/src/core/storage/writer-guards.test.ts`, now
    `writer-guards-raw.test.ts`):
    [1309](../backend-services-and-tooling/1309-storage-writer-guard-raw-scan-timeout.md) (resolved); fixed by `6302f96c6`.
  - Cold projection `recovering` instead of `idle`
    (`apps/backend/tests/codex-subagent-cards.test.ts`):
    [0310](../native-agents-and-transcripts/0310-codex-subagent-cards-projection-wait-timeout.md) (open).
  - `typing after the sigil filters a maximal list without fetching,
    refreshing or scanning`
    (`apps/web/src/components/native-agent/AgentNativeTab.commands.test.tsx`):
    [0722](../native-agents-and-transcripts/0722-native-command-filter-projection-read.md) (resolved).
  - `root-change approval handles over-limit and still permits rejection`
    (`apps/web/src/components/federation/node-action-requests.test.tsx`):
    [2402](../web-ui/2402-root-change-approval-over-limit.md) (resolved); fixed
    by `6302f96c6`.
  - Aggregate 1,800 s runner deadline: not a flake (host admission capacity,
    as the 2026-11-15 triage records).
- **Reproduced:** no - sweep closure from the recorded evidence; a raised
  budget is weaker evidence than a reproduced fix.
- **Stress:** none run. A new failure of one of these tests is recorded
  against its owning case (or, with no owning case, as a new case in the
  owning group).
