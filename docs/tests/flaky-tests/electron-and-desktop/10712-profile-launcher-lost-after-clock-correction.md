# A ready profile times out after the host's clock is corrected

- **ID:** 10712
- **Status:** resolved
- **Date observed:** 2026-12-30
- **Test:** every suite that starts a profile through the isolated runner; seen
  in `mise run test:agent:design:isolated` before any case ran
- **File:** `apps/desktop/scripts/dev/profile-io.ts` (`processMatches`)

## Observation

- **Command:** `mise run test:agent:design:isolated`, one Playwright worker, at
  commit `63c2b3e69`, base `8bc654a5b`, a 16-core x64 Linux machine, load
  average about 8.
- **Failure:** the launcher printed `Profile: … (ready)` with
  `Live: vite, electron, backend`. `launcher` was missing from that line, and
  the runner ended with `Isolated profile startup timed out` after 554 s, most
  of it the tool download. No test case ran.
- **Isolated rerun:** none. The cause was read from the host's journal and from
  other live profiles instead.

## Resolution (2026-12-30)

- **Root cause:** the runner accepts a profile only when all four recorded
  processes are alive, which compares each one's start time with the recorded
  one and allowed less than 1,000 ms between them. Linux counts a start from
  the boot time, which it reports in whole seconds and moves with every clock
  correction. The journal's two clocks show a correction of -0.488 s at
  13:25:15, after the launcher had recorded itself at 13:18 and before Electron
  started at 13:25:54. It took the boot time from …581 to …580, so the
  launcher's start read exactly 1,000 ms earlier for the rest of the run.
- **Confirmed separately:** after the next correction (+0.515 s at 13:28:33),
  the running Vite, Electron and backend of another profile on the host each
  read exactly 1,000 ms away from their records.
- **Fix:** on Linux the launcher also records each process's identity: the boot
  id and the start in ticks since that boot, from `/proc`. Neither changes with
  the clock, and the check needs an exact match. The first version of the fix
  accepted a start time moved by up to 30 whole seconds instead; review found
  that a later process with the same PID could pass that and be signalled. The
  identities sit inside `processStartTimes`, so checkouts without the fix still
  read the status file. `dev:stop`, `dev:reset`, profile pruning and the agent
  tools port claims use the same check, so none of them takes a running profile
  for a stopped one any more.
- **Reproduced:** by the arithmetic of the recorded values, not by a second
  suite run: setting the clock needs root and would disturb the host.
  `apps/desktop/scripts/dev/process-start.test.ts` moves the boot time under a
  recorded process and checks both directions, that a reused PID is refused also
  when it started whole seconds later, and that shutdown then sends no signal.
- **Stress:** not run. The failure depends on a clock correction, not on load.
- **Left as it was:** a profile started by a checkout without the fix has no
  recorded identity. Its start times must match to within a second, so it can
  still be lost to a correction, but a reused PID is not signalled for it.
