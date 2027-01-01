# Tool install: the test used the poll before the effect had started it (`ManagedToolSection.test.tsx`)

- **ID:** 11136
- **Status:** resolved
- **Date observed:** 2027-01-01
- **Base:** `6afb9fca7` (CI run 53180120773, job `Tests (workspace)`, branch commit
  `7c1499a91`, which added the test).
- **Test:** `an answer asked for before the click does not end the install on screen`
- **File:** `apps/web/src/components/settings/agent/ManagedToolSection.test.tsx`
- **Command:** the web package's `test:workspace`, 3 workers.
- **Failure:** `expect(read).toHaveBeenCalledTimes(1)` received 0 calls, after 10.57 ms.
- **Isolated rerun:** the runner's lone rerun of the file passed (448 ms).

## Resolution (2027-01-01)

- **Root cause:** a race in the test. `findByRole` returns once React has put the
  Install button on the page. The poll is started by a passive effect, which React may
  run after that. The test then ran the polls it had recorded, and there were none.
- **The app is not at fault:** in 1,200 mounts the poll was missing 9 times when the
  button was found, and had started every time once pending effects had run.
- **Fix:** the test waits until the poll is recorded before it uses it. What it
  asserts is the same, and it still fails if no poll starts.
- **Reproduced:** yes. From `apps/web`, `bun ../../scripts/test-under-contention.ts
  --burners 6 -- bun test <file> --rerun-each=300 -t 'answer asked for before the
  click'` failed 26 of 600 before the fix (two runs), each with 0 calls.
- **Stress:** the same command after the fix passed 600 of 600 (two runs).
