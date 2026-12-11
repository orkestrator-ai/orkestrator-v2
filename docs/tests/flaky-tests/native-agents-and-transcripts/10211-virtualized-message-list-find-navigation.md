# Find navigation after a transcript prepend can be asserted too early

- **ID:** 10211
- **Status:** resolved
- **Duplicate of:** [web-ui 10170](../web-ui/10170-chat-find-match-count-before-navigation.md)
- **Test:** `VirtualizedMessageList navigation and index spaces > find navigates through the controller to the intended row after prepends, never the raw handle`
- **File:** `apps/web/src/components/chat/VirtualizedMessageList.navigation.test.tsx:139`
  (line 135 at the observed base, before f24c6bdff)

## Observation (2026-12-08)

- **Base:** `922113751a42ebfbb30e5f03656ec6ccb55abcf6`. Observed on `4e38a3f27`.
- **Aggregate:** `mise run test:logged -- --name review-default-tests -- mise run test`.
  The web package used Bun `--parallel=2` and reported 16,686 passed, 1 failed, and 10 skipped.
- **Symptom:** The count displayed `1 of 1`, then `expect(navigateTo).toHaveBeenCalled()`
  saw zero calls (66.26 ms).
- **Isolated rerun:** The aggregate runner reported that the owning file passed alone in
  1.4 s. A separate `mise run test:logged -- --name address-navigation-alone --show-output --
  mise run test:files -- apps/web/src/components/chat/VirtualizedMessageList.navigation.test.tsx`
  used Bun `--parallel=1` and passed all six tests in 1.47 s.
- **Next diagnosis:** Check whether the find result count can render before the controller
  callback executes. The recorded assertion distinguishes the count from the navigation,
  but does not establish whether navigation arrived later.

## Resolution (2026-12-11)

- **Root cause:** The test treated the result count as proof that navigation
  had happened. Chat find renders `1 of 1` in one commit and calls
  `navigateTo` from the passive effect that follows it. `findByText` resolves
  on the DOM mutation, which can come before React flushes that effect when
  the worker is starved. The navigation was late, never misdirected: no run
  saw a wrong row or index.
- **Same failure as 10170.** This case was recorded on base `922113751`,
  where line 135 was the synchronous `expect(navigateTo).toHaveBeenCalled()`.
  [web-ui 10170](../web-ui/10170-chat-find-match-count-before-navigation.md)
  recorded the same failure from the same base. f24c6bdff (#2703) fixed it
  there by waiting for the navigation spy itself
  (`await waitFor(() => expect(navigateTo).toHaveBeenCalled())`) before
  reading the target. The timeout and the assertions stayed the same. The
  sweep that opened 10211 (6acb6a73f, #2722) cited the pre-fix line and did
  not link 10170.
- **Reproduced before the fix (2026-12-11, `20261211-020427-0c9f54ce6a1c`
  on `69d101351`):** A throwaway copy of the owning file with lines 139 and
  159 reverted to the synchronous assertion was run 120 times: 20
  concurrent loops of 6 runs of `taskset -c 2 bun test <copy>` from
  `apps/web`, all on one CPU (9 to 29 s per run). 29 of the 120 runs failed:
  23 at this test with the recorded error (`Expected number of calls: >= 1`,
  `Received number of calls: 0` after `1 of 1`), and 10 at `re-rendering with
  an inline key callback does not navigate find again`, which made the same
  synchronous check. The copy was then deleted.
- **Verified fixed:** The unchanged owning file at `69d101351`, under the same
  setup (20 × 6 runs on CPU 2, 9.4 to 26.7 s per run), passed all 120 runs
  (6 of 6 tests each). It also passed 360 runs of 24 unpinned concurrent
  loops of 15 runs each on a 16-CPU host. Every passing run asserted the
  local target `{ kind: "row", index: 3, key: "target" }` after the
  four-row prepend.
- **Fix in this change:** None to code or tests. This case is closed against
  10170's fix; the test is not skipped, retried or given a longer timeout.
