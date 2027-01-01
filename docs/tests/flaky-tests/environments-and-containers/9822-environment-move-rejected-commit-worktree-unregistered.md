# A rejected move commit leaves the restored worktree unregistered under CI load

- **ID:** 9822
- **Status:** resolved
- **Date observed:** 2026-11-18
- **Test:** `rejected path commit clears the journal and preserves subsequent edits (false)`
- **File:** `apps/backend/src/core/environments/move.recovery.test.ts`
- **Host:** GitHub Actions `ubuntu-latest`, job `Tests (backend)` of CI run
  44337206799, Bun 1.4.4.
- **Observing head:** `a671716be` (`main`, #2427).
- **Observing branch base:** `a671716be` (a push to `main`).

## Observation

The backend shard ran `mise run test:full` (`bun scripts/test-all.ts`; the
backend group's `test:workspace` with 2 worker slots). The group finished with
22541 pass and 5 fail; the other four failures were deterministic and failed
again alone. This case failed in 188 ms at line 209:

```
expect(await registeredWorktrees(projectPath)).toContain(environment.worktreePath!);
Expected to contain: "…/ork-env-move-2872-Y4XaTl/trees/app-20261118-154222-504eba7f22f2"
Received: [ "…/ork-env-move-2872-Y4XaTl/app" ]
```

Just before it the diff-stats watcher logged `scan.watcher-failed` with
`ENOENT … watch '…/app/.git/worktrees/app-20261118-154222-504eba7f22f2'`: the
worktree's Git admin directory was missing when the watcher armed.

The runner's automatic rerun of the owning file alone passed (5.7 s, "PASSED
ALONE … likely a load flake"). Locally on 2026-11-18 (macOS
arm64) `bun test src/core/environments/move.recovery.test.ts` from
`apps/backend` passed: 23 pass, 0 fail. The same test passed in every other
`main` run on 2026-11-18 (runs 44311961894, 44330445220, 44340094394,
44347375426, 44363313590).

## Assessment

The cause is open. The first assertion after rejection found the journal
clear, and the edit at the original path survived recovery. The watcher
reported a missing Git admin directory, and the final worktree listing omitted
the restored path. The rollback path awaits the Git move or rename repair
before rejecting and retains the journal if rollback fails. The observations
leave open when registration went missing and whether concurrent work removed
the admin directory.

## Next step

Reproduce under load (the backend group at its CI worker count, or the file
with `--rerun-each`). Record the rollback Git command's exit result, and
capture `git worktree list --porcelain` and whether `.git/worktrees/<name>`
exists immediately before and after rollback, when the caller receives the
rejection, and after recovery. These observations can show whether rollback
restored registration and, if it did, when it went missing again.

## Investigation — 2026-11-19 (stays open)

Not reproduced on macOS at base `fe9d1f5d6`:
`mise run test:logged -- --name move-9822 -- bun scripts/test-under-contention.ts --burners 6 -- bun --cwd=apps/backend test ./src/core/environments/move.recovery.test.ts -t "rejected path commit" --rerun-each=30`
passed (32.2 s, 60 runs). Reading `moveEnvironmentTask` for the
`forceCopy=false` path: the forward and rollback moves are both
`git worktree move`, and a cleared journal means the rollback command exited
0. No code path this test reaches runs `git worktree prune` or
`git worktree remove`; those are only in `removeOldWorktree`,
`removeLocalWorktree`, `cleanupFailedLocalWorktree` and environment cleanup.
The missing admin directory is still unexplained. The next step recorded
above stands; it needs a Linux host under load.

## Sweep note (2026-12-30)

Superseded the same day: pull request 3093 was merged; see the resolution in this file.

Not settled by the whole-app flake sweep (base `575588b6d`), which left this case to
[pull request 3093](https://github.com/orkestrator-ai/orkestrator-v2/pull/3093).
That one names a cause (Git's background `worktree-prune` during a move) and
changes the move in the backend. Until it is merged the case stays open, because
nothing on `main` has changed for it.

## Flaky sweep — 2026-12-08 (stays open)

Base `922113751` (`main`), branch `flaky-sweep-49c7c3bae8fc-r1`; Linux x86_64, 16 cores, rootless Docker 29.9.2, git 2.56.0, Bun 1.4.5. This is the loaded Linux host the next step asked
for:
`mise run test:contention -- --burners 6 -- bun --cwd=apps/backend test --preload ../../tests/setup-node.ts ./src/core/environments/move.recovery.test.ts -t "rejected path commit" --isolate --rerun-each=30`
passed 60 of 60 (126.5 s). Reading the `forceCopy=false` rollback again
confirmed that the move's catch block runs `git worktree move to from`, then
`context.runtime.diffStats.sync`. The recorded `scan.watcher-failed ENOENT` came
from that sync, so the Git admin directory was already missing straight after a
rollback that exited 0. Nothing in that path prunes. Not reproduced, and
nothing changed. Needed: CI's own configuration (backend group, two worker
slots on a four-CPU runner), with `git worktree list --porcelain` and the
existence of `.git/worktrees/<name>` logged around the rollback.

## Investigation (2026-12-16, stays open)

Base `fc552f5ce`, macOS arm64, Bun 1.4.4, Git 2.55.0.

Both rejected-commit variants passed 40/40 with one worker and
`-t 'rejected path commit' --rerun-each=20`. With temporary observations around the real
rollback command,
`mise run test:logged -- --name move-checkpoints --show-output -- bun scripts/test-under-contention.ts --burners 3 -- bun test --cwd apps/backend --preload ../../tests/setup-node.ts --parallel=1 --only-failures ./src/core/environments/move.recovery.test.ts -t 'rejected path commit.*false' --rerun-each=20`
passed 20/20. Every rollback exited successfully. The expected path in
`git worktree list --porcelain` and its admin directory were present before and after
rollback, on rejection and after recovery. Removed the instrumentation.
`mise run test:logged -- --name move-final --show-output -- bun scripts/test-under-contention.ts --burners 2 -- bash -ec 'for i in {1..2}; do bun test --cwd apps/backend --preload ../../tests/setup-node.ts --parallel=1 --only-failures ./src/core/environments/move.recovery.test.ts; done'`
passed 56/56. Needs the same checkpoints on the two-worker Linux CI shard during a
failure. There is no evidence here to justify a repair or prune.

## Resolution (2026-12-30)

- **Root cause:** a race inside Git that the backend did not guard against. The
  runner had Git 2.56.1. There, every `git fetch` starts `git maintenance run
  --auto` in the background, and its `worktree-prune` task prunes any worktree
  whose `gitdir` file it finds empty, whatever the expiry
  (`should_prune_worktree` in Git's `worktree.c`). `git worktree move` and `git
  worktree repair` empty exactly that file before they write the new path into it.
  A prune in that moment deletes `.git/worktrees/<name>`, and the move still
  exits 0. This matches the observation: a rollback that succeeded, followed by a
  missing admin directory. The deletion of another environment of the project
  prunes as well.
- **In the tests** the maintenance is off since 2026-12-22 (#2975,
  `tests/isolate-git-config.ts`), so this trigger was gone already. **In the app** it
  was not: a moved environment could lose its index, HEAD and branch.
- **Fix:** `environments/move-lock.ts`. A move holds Git's own lock on the worktree,
  which prune respects, from before anything is moved until Git's record names the
  folder the worktree is in. A move that cannot take the lock stops before it
  changes anything. One that can be neither finished nor undone keeps the lock for
  recovery after a restart. A lock that outlived its move is taken away at the next
  start or by the environment's deletion. A move is undone by renaming the folder
  back and `git worktree repair`, not by Git's forced move, and only while nothing
  else is at the old path.
- **Reproduced:** yes, with Git 2.56.0 built from source and four loops of `git
  maintenance run --auto` beside repeated moves and their reverse: 5 of 7,430 moves
  lost the registration, one of them with exit 0 from both moves. With `git worktree
  prune --expire 3.months.ago` instead, 168 of 6,206 did, 68 of them with exit 0
  from both. With the lock, none of 8,860 and none of 4,960.
- **Tests:** `a prune beside … does not unregister the worktree` (four cases) puts
  the prune into that moment. All four fail without the lock. Others cover a lock
  that cannot be taken, a prune before and after a failed recovery, a lock left
  behind, and another worktree at the old path.
- **Stress** (before the lock was also kept for recovery): the whole file passed 6 of 6 times. The load was 24 busy loops on the
  same four cores as the test (`taskset`), on Linux arm64 with 18 cores.
- **Moves of the project folder** had the same fault and one more, which the lock does
  not cover; see
  [Worktrees during a project move](../../../architecture/command-nodes.md#worktrees-during-a-project-move).
