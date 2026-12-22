# readZombieExit's zombie did not appear within three seconds under load

- **ID:** 10384
- **Status:** resolved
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

## Resolution (2026-12-22)

- **Root cause:** `withZombie` started a child from a shell that then replaced
  itself with `sleep`, so that nothing would reap the child. If the child
  exited before that `exec`, a shell that reaps its own children collected it
  and no zombie could ever appear. Waiting longer would not have helped.
- **Fix:** the child waits for a release file, which the test writes once
  `ps` shows that the parent is `sleep`. The three-second limit is now a 20 s
  bound that only catches a hang. If the fixture fails before the release, the
  child exits when the fixture's directory is removed, or after 6,000 polls when
  the test process was killed first; two `withZombie` cases check the former.
- **Reproduced:** yes, on Linux through the shared helper — with `bash` as the
  parent and a 0.3 s delay before its `exec`, both `groupHasLiveMember` cases
  failed with `no zombie appeared within 3 s` at about 3,009 ms before the fix
  and passed after it. The recorded `readZombieExit` case runs only on macOS
  and was not run there.
- **Stress:** on Linux,
  `bun test --cwd packages/protocol --preload ../../tests/setup-node.ts --isolate --parallel=1 --only-failures ./src/node/shell-process-state.test.ts --rerun-each=20`
  passed 60 of 60 (the six macOS cases skipped), beside seven other owners'
  stress runs.
