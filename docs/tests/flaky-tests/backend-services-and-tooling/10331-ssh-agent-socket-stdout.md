# SSH agent socket probe sometimes returns no output

- **ID:** 10331
- **Status:** open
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
