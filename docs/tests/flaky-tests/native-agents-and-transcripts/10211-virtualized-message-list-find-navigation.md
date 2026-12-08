# Find navigation after a transcript prepend can be asserted too early

- **ID:** 10211
- **Status:** open
- **Test:** `VirtualizedMessageList navigation and index spaces > find navigates through the controller to the intended row after prepends, never the raw handle`
- **File:** `apps/web/src/components/chat/VirtualizedMessageList.navigation.test.tsx:135`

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
