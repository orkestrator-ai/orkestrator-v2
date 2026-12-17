# readZombieExit's zombie did not appear within three seconds under load

- **ID:** 10384
- **Status:** open
- **Date observed:** 2026-12-17
- **Base commit:** `39ad777f0cc45f829419ea46df2869956fc59428` (merge base of the observing branch `verify-transcript-layout-6615566f32ba-r1`)
- **Test:** `readZombieExit > reports the true outcome of a zombie (kill -KILL $$)`
- **File:** `packages/protocol/src/node/shell-process-state.test.ts:77` (thrown from `withZombie`, line 53)
- **Original command:** `mise run test:logged -- --name review-default-tests -- mise run test` (macOS, Multi Review address-findings rerun)
- **Worker configuration:** protocol workspace tests in the concurrent default aggregate, beside the web, backend and other workspace packages.
- **Failure:** `error: no zombie appeared within 3 s (pid 85733)` after 3009.07 ms.
- **Suite counts:** protocol workspace 6,515 passed and 1 failed; every other group passed (root, root node-only, root and agent-support, bridges). Test groups finished in 561.1 s.
- **Evidence:** `/var/folders/w0/qhqx9hyx0kz0625nb35b7vv40000gq/T/orkestrator-test-run.a6YZ2z/workspace-web-backend-desktop-web-public-cli-protocol-toolchain.log.gz`.
- **Isolated rerun:** the aggregate runner reran `packages/protocol/src/node/shell-process-state.test.ts` alone once: 9 passed, 0 failed, 1.0 s.
- **Scope:** the observing branch changes neither `shell-process-state.ts` nor its test. No test or timeout was loosened.
- **Hypothesis:** none established. `withZombie` polls `ps -o stat=` every 10 ms for three seconds; on a loaded host the child shell may not have been scheduled to write its pid and exit within that window. Related to, but distinct from, the classification cases fixed in 7271 and 9840.
