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
- **Fix:** the test waited for a promise that the stubbed lookup resolves. The
  second cause below replaced that wait.
- **Reproduced:** yes — with 100 ms added to the storage read, the old test
  failed and the new one passed. Without a delay the old test failed 3 of 10
  runs under contention.
- **Stress:** `bun scripts/test-under-contention.ts --core <n> --burners 4 --
  bun test <file> --parallel=2 --only-failures` passed 10 of 10 twice.

## Second cause (2026-12-30)

Repeating the pull request's tests beside other work at `c73ff7cab`, with the
fix above, failed 1 of 20 runs of the file (load average 56 on 18 cores):
`expect(cacheReads).toBe(1)` received 2. A further 42 runs passed.

- **Root cause:** the test's setup. `addActiveClaudeAccount` makes the account
  active, and that starts a background lookup too. Nothing waited for it, so on
  a busy host it could reach the stubbed read after the counter was installed
  and be counted beside the renewal's own lookup. It could also resolve the
  promise the test waited for, so the test could pass before the renewal's
  lookup had happened. The flaw is older than the first fix, and it is not a
  fault in the product: an account switch and a renewal each refresh the list.
- **Fix:** `modelListChecksSettled` queues an empty run behind the background
  model list checks, which run one at a time. The test waits for it before it
  installs the counter and again before it reads the counter. No other test in
  the file counts lookups after `addActiveClaudeAccount`.
- **Reproduced:** yes — with the setup's lookup held for 20 ms and the final
  check for 100 ms, the test before this fix failed 19 of 20 runs with
  “Expected: 1, Received: 2”, and the fixed one passed 20 of 20.
- **Still detects:** with the renewal's lookup removed the fixed test received
  0, and with a second one added it received 2 (3 of 3 runs each).
- **Stress:** 66 of 66 fresh runs of the complete file passed, three at a time
  beside two loops of ordinary web and backend tests, all on 9 of 18 cores
  (load average 34 to 45). The failure was rare at that load, so the proof is
  the forced delay, not these runs.
