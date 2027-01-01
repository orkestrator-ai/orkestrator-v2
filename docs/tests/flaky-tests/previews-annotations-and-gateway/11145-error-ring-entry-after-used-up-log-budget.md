# The error ring test expects a log entry as if it were the profile's first

- **ID:** 11145
- **Status:** resolved
- **Observed:** 2027-01-01, once on a Linux host, in the Test step of pull request
  #3211, which does not touch this code. It ran last of 22 tests in its profile.
- **Command:** `mise run test:agent:browser:isolated`, one Playwright worker per
  profile.
- **Base:** `30259eb0c`
- **Test:** `a browser tab sends its error ring to its backend's essential log, within its share`
- **File:** `e2e/agent-testing/renderer-error-ring-browser.spec.ts`
- **Failure:** the entry had a sixth field, `suppressed`, beside the five expected.

## Resolution (2027-01-01)

- **Root cause:** the test. The essential log writes 10 entries of one event, then
  one per 10 minutes, and the next entry it writes says in `suppressed` how many it
  held back ([A repeating fault](../../../architecture/logging.md#a-repeating-fault)).
  All tests in a profile share that budget. The test assumed that it was unused.
- **Who used it:** in a run of the same 22 tests on another host, five entries came
  before this test's own:
  - one from `file save conflicts preserve both versions…`: Monaco's `TextModel
    got disposed before DiffEditorWidget model got reset`;
  - four from the graph designer tests: the browser's notice `ResizeObserver loop
    completed with undelivered notifications`.

  A tab reports what is new every 10 s, so a slower run writes more entries. The
  log of the run that failed was removed with its profile, so its entries are not
  known.
- **A second way to fail:** with the budget used up and not yet refilled, no entry
  is written at all, and the test gave up after 90 s.
- **Fix:** the test accepts `suppressed`, as a positive whole number only, and
  fails for any other field the log does not document
  (`e2e/agent-testing/renderer-error-entry.ts`, with its own unit tests). It
  finds its entry by the error's fingerprint. The backend must accept the first
  upload before the error is thrown again, so a lost upload fails. When no entry
  arrives within 90 s of that, the test throws the error again until the budget
  has refilled. An entry recorded only after that repeat must have `suppressed`,
  so an entry lost for another reason still fails; one that was only slow to
  reach the file needs none. The log and its budget are unchanged.
- **Reproduced:** yes, both ways. After 15 entries of the same event in one
  profile, the unchanged test got no entry for 90 s and failed. Ten minutes later
  it failed with the recorded difference, `+ "suppressed"`.
- **After the fix:** in the same profile, with the budget used up again, the test
  waited 584 s for the refill and passed (11.1 minutes in all). In a fresh profile
  it passed in 1.2 minutes, without a wait. Both runs were of an earlier version,
  before the checks of the fingerprint and of the first upload were added.
  With those checks it passed in the whole suite, last of its profile's 22 tests
  (commit `06e6893b5`). The fingerprint is now worked out in the page by the app's
  own module; no run of that version is recorded here.
- **Not tested:** nothing was run on the host that failed, nor on macOS. The
  unit tests, not a browser run, show that an undocumented field and a lost upload
  fail the test and that a slow entry does not.
