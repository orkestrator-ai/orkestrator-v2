# The tmux exec-count script times out as a child on an overloaded host

- **ID:** 10773
- **Status:** resolved
- **Date observed:** 2026-12-30
- **Base commit:** `8bc654a5b`; the run was at `59718b98f`, on branch
  `test-wait-optimization-80530541e1d5-r1`
- **Test:** `tmux exec-count CLI source layouts > loads flat tmux module entry points from --src`
- **File:** `apps/backend/tests/tmux-exec-count.test.ts`
- **Original command:** `mise run test:slow` on a 16-core Linux host at a load
  average of about 130 to 169. The load came from another project's renders.
- **Failure:** `spawnSync` ETIMEDOUT after 10.3 s.
- **Isolated rerun:** the file passed alone.

## Resolution (2026-12-30)

- **Root cause:** the test started the script as a child and gave it 10 s. The
  child loads the backend's tmux modules again, about 0.7 s of CPU, which a
  starved process does not get in that time.
- **Fix:** the script's command is now a function, `runExecCount`, and this test
  calls it in its own process, where the modules are loaded already. It has no
  child to wait for. `loads the relocated modules without --src` still starts
  the script as a process and checks its exit and its empty stderr. It had the
  same 10 s limit; now the run ends by itself, and one that hangs is stopped
  when the test reaches the shared 60 s budget. The report's assertions are the
  same for both.
- **Reproduced:** yes, with
  `bun scripts/test-under-contention.ts --burners 20 -- bun test ./tests/tmux-exec-count.test.ts --parallel=1 -t "loads flat"`
  from `apps/backend`. The old test failed with the recorded error after 10.3 s.
  With `-t "loads"`, both new tests passed under the same load (1 of 1 each).
