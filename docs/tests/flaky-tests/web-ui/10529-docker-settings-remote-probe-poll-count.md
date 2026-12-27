# Docker settings remote probe test counts two polls, not three

- **ID:** 10529
- **Status:** resolved
- **Date observed:** 2026-12-22
- **Test:** `Docker settings section > remote probe errors preserve an open dialog and polling until recovery or confirmed shutdown`
- **File:** `apps/web/src/components/docker/DockerSettings.test.tsx:276`
- **Branch and base:** `package-audit-dc2b48eac4c4-r1` at `b1b893304`, merged
  with `main` at `a57ae4af7`. The branch does not change this component or its
  test. It does change the shared dialog, which the test opens only after the
  line that failed.
- **Original command:** CI "Tests (workspace)", run 51016260985.
- **Failure:** `expect(callbacks.size).toBe(3)` received `2` (19.96 ms).
- **Isolated rerun:** CI's one-file rerun passed (652 ms). Locally the file
  passed 20 of 20 runs, four at a time.
- **Recurrence 2026-12-22:** `mise run test` on
  `machine-settings-layout-46e7c65adedf-r1` (base `2b10d7458`, load average
  about 60 to 90 on 18 cores) failed on the same line with the same counts
  (`3` expected, `2` received, 16.56 ms; web package 18,510 passed, 1 failed).
  The runner's one-file rerun passed (580 ms). The branch does not change this
  component or its test.
- **Hypothesis (from reading the test, not reproduced):** the test waits for the
  text "System resources" and then counts polls at once. The last poll's effect
  may not have run yet.
- **Next step:** delay that effect in a copy of the test to reproduce it, then
  wait for the third poll before counting.

## Recurrence 2026-12-22 (failing-check actions review, address findings)

Branch `fix-pr-checks-da865d12b89c-r1` at `a87d505b3`, with `origin/main` at
`a98e479ee` merged in. The branch changes the pull request viewer, not this
component, its polls or its test. `mise run test` failed only here: the same
assertion at `:276` received `2` (40.48 ms) at host load 17–22 on 12 cores. The
runner's one-file rerun passed (1.7 s). `mise run flaky:recurrence -- 10529
--base a98e479ee --registry-ref origin/main` returned open.

## Resolution (2026-12-27)

- **Root cause:** the test's own timing. `DockerSettings`'s panel starts its
  refresh poll in a passive effect, which React runs after the commit that puts
  "System resources" on screen. The test counted polls as soon as it saw the
  text, so on a busy host it counted before the effect ran.
- **Fix:** in `DockerSettings.test.tsx`, `pollsRegistered` waits for the expected
  number of polls before a test counts or calls them. The four tests with the
  same pattern use it. The component is unchanged.
- **Reproduced:** yes. A copy of the test that read the count in the very commit
  that showed the text (a `MutationObserver`, outside `act`) saw 2 polls, the
  recorded failure, and 3 after the wait.
- **Stress:** `bun ../../scripts/test-under-contention.ts -- bun test
  src/components/docker/DockerSettings.test.tsx --rerun-each=20` in `apps/web`
  passed 180 of 180 (20 runs of 9 tests).
