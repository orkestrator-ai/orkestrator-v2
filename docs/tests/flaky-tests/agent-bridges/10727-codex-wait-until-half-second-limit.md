# Codex runtime tests: `waitUntil` gives up after 500 ms

- **ID:** 10727
- **Status:** resolved
- **Test:** every case that waits with the harness's `waitUntil` and its
  default limit
- **File:** `bridges/codex-bridge/src/app-server-runtime-test-harness.ts`
- **Date observed:** 2026-12-30
- **Base:** `c98f6d378`

## Resolution (2026-12-30)

- **Root cause:** the limit itself. `waitUntil` polls for a condition that
  real file work produces, and reported a failure when that took longer than
  500 ms.
- **Fix:** the default is now 20 s, below the test budgets, so a real hang
  still fails with the caller's message. A condition that holds sooner returns
  as soon as before.
- **Reproduced:** yes — with 700 ms added to file writes, 32 different tests
  failed at the 500 ms limit. With 600 ms added, five files failed at the old
  limit and passed 65 of 65 at the new one.
- **Stress:** `bun scripts/test-under-contention.ts --core <n> --burners 4 --
  bun test <file> --parallel=2 --only-failures` on six of the suites passed 10
  of 10.
- **Not the same as 10305:** that case is about Bun 1.4.4 on macOS and stays
  open.
