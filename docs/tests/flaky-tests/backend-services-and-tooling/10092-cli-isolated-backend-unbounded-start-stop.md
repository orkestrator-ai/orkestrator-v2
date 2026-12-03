# CLI packaged-client tests: an isolated backend hang shows only as the 120 s test timeout

- **ID:** 10092
- **Status:** open
- **Date observed:** 2026-11-26 and 2026-11-27
- **Test:** `packaged scenario backend receives the sanitized isolated
  environment`; `packaged client against a real backend > scenario:
  local-lifecycle`
- **File:** `packages/cli/tests/cli-client.test.ts` (harness
  `packages/cli/scenarios/harness.ts`, `startIsolatedBackend`)

## Failures

Both in the `Tests (workspace)` job of CI on pushes to `main`, CLI package
`test:workspace` with one worker (`1x PARALLEL`). Each time 624 passed,
1 skipped and 1 failed:

- **Run 45907058449** (`0c0b50427`, job 140206205792): `packaged scenario
  backend receives the sanitized isolated environment` timed out after
  120,000.55 ms. The runner's rerun of the file alone passed (11.8 s).
- **Run 45985212576** (`56862994f`, job 140458960993): `scenario:
  local-lifecycle` timed out after 120,000.39 ms. The runner's rerun of the
  file alone passed (11.0 s).

Neither failure printed anything but the test timeout. The scenario's CLI
stages have their own 60 s watchdog and a `did not settle` error, so a hung
CLI command would have been named. That leaves the harness's own waits,
which had no bound below the test's 120 s:

- `startIsolatedBackend` reads the backend's stdout until the ready line.
  At 60 s it sends SIGTERM, but nothing bounds the read itself.
- `stop()` sends SIGTERM, then SIGKILL at 20 s, and awaits `exited` without a
  bound.

Case [1001](1001-cli-retry-and-retention-empty-json.md) recorded Bun 1.4.4
missing a child's exit while another test spawned synchronously: the child
stayed a zombie and its `exited` and pipes never settled. That is the
suspected shape here too, but it is unconfirmed.

## Change (2026-12-03, flake sweep; unverified on CI)

Branch `fix-flaky-tests-bff3e5a6cf93-r1`, base `7bf5f8aee`. No product code
changed.

- The ready read is bounded at the ready timeout plus the harness's 5 s
  settle grace. On expiry it kills the backend and throws `Isolated backend
  pid N neither became ready nor closed stdout (exitCode …, signal …)`.
- `stop()` waits at most 25 s (SIGKILL at 20 s plus the grace). Then it
  throws `Isolated backend pid N did not report an exit after SIGTERM and
  SIGKILL (exitCode …, signal …)`. The scenario runner records this as a
  cleanup failure, undoes fixture preparation, applies the requested root
  retention policy and continues to the remaining scenarios.
- **Reproduced:** no. Neither failure has recurred in CI since 2026-11-27.
  The change only names the stalled step.
- **Verified:** `bun test --preload ../../tests/setup-node.ts --parallel=2
  tests/cli-client.test.ts tests/scenario-runner.test.ts` from `packages/cli`:
  12 pass.

Stays open until a recurrence names its step, or enough clean runs pass.
