# Split watcher test waits in vain for the event after an ignore rule change

- **ID:** 10596
- **Status:** resolved
- **Date observed:** 2026-12-28
- **Test:** `startWorktreeWatcher, platforms with one recursive watch > an ignore rule change stops dropping them, and reports what it dropped`
- **File:** `apps/backend/src/core/worktrees/watcher-split.test.ts:711`

## Observation (2026-12-28)

- **Run:** CI run 52285366234, job "Tests (backend)" (`mise run test:full`), on
  pull request #3056 at `970b690d4`, base `18fb7832a`. The branch changes no
  file in `apps/backend/src/core/worktrees/`.
- **Failure:** `error: condition not reached` after 601.27 ms, from
  `await until(() => hints.length === 1)`. That wait follows the event for
  `node_modules/pkg/index.js`, sent after the exclusion list was read again.
- **Alone:** the runner's single rerun of the file passed (402 ms). On a 16-core x64 Linux machine
  the file passed in `mise run test:full` and alone (49 pass) at the same commit.

## Cause

Not established. The test sends the event after a fixed 5 ms wait. No
assertion, timeout or retry was changed.

## Resolution (2026-12-30)

Base `575588b6d`, a 16-core x64 Linux machine, load average 20 to 50 from other work.

- **Root cause:** the test's `split()` helper did not replace `isRegularFile`, so the
  watcher asked the real disk about invented paths, and the answer could come
  after the test's next step.
- **Fix:** the helper answers `isRegularFile` itself, like its other stand-ins.
- **Reproduced:** yes — delaying the disk check failed 21 of 60.
- **Stress:** 100 of 100 with the same delay; whole file `--rerun-each=10`: 490 pass.
