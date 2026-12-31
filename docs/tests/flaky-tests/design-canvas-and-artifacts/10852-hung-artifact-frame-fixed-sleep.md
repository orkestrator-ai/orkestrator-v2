# Hung artifact frame test guessed when the frame would be reported

- **ID:** 10852
- **Status:** resolved
- **Date observed:** 2026-10-27
- **Test:** `a hung artifact frame after readiness is…`
- **File:** `apps/desktop/tests/artifact-host-manager.test.ts`
- **Failure:** the unresponsive report had not arrived when the test looked.
- **First recorded in:**
  [1160](../aggregate-validation-runs/1160-claude-runtime-tasks-0005-validation.md)

## Resolution (2026-12-31)

- **Root cause:** the test slept 80 ms and then expected the report of the hung
  frame. On a busy machine the report's own timer had not run yet.
- **Fix:** the test waits for the report itself.
- **Reproduced:** yes — with the event loop blocked in slices of 45 ms the old test
  failed and the new one passed.
- **Stress:** `bun scripts/test-under-contention.ts --core <n> --burners 4 -- bun scripts/test-files.ts --parallel=1 <file>` passed 8 of 8.
