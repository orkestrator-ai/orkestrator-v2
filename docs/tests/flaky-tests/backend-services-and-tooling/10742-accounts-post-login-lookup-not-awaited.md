# Accounts test reads the model lookup before it has happened

- **ID:** 10742
- **Status:** resolved
- **Test:** the case that checks the model catalogue lookup after a sign-in
- **File:** `apps/backend/src/core/agent-accounts/accounts.test.ts`
- **Date observed:** 2026-12-30
- **Base:** `c98f6d378`
- **CI runs:** 51048287776, 51145054252, 51148796263, 51357005883 and
  51883746472

## Resolution (2026-12-30)

- **Root cause:** the lookup is background work that the sign-in does not wait
  for, and it first reads the configuration and the last checks from storage.
  The test waited with one `await Promise.resolve()`, which is enough only
  when those reads are already done.
- **Fix:** the test waits for a promise that the stubbed lookup resolves.
- **Reproduced:** yes — with 100 ms added to the storage read, the old test
  failed and the new one passed. Without a delay the old test failed 3 of 10
  runs under contention.
- **Stress:** `bun scripts/test-under-contention.ts --core <n> --burners 4 --
  bun test <file> --parallel=2 --only-failures` passed 10 of 10 twice.
