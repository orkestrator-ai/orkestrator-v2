# The startup hand-off test's renderer build times out

- **ID:** 10845
- **Status:** resolved
- **Date observed:** 2026-12-31
- **Test:** `the grouped production renderer evaluates App only after the connection answers`
- **File:** `e2e/agent-testing/startup-handoff-electron.spec.ts`

## Observation

- **Command:** `mise run test:agent:electron` in the Test step of
  `flaky-app-tests-10c342c8be06-r1` at `01c704c19`, merge base `fdc1f5c3e`, on
  a 16-core x64 Linux machine, beside `mise run test` and other projects'
  builds.
- **Failure:** `Error: spawnSync bun ETIMEDOUT` after 61.5 s, at the
  `vite build` with which the test starts. Electron was never launched.
- **Earlier:** the whole suite passed on this branch the day before, at 12:30,
  13:37, 20:18 and 21:15 UTC.

## Resolution (2026-12-31)

- **Root cause:** the test builds the whole production renderer and gave that
  build 60 s. The same build takes 19 to 25 s on this host when it is less busy.
  The limit was a speed check on the host, not on the product.
- **Fix:** the build has 240 s, a bound for a hung build only, and the test gets
  that time on top of its own 120 s, so the steps after the build keep the whole
  budget. The build also passes `--bypass-lock`, as every package script does:
  it writes to its own directory, so another Vite command in the workspace is
  no conflict. No assertion changed.
- **Reproduced:** no; the failed run is the evidence.
- **Stress:** none run.
