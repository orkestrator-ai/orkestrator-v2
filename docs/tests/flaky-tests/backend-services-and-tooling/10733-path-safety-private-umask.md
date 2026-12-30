# Path-safety permission tests fail under umask 077

- **ID:** 10733
- **Status:** resolved
- **Test:** eight cases that compare a file's mode with the one it was created
  with
- **File:** `apps/backend/src/core/path-safety.test.ts`
- **Date observed:** 2026-12-30
- **Base:** `c98f6d378`

Not timing: on a portable worker, which runs commands under umask 077, the
eight cases failed 15 of 15. On a host with umask 022 they pass.

## Resolution (2026-12-30)

- **Root cause:** the fixtures create files with a mode and expect to read
  that mode back, but the host's umask removes the group and other bits first.
- **Fix:** `tests/pin-umask.ts`, imported by both test preloads, sets umask
  022 for every test process. 022 is the wider of the two, so a file the
  product must keep private still has to be made private by the product.
- **Reproduced:** yes — the file under umask 077, before the fix. After it the
  file passed all 108 tests under 077 and under 022.
- **Stress:** `bun scripts/test-under-contention.ts --core <n> --burners 4 --
  bun test <file> --parallel=2 --only-failures` passed 10 of 10 on a worker
  with umask 077.
