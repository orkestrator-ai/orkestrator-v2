# Account switching: the error of a missing account was on the page twice

- **ID:** 11032
- **Status:** resolved
- **Test:** `account switching and errors rehydrate from the real backend`
- **File:** `e2e/agent-testing/agent-accounts.spec.ts`
- **Date observed:** 2026-12-31
- **Base:** not recorded in the report

The test step of the build for pull request 3173, which does not touch accounts,
failed in `mise run test:agent:browser:isolated`. The wait for
`Unknown agent account`, once on the page, found it twice. The worker count was
not reported and the file was not rerun alone at the time.

## Resolution (2027-01-01)

- **Root cause:** the page, and a check that did not say which message it meant.
  The test removes an account behind the page's back and then clicks **Use** on
  its row. The backend refuses the switch and the page shows that above the
  list. The row stayed, and its usage line shows the same text when its own read
  finds the account missing. That second message depends on timing: the switch
  to the host login just before makes every row read its usage again. If that
  read reaches the backend before the account is removed, the line says something
  else and the test passed. If it arrives after, the text is there twice.
- **Is twice right?** No. Both messages are true, but the row is for an account
  that no longer exists, so nothing in it can be used.
- **Fix:** after a refused action `AgentAccountsSection.tsx` reads the list of
  accounts again. The missing account's row goes, its usage line with it, and
  the answer to the switch stays. That answer is now an alert, which screen
  readers announce. If the list cannot be read, the answer and the list stay as
  they were, and the row's usage line leaves out the text the answer already
  gives.
- **The test** makes the usage line read the missing account first, so every run
  starts from the state that failed. It then expects the error in the section's
  alert, the row gone and the text once. No timeout, retry or skip was added.
- **Reproduced:** yes. With the row's usage read held in the browser until the
  account was removed, the old test failed with `strict mode violation …
  resolved to 2 elements`: the section's message and the one in the
  `Fixture account` row. Without the hold, the read was answered before the
  removal, the text was there once and the old test passed.
- **Still detects:** with the switch's error no longer shown, the new test fails
  at the alert, although the usage line had shown the same text. With the list
  not read again, it fails because the row stays.
- **Stress:** `mise run test:agent:browser:isolated agent-accounts.spec.ts`
  was started six times with the finished change, on a 16-core Linux host that
  other builds kept at a load average of 37 to 86. Five runs passed, all four
  cases of the file each time. In the other, at the highest load, the profile
  did not start within its two minutes, so no test ran.
