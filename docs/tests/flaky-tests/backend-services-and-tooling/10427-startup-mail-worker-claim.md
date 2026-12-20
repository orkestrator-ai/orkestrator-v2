# Worker mail claim during startup recovery

- **ID:** 10427
- **Status:** resolved
- **Date observed:** 2026-12-20
- **Base commit:** `893c710a7f30fbc955199e96328c5d2980e7e740`
- **Test:** `OrkestratorBackend startup background work (efficiency L-3, D-5) > gateway startup proceeds while mail recovery holds presence and delivery`
- **File:** `apps/backend/src/core/index-startup-background.test.ts`
- **Original command:** `mise run test` with Bun 1.5.0 and four parallel backend workers.
- **Failure:** At 107.80 ms the storage `loadConfig` spy had one call while interrupted delivery recovery was held. The test expected zero before releasing the gate.
- **Suite counts:** The workspace group ran 50,042 tests with 49,807 passes, 233 skips and two failures. The renderer startup size check also failed in isolation at the base commit.
- **Isolated rerun:** The aggregate's single-worker rerun passed in 847 ms. `mise run test:files -- apps/backend/src/core/index-startup-background.test.ts` passed all five tests in 933 ms.
- **Hypothesis:** The worker claim guard and its assertion were added while the aggregate was running. A worker could have loaded the earlier implementation before reading the new test. The run does not establish which implementation it loaded. A fresh run with both files fixed in place is needed to distinguish this from a race.
- **Stress:** The spy now measures calls between the start of the claim and gate release, with a positive check after release. `mise run test:logged -- --name startup-background-stress -- bun --cwd=apps/backend test ./src/core/index-startup-background.test.ts --preload ../../tests/setup-node.ts --parallel=1 --rerun-each=20 --only-failures` passed in 21.7 s.
- **Root cause (2026-12-20):** The assertion counted every `StorageService.loadConfig` call between the claim and the gate release. Startup no longer waits for mail recovery, so unrelated background startup readers now run inside that window; the startup cleanup sweep's `chosenWorkspaceRoots` (`environments/cleanup-reconciler.ts`) reads config, for example. The spy could not tell their reads from the claim's. The assertion also checked the held recovery spy before recovery was guaranteed to reach it.
- **Fix:** The test now waits for recovery to enter the held step, then asserts order instead of counts: nothing lists deliverable mail (`listPendingAgentMailInjects`) before `recoverInterruptedAgentMailInjects` finishes, the claim stays unsettled while recovery is held, and a later `init()` does not sweep again. `AgentMailService` claims now start or join recovery whenever it has not completed. `agent-mail-service-recovery.test.ts` covers a claim arriving before any `init()`.
- **Fix verification:** `mise run test:logged -- --name startup-background-stress -- bun --cwd=apps/backend test ./src/core/index-startup-background.test.ts --preload ../../tests/setup-node.ts --parallel=1 --rerun-each=20 --only-failures` passed (10.8 s). The same file with `index-pr-monitor.test.ts` and `agent-mail-service-recovery.test.ts` at `--parallel=3 --rerun-each=10` passed (7.8 s).
