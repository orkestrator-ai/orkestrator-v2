# A refused pipeline message's draft was read before React restored it

- **ID:** 10396
- **Status:** open
- **Date observed:** 2026-12-19
- **Base commit:** `e451e8e1e` (merge base with origin/main), branch `upgrade-bun-version-6d1df970162d-r1` at `42484b076` on top of the Bun 1.5.0 upgrade `5a349b6ea`
- **Test:** `BuildChatTab agent messaging > keeps the draft when the backend refuses the message`
- **File:** `apps/web/src/components/build-pipeline/BuildChatTab.messaging.test.tsx:797`
- **Original command:** `mise run test:logged -- --name review-default-tests-rerun -- mise run test`
- **Worker configuration:** the default aggregate suite (`scripts/test-all.ts`) with every group running concurrently on a macOS host, Bun 1.5.0
- **Failure:** `expect(box.value).toBe("do not lose me")` received `""` after 26.84 ms. The preceding assertion, that the "Failed to send the message" toast was shown, passed.
- **Suite counts:** workspace group 49,242 passed, one failed and 233 skipped across 3,440 files. Every other group passed.
- **Isolated rerun:** the aggregate runner reran the owning file alone and reported `PASSED ALONE apps/web/src/components/build-pipeline/BuildChatTab.messaging.test.tsx (1.7s)`.

## Hypothesis

`PipelineMessageComposer.send` clears the draft when the user presses Send,
then calls `restoreFailedSend(text)` and `toast.error(...)` together in the
same `catch` block. The toast mock records its call at once. The restored
text reaches the textarea only when React commits the `setDraft` update.
After `waitFor(() => expect(sendMessageMock).toHaveBeenCalled())`, the test
reads `box.value` synchronously. On a loaded host that read can land before
the commit, so it sees the cleared box. The component's behaviour is correct.
The likely fix is to wait for the restored value
(`await waitFor(() => expect(box.value).toBe("do not lose me"))`). This has
not been reproduced yet; reproduce it first by delaying the commit after the
rejection.

## Recurrence (2026-12-19)

- **Base commit:** `f4f3297a4` (merge base with origin/main), branch
  `native-agent-warnings-ced83bbdf4e4-r1` at `272b5a325`;
  `mise run flaky:recurrence -- 10396 --base f4f3297a4` reported the case open.
- **Original command:** `mise run test` (the default aggregate suite), Linux
  host, Bun 1.5.0.
- **Failure:** the same `expect(box.value).toBe("do not lose me")` received
  `""` at line 797 after 78.91 ms; the toast assertion before it passed.
- **Suite counts:** workspace group 49,424 passed, one failed and 175 skipped
  across 3,444 files. Every other group passed.
- **Isolated rerun:** `mise run test:files --
  apps/web/src/components/build-pipeline/BuildChatTab.messaging.test.tsx`
  passed all 70 tests in each of three runs.
- The branch changes neither this test nor `BuildChatTab`; no test or
  production code was changed for this case.
