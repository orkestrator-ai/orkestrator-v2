# Bounded Electron cleanup: the before-quit marker was empty on Windows (`electron-cleanup.spec.ts`)

- **ID:** 10133
- **Status:** open
- **Date observed:** 2026-12-06
- **Test:** `bounded cleanup stops a real Electron close blocked by before-quit`
- **File:** `e2e/agent-testing/electron-cleanup.spec.ts:77`
- **Original command:** `native-application-menu.yml` run 47596047870, job
  `Native menu (windows-latest)` (145913141863):
  `mise run test:logged -- --name native-menu-windows -- bunx playwright test --config e2e/agent-testing/playwright.electron.config.ts application-menu-electron.spec.ts electron-cleanup.spec.ts --repeat-each=5 --retries=0`
  on pull request branch `launch-path-b01dddf990d3-r1` at `4a93054d09af`
  (merge base with `main` `cd59fada5d`), one worker.
- **Failure:** repetition 4 of 5 (artifact `…-repeat3`):
  `expect(await readFile(attempted, "utf8")).toBe("blocked")` received `""`.
  The earlier assertions in the test passed: the helper process was in the
  owned tree, `closeElectronWithin(app, 500)` answered `killed`, within 10 s.
  Suite counts: 14 passed, 1 failed (1.6 min).
- **Later runs:** the next three runs of the same workflow on that branch
  (47638979933 at `b8282262c9`, 47639011004 at `1f3e23114c`, 47639035979 at
  `e79c926952`) passed every job, Windows included. The owning file was not
  rerun alone; this sweep has no Windows host.
- **Found:** while checking 9929's workflow for recurrences, 2026-12-08. No
  case in the registry covered this spec (`rg 'electron-cleanup.spec'
  docs/tests/flaky-tests/*/0000-index.md` found none).

## Hypothesis (unconfirmed)

The file existed but was empty. The fixture's `before-quit` handler writes it
with `fs.writeFileSync`, which on Windows creates (and truncates) the file and
then writes it in a second call. An empty file means the handler had started
when the test's 500 ms bound ran out and the process tree was killed between
those two calls. On a slow `windows-latest` runner the close then took about
500 ms to reach `before-quit`, so the test's proof that the close was
prevented raced its own bound.

## Next evidence and options

- A recurrence's trace, to see how long the close took to reach
  `before-quit`.
- Options, none taken without a reproduction: open the marker's descriptor at
  fixture start so the handler makes a single write, which removes the empty
  file but still fails when the bound wins outright; or have the test wait for
  the fixture to report `before-quit` before it starts counting, which changes
  what the bound measures. The first is the smaller change; neither is made
  here.
