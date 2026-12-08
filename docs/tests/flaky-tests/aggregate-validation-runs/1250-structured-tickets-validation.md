# Structured tickets (todo 0742) branch validation

Current path for the relocated file: `apps/backend/src/core/build-pipeline/service-rewind-follow-ups.test.ts`.

- **ID:** 1250
- **Status:** resolved
- **Date observed:** 2026-10-28
- **Command:** `mise run test`, on the ticket kinds, tiled view and checkable
  criteria branch (three commits on `68c84506c`).
- **Host admission:** the run waited for another worktree's exclusive test
  lease before starting. Codex protocol lockfile, bridges and root passed; the
  workspace group failed after 1,318 seconds.
- **Evidence:** `orkestrator-test-run.qjOxTa` under the host temporary
  directory.

| Owner | Aggregate failure | Complete unchanged owner rerun |
| --- | --- | --- |
| `apps/backend/src/core/agent-tools.test.ts` | `agent Kanban tools > bounds large ticket responses and does not duplicate full content` timed out at 5,210 ms. | `bun test --cwd apps/backend --preload ../../tests/setup-node.ts ./src/core/agent-tools.test.ts` passed (6.0 s for the file). The one test runs in 1.9–2.0 s alone on this branch and 1.5–2.2 s on a clean `origin/main` checkout. |
| `apps/backend/tests/codex-subagent-cards.test.ts` | `each child keeps one card, its transcript and status across a fresh backend and a cold restart` failed at 1,809 ms. Recurrence of [0310](../native-agents-and-transcripts/0310-codex-subagent-cards-projection-wait-timeout.md). | Passed alone (2.5 s). |
| `apps/desktop/electron/application-logging.test.ts` | `application logging shutdown > closes the log only after pending output settles` failed at 28 ms. Same fixed-sleep shutdown family as [0712](../electron-and-desktop/0712-application-logging-flush-deadline-under-load.md). | Failed once more on the first isolated rerun, then passed four isolated reruns in a row. The branch does not touch `apps/desktop`. |
| `packages/cli/tests/command-surface.test.ts` | `native shell completion execution > zsh bashcompinit parses option values and offers short flags` timed out at 5,026 ms. The zsh sibling of [0955](../backend-services-and-tooling/0955-cli-fish-completion-aggregate-timeout.md). | Passed alone (5.6 s for the file). |

No implementation, assertion, wait, timeout or skip in these four owners
changed. The branch changes the agent ticket tools, but the bounded-output test
times the same as on `main` when run alone.


## Criterion verification review — 2026-10-28

The review repair run used `mise run test:logged -- --name review-repair-default -- mise run test` and waited 559 seconds for another worktree's lease. Its protocol check passed. The first run also exposed an inconsistent Kanban card fixture: it supplied checked sections with empty text mirrors and no sections basis. The new stale-mirror projection correctly discarded that fixture's criteria. The fixture now uses `ticketContentFromSections`; its complete owning file and root typecheck pass.

The unrelated failures observed before stopping that superseded run are retained as validation limitations:

| Owner | Aggregate failure | Complete owning-file rerun |
| --- | --- | --- |
| `bridges/codex-bridge/src/testing/fake-codex-app-server.test.ts` | Five-second version-probe timeout. | Passed unchanged in 1.4 s; recurrence recorded in [0210](../agent-bridges/0210-fake-codex-process-timeout.md). |
| `tests/unit/components/GitHubCloneIntegration.test.tsx` | Empty-destination alert did not appear within the assertion window. | Passed unchanged in 10.5 s; recurrence recorded in [0352](../web-ui/0352-github-picker-non-git-destination-alert.md). |
| `tests/unit/efficiency/harness.test.ts` | Unchanged pipeline session case timed out at 5024 ms. | Passed unchanged in 8.9 s; recurrence recorded in [0788](../backend-services-and-tooling/0788-efficiency-checkpoint-aggregate-timeout.md). |
| `tests/unit/test-tiers.test.ts` | SIGINT cleanup expected exit 0 but received 130. | Passed unchanged in 7.2 s. |
| `tests/unit/disk-report.test.ts` | Five-second process deadline. | Still failed in a three-owner rerun (23.5 s combined); no new isolated pass established. |
| `packages/cli/tests/command-surface.test.ts` | zsh completion timed out after five seconds. | Still failed alone (13.9 s); no new isolated pass established. |
| `apps/web/src/components/native-agent/AgentNativeTab.commands.test.tsx` | Projection read count was two instead of one. | Still failed alone (12.9 s), matching [0722](../native-agents-and-transcripts/0722-native-command-filter-projection-read.md). |

Additional root-change approval and transcript-artifact cleanup failures in the workspace group have not been isolated. No assertions, timeouts or skips in these unrelated owners were changed. The superseded run was stopped after 1,139 seconds, preserving its failure artifacts. The exact aggregate command was started again after repairing the Kanban card fixture; it then queued behind another worktree's exclusive lease. No passing aggregate result was established in this repair turn.


## Backend logger review repair — 2026-11-02

An attempted focused invocation placed `--cwd apps/backend` before `test`,
so Bun selected the package's `test` script and expanded the command to all
backend `src` and `tests`, with four parallel workers. This unintended broad
run was stopped after 146.3 s (exit 130); no complete-suite counts were
established. Before interruption, `agent Kanban tools > bounds large ticket
responses and does not duplicate full content` timed out at 5,668.33 ms and
reported an ECONNRESET from its in-flight MCP fetch.

The complete unchanged owner passed alone (exit 0, 10.1 s):

```sh
mise run test:logged -- --name agent-tools-isolated -- bun test --cwd apps/backend ./src/core/agent-tools.test.ts --parallel=1 --only-failures
```

The original invocation was `mise run test:logged -- --name review-fix-backend
-- bun --cwd apps/backend test`, followed by these paths and flags:

```text
src/core/containers/worktree-signal.test.ts src/core/containers/host-reachability.test.ts src/core/commands/review.test.ts src/core/build-pipeline-service-rewind-follow-ups.test.ts src/core/index.test.ts tests/gateway-base.test.ts src/gateway-result-channels.test.ts src/remote-bandwidth-baseline.test.ts src/sse-route-probe.test.ts src/sse-route-probe.integration.test.ts src/preview-latency-baseline.test.ts --parallel=4 --only-failures
```

Evidence: host temporary artifact directory `orkestrator-test-run.Lba259`,
`review-fix-backend.log.gz`. The corrected focused invocation uses
`bun test --cwd apps/backend` and passed in 30.2 s. No implementation,
assertion, timeout or skip in the Kanban owner changed; contention remains
an unproven hypothesis.

## Subagent model review rerun — 2026-11-04

`mise run test:logged -- --name review-default-tests -- mise run test` repeated
`native shell completion execution > zsh bashcompinit parses option values and offers short flags`
in `packages/cli/tests/command-surface.test.ts` with two CLI workers:
`run.status` was null instead of zero, and the test timed out at 5,007.34 ms.
CLI totals were 464 passed and one failed across 34 files (26.73 seconds).
Workspace had 11 successful tasks out of 13; the other failure was preview
ingress metrics (case 3571). Root, bridges and protocol groups passed.
The aggregate took 974.8 seconds, including about 544 seconds queued.

The complete unchanged owner passed in 1.5 seconds with
`mise run test:logged -- --name cli-command-surface-isolated -- bun test --cwd packages/cli ./tests/command-surface.test.ts --preload ../../tests/setup-node.ts --parallel=1 --only-failures`.
Evidence: `/var/folders/hc/8ntcxqnj4916wj9cxy6vx16c0000gn/T/orkestrator-test-run.Nq27Lg/workspace-web-backend-desktop-web-public-cli-protocol-toolchain.log.gz`.
No owning code, assertions, timeouts or skips changed; root cause remains open.

## Resolution (2026-12-08)

Closed by the 2026-12-08 aggregate-validation-runs flake sweep: fixed on main
and covered by owning-group cases.

- **Root cause:** the Kanban-tools and zsh-completion failures were starved
  deadlines of Bun's 5 s default budget on a loaded host (5,026 to 5,668 ms,
  2026-10-28 to 2026-11-04), each owner passing alone; neither test set its
  own budget. Every other failure is a flake tracked by its owning case. The
  Kanban card fixture was a real branch defect, and the root-change approval
  and transcript-artifact cleanup failures of the superseded run were not
  named or isolated.
- **Fix:** `6302f96c6` (#2306) raised the default test and hook budget to a
  60 s hang watchdog (`tests/default-test-timeout.ts`); none in this change
  for the owning cases.
- **Owning cases:**
  - `agent Kanban tools > bounds large ticket responses and does not duplicate
    full content` (`apps/backend/src/core/agent-tools.test.ts`): fixed by
    `6302f96c6`.
  - `each child keeps one card, its transcript and status across a fresh
    backend and a cold restart` (`apps/backend/tests/codex-subagent-cards.test.ts`):
    [0310](../native-agents-and-transcripts/0310-codex-subagent-cards-projection-wait-timeout.md)
    (open).
  - `application logging shutdown > closes the log only after pending output
    settles` (`apps/desktop/electron/application-logging.test.ts`):
    [0712](../electron-and-desktop/0712-application-logging-flush-deadline-under-load.md)
    (resolved; the case names it the same fixed-sleep shutdown family).
  - `native shell completion execution > zsh bashcompinit parses option values
    and offers short flags` (`packages/cli/tests/command-surface.test.ts`):
    fixed by `6302f96c6`; siblings
    [0955](../backend-services-and-tooling/0955-cli-fish-completion-aggregate-timeout.md)
    and
    [9944](../backend-services-and-tooling/9944-cli-bash-completion-aggregate-timeout.md)
    (resolved).
  - Fake Codex version probe
    (`bridges/codex-bridge/src/testing/fake-codex-app-server.test.ts`):
    [0210](../agent-bridges/0210-fake-codex-process-timeout.md) (open).
  - Empty-destination alert (`tests/unit/components/GitHubCloneIntegration.test.tsx`):
    [0352](../web-ui/0352-github-picker-non-git-destination-alert.md)
    (resolved).
  - Pipeline session case (`tests/unit/efficiency/harness.test.ts`):
    [0788](../backend-services-and-tooling/0788-efficiency-checkpoint-aggregate-timeout.md)
    (environmental).
  - SIGINT cleanup exit 130 (`tests/unit/test-tiers.test.ts`):
    [9945](../backend-services-and-tooling/9945-test-tiers-sighup-wrapper-exit-129.md)
    (resolved; same file's signal-forwarding case).
  - Disk report (`tests/unit/disk-report.test.ts`):
    [0259](../environments-and-containers/0259-disk-report-aggregate-timeout.md)
    (resolved).
  - `AgentNativeTab commands > typing after the sigil filters a maximal list
    without fetching, refreshing or scanning`
    (`apps/web/src/components/native-agent/AgentNativeTab.commands.test.tsx`):
    [0722](../native-agents-and-transcripts/0722-native-command-filter-projection-read.md)
    (resolved).
  - Preview ingress metrics (`apps/desktop/tests/preview-transport-manager.test.ts`):
    [3571](../previews-annotations-and-gateway/3571-preview-ingress-metrics-timer.md)
    (resolved).
  - Kanban card fixture: not a flake (a branch fixture defect, repaired).
- **Reproduced:** no - sweep closure from the recorded evidence; a raised
  budget is weaker evidence than a reproduced fix.
- **Stress:** none run. A new failure of one of these tests is recorded
  against its owning case (or, with no owning case, as a new case in the
  owning group).
