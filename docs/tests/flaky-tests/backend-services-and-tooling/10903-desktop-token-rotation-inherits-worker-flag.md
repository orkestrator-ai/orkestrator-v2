# Desktop token rotation test failed on a portable worker

- **ID:** 10903
- **Status:** resolved
- **Date observed:** 2026-12-31
- **Test:** `Electron backend process supervisor > rotates the shared HTTP credential
  without losing command access`
- **File:** `apps/desktop/tests/backend-process.test.ts`
- **Failure:** `Received promise that rejected`; the reason, once printed, was `Restart
  the worker to rotate its temporary credential.`

## Resolution (2026-12-31)

- **Root cause:** a portable worker refuses to rotate its temporary credential, and
  `ORKESTRATOR_PORTABLE_WORKER` tells a backend that it is one. An agent's shell on
  such a worker has that variable, and the backend that the test starts inherited
  it. The refusal was right. The failure is constant there and not a flake: it
  looked like one because runs that cleared the environment (173 of this test, all
  passed) sat beside runs that did not.
- **Fix:** the test starts its backend without that variable. It also awaits
  `setToken` directly, because `expect(…).resolves` does not print why a promise was
  rejected.
- **Reproduced:** yes — with the variable set the old test failed 3 of 3 and the new
  one passed 3 of 3. Without it both passed 3 of 3.
- **Not explained by this:** the record of 2026-10-19 in
  [0500](../aggregate-validation-runs/0500-agent-mail-main-merge-validation.md). The
  variable exists only since 2026-12-18. The one other way in which this test
  failed on the present code was a slow start,
  [10882](10882-fixed-limits-shorter-than-the-work.md).
- **Checked beside it:** 84 other files that own a named test passed once with the
  variables of a portable worker in place (3,439 passed, 7 skipped).
- **Two more tests with this cause:** `capabilities across two real backends…` in
  `apps/backend/tests/capabilities-two-node.integration.test.ts` and `machine load
  crosses two real backends…` in
  `apps/backend/tests/control-mcp-machine-load.integration.test.ts`. No old row names
  them, so they were not among the 84. They failed on the base as well, with `A
  portable worker cannot register machines.` Both now call `leavePortableWorker`, and
  both files passed with the variable set.
- **A third test, and the QA scripts:** all four tests of
  `apps/backend/tests/node-diagnostics-two-backends.test.ts` failed in the same way on
  a portable worker. That file now calls `leavePortableWorker` too. The scripts that
  share `scripts/qa-command-nodes-support.ts` gave their backends the whole
  environment, so there `qa-node-diagnostics.ts` stopped with `Authentication
  required`; the backends now get `isolatedBackendEnvironment`, which also
  keeps them out of the running agent's account.
