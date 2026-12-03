# Tool output tail: the poll's clear was read before its passive effect ran

- **ID:** 10088
- **Status:** resolved
- **Date observed:** 2026-11-26
- **Base:** `625bfca0c` (branch `repair-failing-tests-f6ca1b640dea-r1`, head
  `6161c9b08`; CI run 45872385374, job 140090848988 `Tests (workspace)`).
- **Test:** `useToolOutputTail > a completed call stops subscribing`
  (`apps/web/src/lib/chat/tool-output-tail.test.tsx`).
- **Failure:** `expect(h.clock.pendingCount()).toBe(0)`, received `1`, at
  line 319 after 13.55 ms.
- **Original command:** the CI `Tests (workspace)` shard of the complete
  non-iOS suite (the web package's `test:workspace`).
- **Isolated rerun:** the runner's lone rerun of the file passed (940 ms,
  "likely a load flake").

## Resolution (2026-12-03)

- **Root cause:** a test race. The test waited for the row to show
  `complete`, then read the manual clock at once. The tail's poll is
  cleared by a `useEffect` cleanup (`tool-output-tail.ts`), a passive effect
  React may run after the commit that changed the DOM, so under load the
  assertion could see the interval still armed. The product behaviour is
  right: the poll is cleared, just not by the time the DOM changed.
- **Fix:** the test waits for both the completed row and an empty clock in
  one `waitFor`. It still fails if the poll is never cleared; no time is
  advanced while waiting.
- **Reproduced:** yes — `bun scripts/test-under-contention.ts --burners 6 --
  bun test src/lib/chat/tool-output-tail.test.tsx --isolate --rerun-each=40
  -t 'completed call stops subscribing'` (from `apps/web`) failed 1 of 40 at
  the same line, received `1`.
- **Stress:** the same contention command with `--rerun-each=200` after the
  fix: 200 pass, 0 fail.
- **Not related:** under `--rerun-each`, `expanded running tool row > an
  edit's deferred diff replaces the tail while the row stays expanded` fails
  on every pass after the first (also without contention) because state
  from the first pass leaks within one process. CI does not rerun tests in
  one process, so it is not a CI flake, and it was not changed here.
