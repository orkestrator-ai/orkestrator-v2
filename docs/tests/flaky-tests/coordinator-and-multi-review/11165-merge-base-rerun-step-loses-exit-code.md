# A step of the merge-base rerun loses its exit code on a busy Mac

- **ID:** 11165
- **Status:** open
- **Date observed:** 2027-01-01
- **Base:** `75e0ded0d`
- **Test:** `real Git and Bun compare outcomes with the managed executable and separate local ports`
- **File:** `apps/backend/src/core/validation-merge-base-rerun.integration.test.ts`
- **Original command:** `mise run test:files` on eleven backend files, `--parallel=4`, in a
  pipeline's Test step
- **Host:** macOS arm64, 18 cores, shared with other workspaces; load average 46 to 60

## Failure

`shared assertion` lacked `failed-on-merge-base` after 2,190 ms. The file alone then
failed in two of three runs at load 48: once with the same message, and once because a
step had no exit code: `Bun test setup is unsupported or unavailable in
packages/preloaded (exit unknown)`. Listing the host's processes took 41 to 241 ms at
that moment.

## What was tried

It did not come back while the load fell from 46 to between 27 and 35:

- 91 runs of the test passed, 90 of them beside 6 or 12 busy loops
  (`scripts/test-under-contention.ts`).
- In about 1,500 single steps none lost its exit code, and after 5,082 short commands the
  process group was gone at once.
- The system recorded no crash of Bun at that time.

## Fixed beside it

The step supervisor (`validation-merge-base-process.ts`) threw away a good exit code when
one look at the step's process group did not show it gone, also when `ps` only took longer
than its 250 ms. The group now has two seconds to end. `validation-merge-base-process.test.ts`
shows this fault with a process that outlives its step by 0.3 s: the old code lost exit
code 3, the new code keeps it. It is not shown that this caused the failures above.

## If it comes back

The report no longer says `exit unknown` for the two known reasons. It says `ended by
<signal>` or `left processes running`. The test now checks these messages first, so its
failure names the step and the reason.
