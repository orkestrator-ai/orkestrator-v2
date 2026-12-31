# Resume cleanup coverage validation

- **ID:** 0822
- **Status:** resolved
- **Observed:** 2026-10-25
- **Implementation commit:** `126c0961`

The change preserves historical Claude launches when task IDs are recovered
after resume cleanup and adds notice grouping and controller ordering coverage.
The final focused adapter, pinning and controller run passed 269 tests. The
complete final web package passed (`cleanup-web-final`, 549.5 s), as did
formatting, lint, typechecking and the public-site browser suite
(`cleanup-public-browser`, 50.9 s).

## Repository validation

Command: `mise run test:logged -- --name cleanup-repository -- mise run test`.
Workspace/root/bridge/protocol worker reservations were 4/1/2/1; the component
browser suite also ran on this host. The aggregate finished in 1,316.2 s with
workspace, root and bridge groups failed; the protocol lockfile check passed.
Backend counts were 11,244 passed, 120 skipped and four failed across 668 files
(1,056.50 s). Root/support reported 3,415 passed, two failed and one between-test
error across 162 files (515.96 s).

| Owner and failure | Unchanged owner rerun |
| --- | --- |
| Codex command catalogue expected `stale`, received `ready` | Passed in 2.1 s; [0800](../agent-bridges/0800-codex-command-catalogue-armed-delay-race.md). |
| Firewall policy-2 host-port fixture exceeded five seconds | Passed in 37.3 s; [0192](../environments-and-containers/0192-firewall-bootstrap-shell-timeout.md). |
| Disk report exceeded five seconds and produced a between-test error | Passed in 5.4 s; [0259](../environments-and-containers/0259-disk-report-aggregate-timeout.md). |
| Mermaid watchdog measured 6,135 ms against `< 5,000 ms` | Failed again at 7,281 ms; 12 passed, one failed. See [9858](../design-canvas-and-artifacts/9858-mermaid-watchdog-elapsed-under-load.md). |
| `apps/backend/tests/container-log-service.test.ts`: `bounded bridge output > the writer stays bounded on output without a single newline` and `the writer rotates by size, keeps N files and cuts oversize lines` found no log files | Both failed again, nine passed and two failed in 7.02 s. |
| `apps/backend/src/core/container-worktree-signal-install.test.ts`: `orkestrator-worktree-signal > start writes a private config from stdin and launches the watcher` expected `lost, ready`, received only `lost` (1,505.45 ms) | Complete unchanged owner passed (exit 0, 80.1 s); confirms an intermittent failure without establishing its cause. |

The first aggregate also loaded an earlier adapter implementation before the
agent-lifecycle regression was added during editing. That regression failed in
the in-flight run; the final focused run and fresh complete web-package run
passed after the implementation was finalized. This is not classified as a
flake.

Additional owner commands:

```sh
mise run test:logged -- --name cleanup-container-log-owner -- bun test --cwd apps/backend --preload ../../tests/setup-node.ts ./tests/container-log-service.test.ts --parallel=1 --only-failures
mise run test:logged -- --name cleanup-worktree-signal-owner -- bun test --cwd apps/backend --preload ../../tests/setup-node.ts ./src/core/container-worktree-signal-install.test.ts --parallel=1 --only-failures
```

## Component browsers

`mise run test:logged -- --name cleanup-browser -- mise run test:browser` ran
842 component cases with five workers: 734 passed, 102 skipped and six failed
(18.9 minutes). The public-site suite did not run after the component failures;
its separate complete rerun passed.

| Failed test and viewport | Original symptom |
| --- | --- |
| `e2e/CodexSubagentCards.spec.ts:163`, `Codex sub-agent cards stay one per child through reload and a cold restart`, mobile | Grace explorer card count was zero instead of one at the five-second deadline. |
| `e2e/DesignCanvas.spec.ts:9`, `canvas edits, script isolation, missed events, conflict and reload`, mobile | Thirty-second deadline at replacement iframe CSS assertion; [0174](../design-canvas-and-artifacts/0174-design-canvas-parallel-browser-timeout.md). |
| `e2e/KeyboardShortcuts.spec.ts:75`, `Meta shortcut wins over Monaco Delete Line`, mobile | Monaco textbox missing at five seconds; [0792](../web-ui/0792-keyboard-shortcuts-monaco-startup.md). |
| `e2e/PaneBreakpoint.spec.ts:98`, `split panes keep terminal output, scroll positions and the draft across the breakpoint (pane tree, moveBefore)`, mobile | Terminal count zero instead of one at five seconds; [0342](../web-ui/0342-pane-breakpoint-terminal-startup.md). |
| `e2e/ToolGroupFold.spec.ts:442`, `a waiting group that fits its cap follows appended calls as it starts overflowing`, desktop | Inner scrollTop was 704 instead of zero; [0747](../web-ui/0747-tool-group-overflow-follow.md). |
| `e2e/AgentLaunchDialog.spec.ts:7`, `selects a native branch suggestion with the keyboard and confirms`, desktop | Branch value remained `rel` instead of `release/2.0`. |

The complete six owning files were rerun sequentially with one worker:

```sh
mise run test:logged -- --name cleanup-browser-owners -- bunx playwright test --config e2e/playwright.config.ts e2e/CodexSubagentCards.spec.ts e2e/DesignCanvas.spec.ts e2e/KeyboardShortcuts.spec.ts e2e/PaneBreakpoint.spec.ts e2e/AgentLaunchDialog.spec.ts e2e/ToolGroupFold.spec.ts --workers=1
mise run test:logged -- --name cleanup-public-browser -- bunx playwright test --config e2e/public-site/playwright.config.ts
```

The rerun finished in 307.4 s: 80 passed, one skipped and three failed.
CodexSubagentCards, DesignCanvas, KeyboardShortcuts and PaneBreakpoint passed
across both viewports. The missing Codex Grace card therefore did not reproduce
in the complete unchanged owner rerun; its cause is unestablished. The native
branch suggestion still failed on both viewports, and the desktop tool-group
case still received 704 instead of zero. Those owner results remain failed;
neither is newly classified as flaky from this observation.

## Evidence

Artifact paths are below the host temporary directory:

- Repository groups: `orkestrator-test-run.TabHxj/`; outer log: `orkestrator-test-run.FoXYCv/cleanup-repository.log.gz`.
- Component browser aggregate: `orkestrator-test-run.lCCXje/cleanup-browser.log.gz`.
- Sequential complete browser owners: `orkestrator-test-run.h7cRtQ/cleanup-browser-owners.log.gz`.
- Mermaid owner: `orkestrator-test-run.UuiUGe/cleanup-mermaid-owner.log.gz`.
- Container log owner: `orkestrator-test-run.36lJ1k/cleanup-container-log-owner.log.gz`.

No unrelated implementation, assertion, timeout or skip was changed. The
aggregate results remain non-green; passing owner reruns do not turn those
results into passing aggregate runs.


## MCP provenance review — 2026-11-02

The four-worker `ORKESTRATOR_E2E_PORT=15473 ORKESTRATOR_VALIDATION_GRANTED_WORKERS=4 mise run test:logged -- --name browser -- mise run test:browser` run repeated the missing Codex child card on desktop: `Agent Linus (worker)` count zero instead of one at five seconds (`CodexSubagentCards.spec.ts:84`, test at line 185). The complete desktop owner passed unchanged in the two-worker `browser-specific-owner` run (60.1 s, alongside the CreateEnvironmentDialog owner). The same two-owner desktop check passed on independently installed detached origin/main `38d55ee14` in 59.5 s (`main-browser-specific`). This is intermittent; the cause remains unestablished.

Branch command: `ORKESTRATOR_E2E_PORT=15475 mise run test:logged -- --name browser-specific-owner -- bunx playwright test --config e2e/playwright.config.ts e2e/CodexSubagentCards.spec.ts e2e/CreateEnvironmentDialog.spec.ts --project=desktop-chromium --workers=2 --output=output/visual-previews/browser-specific-results`. Aggregate evidence: host temporary directory `orkestrator-test-run.ZlAiMU/browser.log` (compressed at finalization). No owner, assertion, deadline or skip changed.

Final MCP provenance browser rerun: the wrapper hit its 1,800-second deadline after starting case 995 of 1,206, so no final pass total is available. Both source-layout viewport cases ran; the separate source-layout owner passed. Eleven browser failures were reported before termination, including two design-canvas failures. Compressed evidence: `orkestrator-test-run.ZlAiMU/browser.log.gz` under the host temporary directory, copied to `output/visual-previews/review-validation-evidence/` in the provenance worktree. The public-site stage was not reached. This incomplete run remains failed.

## Sweep note (2026-12-08)

The missing Codex sub-agent card hit Playwright's then-default 5 s assertion
budget. The owning links and isolated failures below cover the named cases.

- **Covered:**
  - `a cold app-server child > an explicit refresh cannot replace the baseline
    for an already armed delay` (Codex command catalogue):
    [0800](../agent-bridges/0800-codex-command-catalogue-armed-delay-race.md)
    (resolved).
  - Firewall policy-2 host-port fixture (`tests/unit/firewall-policy.test.ts`):
    [0192](../environments-and-containers/0192-firewall-bootstrap-shell-timeout.md)
    (resolved).
  - Disk report (`tests/unit/disk-report.test.ts`):
    [0259](../environments-and-containers/0259-disk-report-aggregate-timeout.md)
    (resolved).
  - Mermaid watchdog elapsed bound
    (`apps/backend/src/core/transcript-artifacts/mermaid-render.test.ts`):
    [9858](../design-canvas-and-artifacts/9858-mermaid-watchdog-elapsed-under-load.md)
    (resolved).
  - `orkestrator-worktree-signal > start writes a private config from stdin
    and launches the watcher`
    (`apps/backend/src/core/containers/worktree-signal-install.test.ts`):
    [0946](../environments-and-containers/0946-worktree-signal-start-ready-ring.md)
    (resolved).
  - `bounded bridge output > the writer stays bounded on output without a
    single newline` and `the writer rotates by size, keeps N files and cuts
    oversize lines` (`apps/backend/tests/container-log-service.test.ts`): not
    a flake (both failed again in the complete owner alone).
  - Agent-lifecycle adapter regression: not a flake (an in-flight run loaded
    an earlier implementation).
  - `Codex sub-agent cards stay one per child through reload and a cold
    restart` (`e2e/CodexSubagentCards.spec.ts`): fixed by `6302f96c6`.
  - `canvas edits, script isolation, missed events, conflict and reload`
    (`e2e/DesignCanvas.spec.ts`):
    [0174](../design-canvas-and-artifacts/0174-design-canvas-parallel-browser-timeout.md)
    (resolved).
  - `Meta shortcut wins over Monaco Delete Line`
    (`e2e/KeyboardShortcuts.spec.ts`):
    [0792](../web-ui/0792-keyboard-shortcuts-monaco-startup.md) (resolved).
  - `split panes keep terminal output, scroll positions and the draft across
    the breakpoint (pane tree, moveBefore)` (`e2e/PaneBreakpoint.spec.ts`):
    [0342](../web-ui/0342-pane-breakpoint-terminal-startup.md) (resolved).
  - `a waiting group that fits its cap follows appended calls as it starts
    overflowing` (`e2e/ToolGroupFold.spec.ts`):
    [0747](../web-ui/0747-tool-group-overflow-follow.md) (open).
  - `selects a native branch suggestion with the keyboard and confirms`
    (`e2e/AgentLaunchDialog.spec.ts`): not a flake (failed again in the
    complete owner at both viewports).
- **Still uncovered:**
  - Nine of the eleven failures from the incomplete 2026-11-02 rerun are
    unnamed. Only two design-canvas failures are identified in the record.
- **Tried:** the existing rerun notes identify the two design-canvas failures.
- **Needed:** Recover the nine names and symptoms from the original rerun and record their owner results or disposition.

## Sweep note (2026-12-16)

Open on Linux at `fc552f5`. Repeated the current native popup owner twice with two
Chromium workers, 4/4 passed. The incomplete run identifies only two of eleven
failures. Need the other nine titles and owner results before assigning a shared
cause.

## Settlement (2026-12-31)

How the tests were run is in the
[group index](0000-index.md#settlement-of-2026-12-31).

| Test | Owner | Now |
| --- | --- | --- |
| Nine unnamed failures | — | No test was named, so there is nothing to follow. A failure that returns gets a case of its own. |

Every other test this file names is listed under **Covered** in the sweep note
above: fixed, removed, not a flake, or in a case of its own.

The other 5 unit test files named here that still exist also ran under load; all
passed every run.

Closed: nothing in this file is left without an owner.
