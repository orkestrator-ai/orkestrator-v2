# Native sessions domain test hits an unnamed hook timeout in the workspace suite

- **ID:** 10193
- **Status:** resolved
- **Date observed:** 2026-12-08
- **Base:** `10972e28d61df472c36c53f99c3c8d2dd28a90bc`
- **Observed head:** `491b198f5` on `ui-performance-startup-9bf1df207dbc-r1`.
- **Test:** `(unnamed)` beforeEach/afterEach hook in
  `apps/web/src/lib/node-scope/domains/native-sessions.test.ts`.
- **Original command:** `mise run test:logged -- --name review-default-tests -- mise run test`.
  The workspace group reserved six slots, and the web package printed
  `2x PARALLEL`. On macOS, Bun 1.4.4 reported a hook timeout after 7,038.15 ms.
  The workspace group ran 47,769 tests across 3,276 files (47,522 passed,
  one failed, 246 skipped). The source guards, both root groups, bridges and
  Codex protocol lockfile passed.
- **Isolated reruns:** The aggregate runner reran the unchanged owner with
  one worker, with six passed and zero failed (180 ms of Bun test time, 301 ms
  logged). A separate
  `mise run test:logged -- --name startup-native-sessions-owner -- mise run test:files -- apps/web/src/lib/node-scope/domains/native-sessions.test.ts`
  also exited 0.
- **Evidence:** `workspace-web-backend-desktop-web-public-cli-protocol-toolchain.log.gz`
  and `rerun-apps-web-src-lib-node-scope-domains-native-sessions-test-ts.log.gz`
  in the logged runner's `orkestrator-test-run.NJuIBl` directory.

The owner file defines no local beforeEach/afterEach hook. A hook from the
shared web test preload is a possibility, but Bun did not identify the hook.
The workspace group passed on the previous aggregate attempt in the same
worktree.

## Sweep note (2026-12-16)

Base `fc552f5` on Linux with `ORKESTRATOR_HOST_REACHABILITY_CHECK=off`. Five owner runs without a hook timeout (375/375 combined). Still open. The owner defines no such hook. Capture individual preload hook durations during the macOS workspace run to identify which one stalled.

```bash
mise run test:logged -- --name wweb --show-output -- taskset -c 2,3 bun --cwd=apps/web test src/components/build-pipeline/PipelineFlowView.test.tsx src/lib/node-scope/domains/native-sessions.test.ts --parallel=2 --rerun-each=5 --only-failures
```

The four explicit beforeEach registrations in `tests/setup.ts` reset mocks,
hydration, draft timers and the flow reader synchronously. None names a
seven-second wait. With three busy loops on the same core the unchanged
owner also passed 20/20 runs (120 tests).

```bash
mise run test:logged -- --name whook --show-output -- bun scripts/test-under-contention.ts --core 1 --burners 3 -- bun --cwd=apps/web test src/lib/node-scope/domains/native-sessions.test.ts --parallel=2 --rerun-each=20 --only-failures
```

## Resolution (2026-12-30)

- **Root cause:** the same as
  [10010](../web-ui/10010-build-pipeline-agent-preload-hook-timeout.md). The
  shared test preload's hooks ran on Bun's own 5 s hook limit, and a stalled
  host exceeded it (7,038 ms here).
- **Fix:** `f24c6bdff` (2026-12-08) gave the preload hooks the 60 s test
  budget. The base of the recorded run, `10972e28d`, does not contain it, so
  this was never a failure of the fixed code.
- **Reproduced:** no — the earlier failure is not reproducible on code with
  the fix. `tests/unit/preload-hook-budget.test.ts` holds a hook past the old
  limit and passes.
- **Stress:** the owner passed 10 of 10 under contention on base `c98f6d378`.
  The job logs of 426 failed CI runs from 2026-12-08 to 2026-12-30 were
  searched, and this case does not appear.
