# Concurrent component runs lost Playwright traces

- **ID:** 10430
- **Status:** environmental
- **Observed:** 2026-12-21 on macOS arm64, base `689ae27c2059fe5664834304fe7c064b526186fb`.
- **Command:** `mise run test:logged -- --name browser --show-output -- mise run test:browser`, three workers. The 30-minute deadline interrupted the run after 1,584 of 2,440 component cases started, with nine failures and three interruptions.
- **Failure:** Three mobile Chromium cases reported `browserContext.close: ENOENT` for trace files under `output/playwright/test-results/.playwright-artifacts-{0,1,2}`. No assertion failure was reported for these cases.

| File | Test |
| --- | --- |
| `e2e/NativeChatShellRefreshShimmer.spec.ts:51` | the refresh highlight moves across the bars unless motion is reduced |
| `e2e/NativeChatShellDockNotice.spec.ts:191` | busy waits before offering a refresh and clears on recovery |
| `e2e/NativeChatShellDockNotice.spec.ts:191` | initial busy waits before offering a refresh and clears on recovery |

A focused Playwright invocation started in the same checkout during these three
cases. It used the same default output directory and failed to start its server
because port 1422 was occupied. The missing files on all three workers at that
point are consistent with Playwright clearing the output directory at startup.
Use a separate `--output` directory and a free `ORKESTRATOR_E2E_PORT` for every
overlapping invocation, including ones that might fail to start a server.

## Isolated reruns

With a free `ORKESTRATOR_E2E_PORT` per run, each complete owner passed on its
own with one worker. No test or timeout changed.

- `mise run test:logged -- --name NativeChatShellRefreshShimmer --show-output -- bunx playwright test --config e2e/playwright.config.ts NativeChatShellRefreshShimmer.spec.ts --workers=1 --output=output/agent-testing/sidebar-bg-d6fafd/NativeChatShellRefreshShimmer` had 9 passes and 1 desktop-only case skipped on mobile in 21.4 s.
- `mise run test:logged -- --name NativeChatShellDockNotice --show-output -- bunx playwright test --config e2e/playwright.config.ts NativeChatShellDockNotice.spec.ts --workers=1 --output=output/agent-testing/sidebar-bg-d6fafd/NativeChatShellDockNotice` had 18 passes in 58.7 s.

## Recurrence in a pipeline's Test step

- **Observed:** 2026-12-25 on Linux, at `469cfc8d7280062820dd29a39a65b2ef69e0f5cc`.
- **Command:** `mise run test:browser:files -- e2e/MultiReviewLaunchDialog.spec.ts e2e/MultiReviewTestStep.spec.ts e2e/PipelineTestStep.spec.ts e2e/TicketView.spec.ts`, 20:31:18 to 20:32:14 UTC.
- **Failure:** Nine mobile Chromium cases reported `browserContext.close: ENOENT` for files under `output/playwright/test-results/.playwright-artifacts-*`; three of them did so again on their retry and failed the command. No assertion failed.

| File | Test |
| --- | --- |
| `e2e/MultiReviewLaunchDialog.spec.ts:18` | maximum reviewer rows scroll while initial focus and actions remain usable |
| `e2e/TicketView.spec.ts:72` | a Review ticket with Notes opens on Notes, whose bar shows the PR and gates merging |
| `e2e/TicketView.spec.ts:118` | a ticket with no build has Notes disabled with the reason |

The same Test step started two more `test:browser:files` commands in this
checkout during that run, at 20:31:21 and 20:31:49. The second ran the whole of
`e2e/TicketView.spec.ts` and passed.

Review validation now gives each command its own output folder
(`reviewValidationOutputDir` in `tests/playwright-review-validation.ts`).

## A folder for every run

A folder per command was not enough. On 2026-12-31 a pipeline's Test step lost
traces twice with the same error:

- `e2e/public-site/static-html-frame.spec.ts` and
  `e2e/public-site/public-site.spec.ts` ran side by side from 20:59:25. The
  public-site config still had one fixed folder, and four tests of the second
  file failed.
- One command started two runs of `e2e/AgentAccountStatus.spec.ts`, which
  shared that command's folder. On the second attempt both runs passed. Neither
  attempt ended before its time limit, for another reason: the command's bare
  `wait` also waited for the validation shell's own watchdog, which is now
  disowned (`COMMAND_GUARD` in
  `apps/backend/src/core/review/validation-worker.ts`).

Each run of the component, public-site or preview suite now writes to a folder
of its own, `<start>-<pid>-<random>` (`tests/playwright-run-output.ts`). A
person's are in `output/playwright/runs/<suite>/`; review validation's are
inside the folder it used before. So overlapping runs in one checkout no
longer need a separate `--output`. They still need a free port each where they
share a network
([testing-guide.md](../../../development/testing-guide.md#where-a-browser-runs-output-goes)).
