# Native sessions domain test hits an unnamed hook timeout in the workspace suite

- **ID:** 10193
- **Status:** open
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
