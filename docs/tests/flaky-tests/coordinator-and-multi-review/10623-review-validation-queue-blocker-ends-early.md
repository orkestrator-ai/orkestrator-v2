# The review validation queue browser test never sees a queue reason

- **ID:** 10623
- **Status:** resolved
- **Date observed:** 2026-12-29
- **Base commit:** not recorded; the failed run predates the merge of #3076 (`79769d4c8`).
- **Test:** `review validation queues across worktrees and runs while its environment is inactive`
- **File:** e2e/agent-testing/browser-gateway.spec.ts
- **Original command:** `mise run test:agent:browser:isolated`, with the host's CPU at 100%.
- **Worker configuration:** one Playwright worker per isolated profile.
- **Failure:** the poll for the first command's `queueReason` to contain "slots" waited 30 s; the reason stayed `undefined`. The poll before it had already seen the command as `queued`.
- **Isolated rerun:** passed in a later isolated run and in a run of the complete spec file the same evening.
- **Artifacts:** none left; the worktree with the failed run's output was deleted.
- **Related:** the same test missed an earlier 5 s deadline in [1101](../aggregate-validation-runs/1101-codex-typed-prompts-0211-validation.md), a different symptom.

## Resolution (2026-12-29)

- **Root cause:** the test, not the product. The run that fills the two simulated slots was `sleep 6`, so it gave them back on its own clock whether or not the test had read the queue reason. A worker removes the reason once its command is admitted, so a test that reads it after those six seconds polls a value that cannot come back.
- **Second fault, same line:** the scheduler sizes a command by the CPU it used before. After one run in a profile, `sleep 6` was sized at one slot, so the second run started at once and never queued. A fresh isolated profile has no such history, so this did not cause the recorded failure; it failed every repeat in one profile.
- **Fix:** the blocking command runs until the test removes a temporary directory, which it does after it has read the reason and switched to the other environment. Cleanup removes the directory first, so the blocker also ends when cancelling it fails. The directory's path is new in every run, so the command has no history. The test now also checks that the second run is still queued after the switch. No wait of the test became longer; the blocker's own time limit went from 10 s to 120 s, the test's time limit, as a bound for a test that dies.
- **Reproduced:** yes. All in one isolated `dev:test` profile with the two-slot scheduler, on a host with 16 cores at load 30 to 35:
  - Unchanged test, no delay: passed; the reason was there 0.6 s after the blocker started.
  - 6.5 s pause between the `queued` read and the reason read (with a fresh blocker command): failed as recorded. The reason was there at 0.5 s; at 7.1 s the command was `running` with no reason, then `passed`.
  - 6.5 s pause before the second run starts: failed one check earlier, because the command was never seen as `queued`.
  - No fresh command, third run in the profile: the second run was `running` at 0.6 s while the blocker still ran. The scheduler's `usage` table held the measured CPU of the earlier runs.
  - Fixed test with both 6.5 s pauses, in that same profile: passed.
- **Stress:** `mise run test:logged -- --name queue-case-loaded -- bunx playwright test --config e2e/agent-testing/playwright.browser.config.ts e2e/agent-testing/browser-gateway.spec.ts --workers=1 --repeat-each=2 --grep "review validation queues across"` passed 2 of 2 beside 32 busy loops on 16 cores.
- **Changed after these runs:** they used a first version of the fix, whose blocker waited for a file to appear instead of a directory to go. The order of the test's steps is the same.
- **Isolated suite:** at `3ea61483e`, which has the final version, this case passed in 22.4 s in `mise run test:agent:browser:isolated` (2026-12-30, three shards, one worker each). That run failed on another case, [2930](../previews-annotations-and-gateway/2930-capped-file-tree-exceeds-test-budget.md).
- **Not shown:** the failure was reproduced with an injected pause, not with load alone, and which slow step used up the six seconds in the recorded run is unknown.
