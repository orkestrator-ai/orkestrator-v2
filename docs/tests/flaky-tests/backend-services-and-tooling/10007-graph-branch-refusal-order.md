# Graph branch test depends on which builder submits first

- **ID:** 10007
- **Status:** resolved
- **Date observed:** 2026-11-19
- **Test:** `competing implementations > a branch that submits with uncommitted work is refused and corrects itself`
- **File:** `apps/backend/src/core/graph-isolated-branches.test.ts`
- **Branch base:** `fb2c01e830f497e51745bebd8d73a093fb4af90a`
- **Original command:** `mise run test:logged -- --name merge-suite -- mise run test`
- **Worker configuration:** Bun 1.4.4 with six granted worker slots for the workspace group, alongside the other default-tier groups.
- **Failure:** At 296.79 ms, the supposed refusal was an accepted workflow result. The backend package reported 19,784 passed, two failed and 152 skipped.
- **Isolated rerun:** The aggregate runner's isolated rerun of the owning file passed. A separate `bun test --cwd apps/backend ./src/core/graph-isolated-branches.test.ts --parallel=1 --rerun-each=12 --only-failures` run through `test:logged` reproduced the mismatch seven times, with 53 passes.

## Resolution

The fixture gave `sample.1` an uncommitted file only when no builder had
submitted yet. Another builder could submit first and prevent the fixture
from creating its dirty worktree. It also checked the obsolete `accepted`
field, which classified an accepted response carrying `ok: true` as a
refusal. The test now seeds the dirty worktree based on the branch and
classifies submission results by `ok`. The owning file passed all 20
repetitions, covering 100 tests, when rerun with `--rerun-each=20` and the
same worker configuration through `test:logged`.

## Recurrence and resolution (2026-12-31): a real gap in the guard

- **Observed:** `mise run test` in the Test step of a review of `23a195d54`, 158 ms into
  the test, now in `apps/backend/src/core/graph/isolated-branches.test.ts`. No submission
  had `ok: false`, although the run had completed. The file passed when rerun alone.
- **Root cause:** in the app. The submit-time check let a result through while its
  activation was still `admitting`. A pass saves `running` only after every call it made
  has returned, so in a fan-out the first branch has its prompt while its siblings are
  still being dispatched. A result submitted in that time skipped the check. The branch
  then failed when its result was read, and `onFailure: "skip"` dropped it, so the run
  completed without the agent having been asked to correct its work.
- **Fix:** `graph/agent-wiring.ts` checks an `admitting` activation too. Its baseline and
  worktree are journaled before the prompt is sent.
- **Reproduced:** yes, by order. The new test in `node-agent-guards.test.ts` submits while
  the provider's send has not returned. The old wiring accepted the result, the new one
  refuses it (one run each). A second test, in `isolated-branches.test.ts`, submits a
  dirty branch at that moment, so it also needs the branch's worktree to be journaled.
- **Not from the branch it was seen on**, which changes nothing else under `graph/`.
- **Stress:** none run.
