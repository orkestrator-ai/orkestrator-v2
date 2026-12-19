# A refused pipeline message's draft was read before React restored it

- **ID:** 10396
- **Status:** resolved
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

## Resolution (2026-12-19)

- **Recurrence:** review validation of branch `panel-tooltip-overlap-d7ce92c7f9a6-r1`
  (merge base `f4f3297a4`) failed the same assertion in `mise run test` and
  labelled it pre-existing; the file passed alone.
- **Reproduction:** a temporary copy of the test read `box.value` from inside
  the `toast.error` mock, the moment the failure toast is recorded. It read
  `""`: `restoreFailedSend` has queued `setDraft` but React has not committed
  it, so any read between the toast and the commit sees the cleared box. This
  confirms the hypothesis above; the component is correct.
- **Fix:** the test, and its sibling "formats a non-Error message rejection in
  the failure toast" which read the box the same way, now wait for the restored
  value with `waitFor`. The asserted value is unchanged.
- **Verification:** the owning file passed (70 tests), and the two draft tests
  passed 10 of 10 consecutive runs.
