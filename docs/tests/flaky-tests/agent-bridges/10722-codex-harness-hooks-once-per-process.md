# Codex runtime harness hooks run in the first repeat only

- **ID:** 10722
- **Status:** resolved
- **Test:** every suite that imports the harness, for example
  `app-server-runtime-revert.test.ts` and
  `app-server-runtime-dispatch-absent.test.ts`
- **File:** `bridges/codex-bridge/src/app-server-runtime-test-harness.ts`
- **Date observed:** 2026-12-30
- **Base:** `c98f6d378`

`bun test <file> --rerun-each=4` failed from the third repeat: 16 passed and
32 failed for the revert suite, 21 passed and 11 failed for the
absent-dispatch suite.

## Resolution (2026-12-30)

- **Root cause:** the harness, not the bridge. It registered `beforeEach` and
  `afterEach` when it was imported. Bun evaluates an imported module once per
  process but the test file again for each repeat, so later repeats had no
  hooks. They shared one Codex home, and read the dispatch journal that an
  earlier repeat had left there.
- **In a normal run:** `--parallel` gives each file its own module registry,
  so suites did not influence each other there.
- **Fix:** each suite calls `useRuntimeHarness()` at its top level. A suite
  that forgets it fails at once with a message that says so.
- **Reproduced:** yes — the command above, before the fix. After it, all 41
  files passed with `--rerun-each=4` (3,208 passed, 0 failed).
- **Stress:** `bun scripts/test-under-contention.ts --core <n> --burners 4 --
  bun test <file> --parallel=2 --only-failures` on six of the suites passed 10
  of 10.
