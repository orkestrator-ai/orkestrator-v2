# Temporary-directory cleanup (0247) review validation

- **ID:** 1307
- **Status:** resolved
- **Date observed:** 2026-10-29

Host: Arch Linux, Bun 1.4.4, implementation commit `0e1c9ffe5`.
The failing owners below are unchanged by that commit. No tests were skipped,
loosened or reordered to conceal failures.

## Default suite

Command: `mise run test:logged -- --name review-fixes-default -- mise run test`.
Completed with exit 1 after 627.2 s. Root/agent support (471.3 s), bridges
(192.2 s), and the protocol lockfile (954 ms) passed. The workspace group
failed: backend had 10,163 passed, 89 skipped, 2 failed across 667 files;
web had 10,396 passed, 10 skipped, 3 failed across 655 files. Backend used
four Bun workers, web two, root one, and the bridge group two worker slots.
The browser suite below ran concurrently. Host load measured near the end
was 21.76 / 30.11 / 20.44; load is a possible contributor to deadline
failures, not an established explanation for every failure.

Evidence: `/tmp/orkestrator-test-run.VMMftv/summary.json` and its compressed
per-group logs; wrapper evidence `/tmp/orkestrator-test-run.uEqd1z/`.

Complete owner reruns used `mise run test:logged -- --name <label> -- bun test
--cwd <workspace> ./<owner> --parallel=1 --only-failures`. The following table
supplies the workspace and owner for each command; labels were respectively
`review-storage-guard`, `review-coordinator-starts`, `review-markdown-parse`,
`review-native-commands`, and `review-node-approval`.

| Workspace and owner | Aggregate failure | Complete owner rerun |
| --- | --- | --- |
| `apps/backend`, `src/core/storage/writer-guards.test.ts` | `raw StorageDatabase writers outside StorageService > name the store they write`: 5 s deadline, reported 8,026.58 ms. | Still failed at 5,875.95 ms; 35 passed, 1 failed, 10.5 s. `/tmp/orkestrator-test-run.UAm6wH/`. Not newly classified as flaky. |
| `apps/backend`, `src/core/commands/registry-coordinator.test.ts` | `coordinator command registry > deduplicates concurrent build starts`: `Associated build pipeline was not found`, 258.72 ms. | Complete unchanged owner passed in 9.1 s. Credible flake; the pending-association race needs investigation. |
| `apps/web`, `src/lib/chat/rich-markdown/incremental-parse.test.tsx` | `incremental parse reuse > a long streamed answer parses each completed segment once`: 5 s deadline, reported 5,695.01 ms. | Complete unchanged owner passed in 19.2 s. Credible aggregate deadline flake. |
| `apps/web`, `src/components/native-agent/AgentNativeTab.commands.test.tsx` | `AgentNativeTab commands > typing after the sigil filters a maximal list without fetching, refreshing or scanning`: expected 1 projection read, received 2, 2,432.99 ms. | Still failed with 2 reads, 2,547.23 ms; 25 passed, 1 failed, 11.7 s. `/tmp/orkestrator-test-run.k3Bfp8/`. Existing [0722](../native-agents-and-transcripts/0722-native-command-filter-projection-read.md); this occurrence is not isolated-green. |
| `apps/web`, `src/components/federation/node-action-requests.test.tsx` | `root-change approval handles over-limit and still permits rejection`: 5 s deadline, reported 6,158.20 ms. | Still failed at 6,311.44 ms; 10 passed, 1 failed, 9.1 s. `/tmp/orkestrator-test-run.W6gxdO/`. Not newly classified as flaky. |

Initial root-directory attempts to run the three web owner files collected no
tests because the root Bun configuration excludes `apps/web/src/**`. Only the
corrected workspace commands in this table count as owner reruns.

## Browser suite: incomplete and non-green

The preparation command was rerun verbatim with separate fixture ports:

```bash
ORKESTRATOR_E2E_PORT=15427 ORKESTRATOR_PUBLIC_E2E_PORT=45427 mise run test:logged -- --name browser -- mise run test:browser
```

This repaired the previous HTTP 403 from another checkout's fixture server.
E2E typechecking passed (2,041 files). The component suite used six workers.
After 606.6 s it was deliberately interrupted with SIGINT to its own
Playwright CLI, having reported failures in unchanged owners. Final result:
18 failed, 5 interrupted, 57 skipped, 785 not run, 173 passed; exit 130.
The public-site suite after the component command did not run. No browser
owner reruns were performed, so these failures are not newly classified as
flakes.

Failures included the two `AgentUsage.spec.ts:38` mobile cases, Agent Stop
layout in `BackgroundTaskOutcome.spec.ts:47`, the real-change recovery case
in `ChangeTracking.spec.ts:80`, Claude URL/pause rehydration, the restored
pane switcher, DesignCanvas, environment/global settings, five keyboard
shortcut cases, mail search, and two MultiReviewFlow cases. Most were 30 s
timeouts or missing controls; the full titles, errors and traces are retained
in `/tmp/orkestrator-test-run.dOl62H/browser.log.gz` and
`output/playwright/test-results/`.

## Changed-area checks

The nine focused backend owners passed (125 tests), including the added late
queue, stop-error, removed-storage, and Git exclude-write ordering cases.
The final worktree-location owner rerun passed in 10.4 s. The documentation
workspace guard passed. Changed-file formatting, lint, and backend production
and test typechecking passed. Preparation's passing repository-wide lint and
typecheck were reused; neither was rerun globally. No live-agent, Docker,
Electron or iOS qualification was performed for these test-only changes.

## Live logging review repair validation — 2026-11-01

Original command: `mise run test:logged -- --name review-repair-default -- mise run test`
on the shared macOS host, workspace/root/bridges/protocol reservations 5/1/2/1,
with the web package using two workers and the bridge packages one worker each.
The run waited 925 seconds for another worktree's aggregate reservation while
browser and Electron checks were also active. No assertion, timeout, skip or
implementation in this owner changed.

The same `incremental parse reuse > a long streamed answer parses each completed
segment once` case in `apps/web/src/lib/chat/rich-markdown/incremental-parse.test.tsx`
hit its five-second deadline (5,860.79 ms). The complete unchanged owner passed
in 14.6 s:
`mise run test:logged -- --name incremental-parse-owner -- bun test --cwd apps/web ./src/lib/chat/rich-markdown/incremental-parse.test.tsx --parallel=1 --only-failures`.
Evidence: aggregate `orkestrator-test-run.BSqVX9/workspace-web-backend-desktop-web-public-cli-protocol-toolchain.log`
(compressed at finalization). This is an intermittent deadline failure; host
contention is a hypothesis, not a demonstrated cause.

### Final default-suite verification — 2026-11-02

`mise run test:logged -- --name review-repair-default-controlled -- mise run test`
passed all four groups (exit 0, 741.9 seconds including a 540.5-second capacity
wait) at code commit `1144ea780`. The logging shutdown clock fix is in that
commit; the other owners listed here were unchanged. This green aggregate
does not establish a root cause for the still-open intermittent cases.

## Sweep note (2026-12-08)

Reviewed in the 2026-12-08 aggregate-validation-runs flake sweep (base
`922113751`); kept open.

- **Covered:**
  - `raw StorageDatabase writers outside StorageService > name the store
    they write` (`apps/backend/src/core/storage/writer-guards.test.ts`):
    [1309](../backend-services-and-tooling/1309-storage-writer-guard-raw-scan-timeout.md)
    (resolved).
  - `incremental parse reuse > a long streamed answer parses each completed
    segment once` (`apps/web/src/lib/chat/rich-markdown/incremental-parse.test.tsx`):
    fixed by `6302f96c6` (#2306); 5695.01 ms and 5860.79 ms against Bun's 5 s
    default, no explicit budget, observed 2026-10-29 and 2026-11-01.
  - `AgentNativeTab commands > typing after the sigil filters a maximal list
    without fetching, refreshing or scanning`
    (`apps/web/src/components/native-agent/AgentNativeTab.commands.test.tsx`):
    [0722](../native-agents-and-transcripts/0722-native-command-filter-projection-read.md)
    (resolved).
  - `root-change approval handles over-limit and still permits rejection`
    (`apps/web/src/components/federation/node-action-requests.test.tsx`):
    [2402](../web-ui/2402-root-change-approval-over-limit.md) (resolved).
  - The interrupted component-browser run's 18 failures (AgentUsage,
    BackgroundTaskOutcome, ChangeTracking, DesignCanvas, MultiReviewFlow and
    others): [0382](../web-ui/0382-component-browser-parallel-load.md)
    (open), the owning record for component-browser failures under parallel
    load.
- **Still uncovered:**
  - `coordinator command registry > deduplicates concurrent build starts`
    (`apps/backend/src/core/commands/registry-coordinator.test.ts`) - last
    observed 2026-10-29, `Associated build pipeline was not found` (258.72
    ms), an assertion rather than a deadline; no owning case (the
    coordinator-and-multi-review row 0960 owns the separate
    `registry-coordinator-nodes.test.ts`).
- **Tried:** searched every group index for `registry-coordinator` and
  `incremental-parse`. Reran the uncovered owner alone on `922113751` with
  `NODE_ENV=test mise run test:files -- apps/backend/src/core/commands/registry-coordinator.test.ts`:
  26 pass, 0 fail.
- **Needed:** a coordinator-and-multi-review owning case for the
  pending-association race in `deduplicates concurrent build starts`, which
  the case already calls a credible flake. Then this record can be
  resolved.

## Sweep note (2026-12-16)

Open on Linux at `fc552f5`. The registry-coordinator owner passed at three
workers. Need the association write and concurrent build-start reads at the
missing pipeline error. A capacity change cannot establish their order.

## Settlement (2026-12-31)

How the tests were run is in the
[group index](0000-index.md#settlement-of-2026-12-31).

| Test | Owner | Now |
| --- | --- | --- |
| Coordinator registry case | `apps/backend/src/core/commands/registry-coordinator.test.ts` | Passed 5 of 5 under load. |

Every other test this file names is listed under **Covered** in the sweep note
above: fixed, removed, not a flake, or in a case of its own.

Cases linked above that are still open:
[0382](../web-ui/0382-component-browser-parallel-load.md).

The other 5 unit test files named here that still exist also ran under load; all
passed every run.

Closed: nothing in this file is left without an owner.
