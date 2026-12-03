# Capabilities version test: a slow-storage warning broke the empty-stderr check

- **ID:** 10101
- **Status:** resolved
- **Date observed:** 2026-12-03
- **Base:** `7bf5f8aee` (a push to `main`; CI run 47007767321, job
  143917413431 `Tests (backend)`).
- **Test:** `public_action contract > capabilities reports the package
  version without launcher metadata`
  (`apps/backend/src/core/public-api/public-api-projects.test.ts`).
- **Failure:** `expect(stderr).toBe("")` at line 105 after 1,788.72 ms. The
  child printed `[storage] operation.slow database=main op=pragma
  table=auto_vacuum durationMs=488 busy=false`.
- **Original command:** the CI `Tests (backend)` shard of the complete
  non-iOS suite. The backend reported 24,245 pass and 2 fail. The other
  failure was the real storage test regression from #2612, fixed in the same
  change.
- **Isolated rerun:** the runner's lone rerun of the file passed (4.9 s).

## Resolution (2026-12-03)

- **Root cause:** a test assertion broader than its purpose. The test spawns
  a child that builds a public-API harness and reads `capabilities`. It
  required the child's stderr to be empty so that any error would show in
  the diff. The backend's storage layer logs `operation.slow` (to stderr)
  for any SQLite operation over 250 ms, which a loaded host legitimately
  reaches.
- **Fix:** the test ignores only lines starting with
  `[storage] operation.slow ` and still requires every other stderr line to
  be absent, alongside the unchanged exit code and version checks. No
  product code changed.
- **Reproduced:** yes — `bun scripts/test-under-contention.ts --burners 8 --
  bun test src/core/public-api/public-api-projects.test.ts --isolate
  --rerun-each=15 -t "without launcher metadata"` (from `apps/backend`)
  failed 3 of 15, each time on an `operation.slow` line (here for
  `change_ledger_meta` transactions).
- **Stress:** the same command after the fix: 15 pass, 0 fail.
