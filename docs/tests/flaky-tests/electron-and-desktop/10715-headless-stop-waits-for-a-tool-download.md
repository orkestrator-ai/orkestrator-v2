# The headless profile stop spec waits for a tool download

- **ID:** 10715
- **Status:** resolved
- **Date observed:** 2026-12-30
- **Test:** `headless profile stop leaves no crash or descendants (graceful)` and
  `(launcher absent)`
- **File:** `e2e/agent-testing/headless-stop-electron.spec.ts`

## Observation

- **Command:** `mise run test:agent:electron`, one Playwright worker, in a build's
  Test step at `4eea8dfbe`, base `8bc654a5b`, a shared Linux host (x86_64, 16 cores).
- **Failure:** both cases failed after their 240 s wait for the profile to become
  ready. Neither reached the stop they test.
- **Rerun of the owning file alone**, `mise run test:agent:electron --
  headless-stop-electron.spec.ts --retries=0`, unfixed: graceful passed, launcher
  absent failed at the same wait.

## Resolution (2026-12-30)

- **Root cause:** the spec started its profile with `--agent-platforms pi`, so
  every start downloaded the 59 MB Pi tool from the internet inside the 240 s
  wait. In the failing rerun the profile had received 18.5 MB after 168 s, about
  110 kB/s, and was still `starting`. The recorded Test step kept no download
  figures, so that this was its cause too is inferred from the same failure at
  the same line.
- **Fix:** `dev:test --agent-platforms none` is new and provisions no tool, not
  even `gh`. The spec uses it: it tests how a profile stops and never starts an
  agent. No wait changed. A failure now names the profile's phase, its live
  processes and any download.
- **Reproduced:** yes, by the rerun above, on the real link. After the fix both
  cases passed in 47 s together, inside a network namespace with no route to the
  internet, so no download is left.
- **Stress:** `headless-stop-electron.spec.ts --repeat-each=10 --retries=0` through
  `scripts/test-agent-electron.sh`, under `scripts/test-under-contention.ts --cores
  0-7 --burners 8` next to two other Electron runs and three browser profiles:
  20 of 20 passed at `ea7848b39` and 20 of 20 at `20b7bdc9b` (load average 55 to 97).
