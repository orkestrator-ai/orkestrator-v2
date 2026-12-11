# Deferred chat-find navigation after the match count renders

- **ID:** 10170
- **Status:** resolved
- **Date observed:** 2026-12-08
- **Base commit:** `922113751a42ebfbb30e5f03656ec6ccb55abcf6`.
- **Tests:**
  - `AgentChatFind.test.tsx`: `opens with Cmd+F, counts the full transcript, and navigates matches`.
  - `VirtualizedMessageList.navigation.test.tsx`: `find navigates through the controller to the intended row after prepends, never the raw handle`.
- **Original command:** `mise run test:logged -- --name review-default-tests -- mise run test`.
  The workspace group used six worker slots. It failed three assertions
  without a complete web test count.
- **Failure:** The expected match count was visible, but the navigation spy
  had zero calls in both cases (105.80 ms and 78.95 ms respectively).
- **Isolated rerun:** The aggregate runner reran each owning file with one
  worker slot. Both passed, in 817 ms and 830 ms respectively.

## Resolution (2026-12-08)

- **Root cause:** Chat find renders the count before its passive effect
  dispatches navigation. The tests used the count as a signal that both
  operations had completed.
- **Fix:** Keep the existing count and navigation assertions and wait for the
  navigation spy itself before checking the selected match or taking a call
  count baseline.
- **Verification:** Both chat-find owners passed with the scoped-store owner
  in a three-worker run (41 tests total). Both also passed ten fresh-process
  repeats with the Virtuoso owner (320 tests across the three files).
  Ten in-process repeats of those three files also passed once the
  VirtualizedMessageList mock exposed its first index on the rendered element.
  This lets each run read the index without relying on a variable captured by
  a cached mock.

## Related

- [native-agents-and-transcripts 10211](../native-agents-and-transcripts/10211-virtualized-message-list-find-navigation.md)
  recorded the `VirtualizedMessageList.navigation.test.tsx` half of this
  failure again from the same base. It was resolved as a duplicate on
  2026-12-11, with a reproduction of the pre-fix assertion and repeat runs of
  this fix under load.
