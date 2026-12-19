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

## Recurrence in a local run (2026-12-19)

On base `f4f3297a4`, `mise run flaky:recurrence -- 10396 --base f4f3297a4 --registry-ref origin/main` confirmed the case was open. In
`mise run test:logged -- --name default --show-output -- mise run test` on macOS
with Bun 1.5.0 and two parallel web workers, the same test at
`apps/web/src/components/build-pipeline/BuildChatTab.messaging.test.tsx:797`
received `""` instead of `"do not lose me"` after 96.30 ms. The toast
assertion had passed. The workspace group had 49,375 passes, five failures
and 233 skips in 3,445 files. The runner's automatic isolated rerun passed
all 70 tests in 2.56 s. A second isolated run with
`mise run test:logged -- --name draft-alone --show-output -- mise run test:files -- apps/web/src/components/build-pipeline/BuildChatTab.messaging.test.tsx`
(one worker) reproduced the same failure after 22.14 ms, with 69 passes
and one failure. The timing is consistent with the draft restoration race
above even without other test files in the worker pool.

## Recurrence (2026-12-19)

- **Base and observed head** were `f4f3297a4f5963dfa747157c4d7492dfdfa01462` on main.
  `mise run flaky:recurrence -- 10396 --base f4f3297a4 --registry-ref origin/main` found the open case.
- **Command** was CI run 50523819308, `ORKESTRATOR_TEST_GROUPS=workspace ORKESTRATOR_TEST_SKIP_GUARDS=1 mise run test:full`,
  Bun 1.5.0 on Linux, three web workers. The affected group reported 27,689 passed,
  4 failed and 37 skipped across 1,885 files.
- **Failure** in the same test at line 797 after 53.90 ms. The expected
  `"do not lose me"` was still `""`. The CI runner's single-worker rerun of
  `apps/web/src/components/build-pipeline/BuildChatTab.messaging.test.tsx` passed in 2.4 s.

## Recurrence on a branch (2026-12-19)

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

## Resolution (2026-12-19)

- **Root cause.** The mock recorded the call before the rejection handler
  ran. Even the toast could arrive before React committed the restored draft.
- **Fix.** In `BuildChatTab.messaging.test.tsx`, wait for the expected toast
  and restored text together for both kinds of rejection. Keep the assertion
  that the backend was called.
- **Reproduced.** Yes. Temporarily delaying `setDraft(restored)` by 80 ms in
  `PipelineMessageComposer.tsx` produced the empty string in 124.61 ms.
  The revised test passed three of three with the same delay, then the delay
  was removed.
- **Stress.** `mise run test:logged -- --name draft-stress --show-output -- bun test --cwd apps/web ./src/components/build-pipeline/BuildChatTab.messaging.test.tsx --parallel=1 -t "keeps the draft when the backend refuses" --rerun-each=20`
  passed 20 of 20. The whole file passed 70 of 70 in the focused run.
