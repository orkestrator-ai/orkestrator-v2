# Concurrent launchers can receive the same stale claimed port

- **ID:** 10270
- **Status:** open
- **Date observed:** 2026-12-12
- **Branch base:** `ba5c2c8e33d0ecc2ef2c37db644f0805bd488469`
- **Test:** `--agent-tools-port auto > launchers replacing the same stale claims at the same time each get a different port`
- **File:** `apps/desktop/scripts/dev/agent-tools-port-claims.test.ts:126`

## Observation

`mise run test:logged -- --name review-default-tests -- mise run test` ran with
a process umask of 077. The workspace group had six worker slots and the
desktop Bun suite used two workers. The assertion at line 133 received five
distinct ports from six concurrent claimants in 11.96 ms. The desktop suite
reported 2,469 passes, 15 skips and one failure.

The owning file passed all 13 tests in 326 ms with the same umask and one
worker using `mise run test:files -- ./apps/desktop/scripts/dev/agent-tools-port-claims.test.ts`.
The file also passed all 13 tests with the shell's usual umask of 022. The
failed assertion shows duplicate port selection during simultaneous stale
claim replacement. The specific file-operation interleaving is unconfirmed.
