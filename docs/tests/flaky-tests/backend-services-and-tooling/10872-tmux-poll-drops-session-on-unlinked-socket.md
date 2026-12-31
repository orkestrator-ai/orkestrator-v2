# Tmux poll dropped a live session when its socket had gone

- **ID:** 10872
- **Status:** resolved
- **Date observed:** 2026-10-24
- **Test:** `Electron tmux environment teardown > an unlinked live socket retains
  session attribution…`
- **File:** `apps/backend/tests/tmux-commands-teardown.test.ts`
- **Failure:** the session was no longer known, so its environment could not be cleaned
  up by name.
- **First recorded in:**
  [1003](../aggregate-validation-runs/1003-legacy-migration-0058-validation.md)

## Resolution (2026-12-31)

- **Root cause:** a fault in the product. When a tmux server's socket file has been
  removed, `tmux` answers that no server is running, although the process lives
  on. Teardown already knew that and looked for the process. The regular poll did
  not: it took the answer at its word, forgot the session and removed its hooks.
  If a poll ran between the removal and the teardown, the teardown had nothing
  left to find.
- **Fix:** the poll in `apps/backend/src/core/tmux/session-manager.ts` now forgets a
  session only on proof that it ended. If the socket file is missing it makes the
  same check as teardown (`confirmTmuxSessionGone`), and while a tmux process may
  still be there it keeps the session and asks again later. It does the same when
  the question itself fails, for example by a timeout. A server that exited (“no
  server running on …”) and a stopped container are proof by themselves, so an
  unrelated tmux process cannot keep an ended session.
- **Reproduced:** yes — 8 of 40 parallel copies of the owning test failed before the
  fix, and a trace showed the poll removing the hooks. After it 32 of 32 passed.
  The new test “a socket nobody answers on ends the session only without a tmux
  process” in `apps/backend/src/core/tmux/poll-doorbell.test.ts` fails on the old
  code every time.
- **Stress:** `bun scripts/test-under-contention.ts --core <n> --burners 4 -- bun scripts/test-files.ts --parallel=1 <file>` passed 8 of 8 for `poll-doorbell.test.ts`.
