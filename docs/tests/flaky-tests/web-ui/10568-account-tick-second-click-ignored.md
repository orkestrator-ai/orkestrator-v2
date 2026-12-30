# Account tick test's second click is ignored

- **ID:** 10568
- **Status:** resolved
- **Date observed:** 2026-12-23
- **Test:** `automatic account switching in Settings > an account's tick goes by email, or by id when it has none`
- **File:** `apps/web/src/components/settings/AgentAccountsAutoSwitch.test.tsx:149`
- **Branch and base:** `update-backend-tests-ca95bffad3cc-r1` at `675fc0954`,
  base `0fc289553`. The branch changes two backend tests and one test of the
  environment rebuild section, not this component or its test.
- **Command:** `mise run test` on a 12-CPU x64 Linux host, load average 36 just
  before it started.
- **Failure:** the second `waitFor` expired after 1102.73 ms. The last
  `set_agent_account_auto_switch` call was still the first click's
  (`email: "a@example.com"`, `included: false`) instead of
  `accountId: "b"`, `included: true`.
- **Suite counts:** workspace group 51,621 tests across 3,579 files: 51,440
  passed, 179 skipped, 2 failed. The other failure was
  [10560](10560-rebuild-section-quick-poll-not-started.md).
- **Isolated rerun:** the runner's one-file rerun passed (`PASSED ALONE`,
  11.9 s).
- **Hypothesis (from reading the code, not reproduced):** the section disables
  every tick while a change is being saved (`disabled={busy}` in
  `AgentAccountsSection.tsx`). The test clicks the second tick as soon as the
  first command is recorded, which can be before the section is idle again, and
  a click on a disabled tick does nothing.
- **Next step:** hold the first command's reply open to reproduce it, then wait
  for the second tick to be enabled before clicking.

## Resolution (2026-12-30)

- **Root cause:** the section disables every tick while a change is being saved.
  The test clicked the second tick as soon as the first command was recorded, and
  a click on a disabled tick does nothing. That is the intended product behaviour.
- **Fix:** the test holds the first reply, checks that the ticks are disabled,
  releases it and waits for the tick to be enabled before clicking
  (`AgentAccountsAutoSwitch.test.tsx`).
- **Reproduced:** yes — delaying the first reply by 200 ms failed the old test;
  the fixed test holds the reply itself on every run.
- **Stress:** `bun scripts/test-under-contention.ts --core N --burners 3 -- bun
  test src/components/settings/AgentAccountsAutoSwitch.test.tsx` in `apps/web`, in
  12 fresh processes on one pinned core, beside eight other files stressed the
  same way: 12 of 12 passed.
