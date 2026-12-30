# Tab bar: focus moves after a pointer close while a keyboard close is unfinished

- **ID:** 10798
- **Status:** resolved
- **Date observed:** 2026-12-30 (GitHub run 52834006443, job 163551072271,
  "Tests (workspace)")
- **File:** `apps/web/src/components/pane-layout/DraggableTabBar.test.tsx`
- **Test:** `DraggableTabBar > tab semantics > failed keyboard review close
  cannot hand off focus after a later pointer close` (line 390). It now sits in
  the group `a keyboard close whose discard is slow or fails`.
- **Base commit:** `fdc1f5c3e`. The observing pull request changes no web code.
- **Failure:** after the pointer close, focus was on "Terminal 1", where the test
  expects that it is not. It was the only failure of the job. The runner's rerun
  of the file passed alone (1.4 s).

## Resolution (2026-12-30)

- **Root cause:** a fault in the app, which a fault in the test let show only on a
  busy machine.
  - **App:** Delete on a tab makes the tab bar remember to focus the next tab once
    this one is gone. Only the failure of that close cleared the memory. A pointer
    close of the same tab did not, so when it removed the tab before the failure
    arrived, focus moved. Discards of one file draft run in order, so a file tab
    showed this only when the slow keyboard close succeeded after the click.
    Review deletions do not wait for each other, so a review tab showed it in both
    cases.
  - **Test:** it waited until `invoke` had been called, but the session activity
    read at mount already met that. Only a 10 ms sleep stood between the key press
    and the pointer close, and on a busy machine the review deletion had not failed
    by then.
- **Fix:** in `DraggableTabBar.tsx`, a pointer close, "Close all", "Close others"
  or "Close to the right" that includes the tab drops the memory of its keyboard
  close. A late failure forgets only the keyboard close it belongs to, so it no
  longer cancels the focus move of a newer one. The tests hold each discard, settle
  it themselves and wait for the failure to be reported. No sleep is left in the
  file.
- **Reproduced:** yes — with the discard's failure delayed by 0, 50 or 300 ms (a
  timer in the mock), the old test failed for the review tab in 6 of 6 runs on the
  old app, with the recorded message, and passed in 6 of 6 on the fixed app. The
  file tab passed throughout. Five of the new tests fail on the old app. In
  Chromium, a real click on the close button after Delete moved focus to
  "Terminal 1" on the old app for both kinds of tab, and does not on the fixed one.
- **Stress:** 60 of 60 passed, in fresh processes, six at a time on six pinned
  cores, beside the type check, lint and other work on an 18-core host (load
  average 59 to 77). These runs came before the last edit of the tests, which
  makes two cases settle every discard they hold. To repeat them:

  ```bash
  cd apps/web && seq 0 59 | xargs -P 6 -I{} sh -c 'exec bun ../../scripts/test-under-contention.ts --core $(($(nproc) - 1 - {} % 6)) --burners 2 -- bun test src/components/pane-layout/DraggableTabBar.test.tsx'
  ```
