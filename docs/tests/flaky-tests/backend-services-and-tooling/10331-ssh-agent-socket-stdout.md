# SSH agent socket probe sometimes returns no output

- **ID:** 10331
- **Status:** resolved
- **Test:** `commandOutput > returns trimmed stdout`
- **File:** `apps/backend/src/ssh-agent-socket.test.ts:25`

## Observation (2026-12-15)

On base `40cc2609cdb139d82f22ff67e1886b02716354cd`, `mise run test` ran
the backend with Bun 1.4.4 and four parallel workers. The fake shell command
should have returned `/tmp/agent.sock` after trimming. The test received
`undefined` after 3105.38 ms. The backend reported 21,288 passed, 211 skipped
and one failed across 1,540 files. This was the only failure in the workspace
group (48,590 passed, 245 skipped).

The aggregate runner retried the file alone with one worker. All six tests
passed in 449 ms. A separate isolated rerun also passed.

```sh
mise run test:logged -- --name ssh-socket -- bun test --cwd apps/backend --preload ../../tests/setup-node.ts ./src/ssh-agent-socket.test.ts --parallel=1 --only-failures
```

## Investigation

The failure duration slightly exceeded the 3,000 ms default timeout in
`commandOutput`. A delayed subprocess under load could explain the missing
result. The helper returns `undefined` for any command error, so the
assertion alone cannot confirm a timeout.

## Resolution (2026-12-16)

Linux, base `fc552f5ce`, host reachability checks off.

- **Root cause:** The normalization test depended on scheduling a shell inside the three-second discovery deadline. A late success becomes undefined by design. The original log did not capture the underlying command error.
- **Fix:** In the socket test, supply successful stdout through a scoped runCommand spy, restore it in finally and check both default limits and argument forwarding. The timeout, failure and output-limit tests still execute real subprocesses.
- **Reproduced:** yes — temporarily prefixing the fixture's printf with `sleep 3.2;` produced undefined in 3,105 ms (1/1 failed). This reproduces the deadline mechanism, without proving the original host stalled. The corrected success test launches no process that can miss this deadline.
- **Stress:** 30/30 complete owner runs passed (180 tests) per batch under contention. Two batches used Bun 1.4.5, one used 1.4.4 via the absolute path from `mise which bun`. No deadline changed.

```sh
mise run test:logged -- --name ssh-before --show-output -- bun test --cwd apps/backend --preload ../../tests/setup-node.ts ./src/ssh-agent-socket.test.ts --parallel=1 -t "returns trimmed stdout"
mise run test:logged -- --name ssh-after --show-output -- bun scripts/test-under-contention.ts --core 9 --burners 6 -- bun test --cwd apps/backend --preload ../../tests/setup-node.ts ./src/ssh-agent-socket.test.ts --parallel=1 --rerun-each=30 --only-failures
```
