# Seeded preview can return the old generation after a fast restart

- **ID:** 10165
- **Status:** resolved
- **Date observed:** 2026-12-08
- **Branch base:** `922113751a42ebfbb30e5f03656ec6ccb55abcf6`
- **Test:** `6. fast restart refuses the old generation inside the verification window (3230)`
- **File:** `e2e/agent-testing/service-preview-seeded-electron.spec.ts:746`
- **Original command:** `mise run test:logged -- --name address-agent-electron -- mise run test:agent:electron`, one Playwright worker. The suite reported 73 passed, 4 failed, 11 skipped and 8 did not run in 742.1 seconds.
- **Failure:** The restarted server returned a new marker within the verification window, but `endpointGeneration` was still 4 at line 772, where the spec expected it to be greater than 4.
- **Owning file rerun:** `ORKESTRATOR_AGENT_TEST_RUN_ID=startup-review-2002-seeded-owner mise run test:logged -- --name address-seeded-preview-owner -- bunx playwright test --config e2e/agent-testing/playwright.electron.config.ts e2e/agent-testing/service-preview-seeded-electron.spec.ts`, one worker, passed all six tests in 21.4 seconds. Running only the named test had failed earlier because its serial predecessors had yet to open the preview tab.
- **Evidence:** `output/agent-testing/electron-smoke/electron/results.json`, `output/agent-testing/startup-review-2002-electron-focused/electron/results.json` and `output/agent-testing/startup-review-2002-seeded-owner/electron/results.json`.

The restart marker can reach the preview before the fixture samples a new
endpoint generation. The cause of the generation delay remains unverified.

## Root cause and fix (2026-12-11)

- **Branch base:** `69d1013513d1fd6336385285997d3119fe7fec19`, host `beelink`
  (Linux, 16 cores, no `lsof`, so port lookups use `ss`; load average 41–46
  from other worktrees during the runs).

**Cause: a product race, not the spec.** Inside the 5-second verification
window every new upstream connection to a `managed-process` service looks up
the port's listener pids and compares them with the pids of the last full
check. A different answer runs the full check, which gives a restarted server
a new endpoint generation. The lookup was coalesced per port and family with
*any* lookup already in flight. The preview page's own reconnect loop polls
`/health` every 500 ms, so a lookup was often running when the test pressed
Ctrl-C. When that lookup listed the old server and answered only after the new
server was listening, the test's first request after the restart joined it,
got the old pid back, agreed with the cached pid and connected to the new
process under the old generation. That is exactly the failure: new marker,
`endpointGeneration` still 4. The architecture doc listed this ("the length of
a lookup already in flight that the connection joined") as an accepted gap.
On a loaded host a lookup (spawn plus the `/proc` scan `ss -p` does) can take
longer than the restart, so the gap was wide enough to hit. A connection past
the window had the same hole: it joined any full check already running, which
could also have listed the old server.

**Fix:** `apps/backend/src/core/previews/fresh-coalescer.ts`. A caller joins
a running lookup or ownership check only in the synchronous turn that started
it (every such caller reacts to an event received before the lookup began). A
caller from a later turn waits for it and shares the next one with everyone
who arrived meanwhile, so its answer always began after it asked. It is used
for `LoopbackListenerOwnership.listenerPids` and `.attribute`. In the
registry, `acquireTarget` past the window or without a target now uses
`resolveForConnection`, which does not join a full check that began in an
earlier turn. Cost: a connection that arrives during a lookup waits for up to
two lookups. The spec, its assertions and its timeouts are unchanged.

**Unit regressions** (`apps/backend/src/core/previews/verification-window.test.ts`):
`a connection after a restart never shares a lookup that listed the old
server`, `connections arriving during a lookup share one later lookup` and
`past the window, a connection never joins a full check that listed the old
server`. All three fail on the unchanged code and pass with the fix.
`fresh-coalescer.test.ts` covers the coalescer.

**Reproduction.** A wrapper `ss` earlier on `PATH` (in the git-ignored
`output/repro-10165/slow-bin/`) that lists sockets at once but answers 1 s
later, standing in for a loaded host's lookup:

```sh
#!/bin/sh
out=$(/usr/bin/ss "$@"); rc=$?
sleep 1.0
[ -n "$out" ] && printf '%s\n' "$out"
exit $rc
```

Each run used:

```bash
PATH="$PWD/output/repro-10165/slow-bin:$PATH" \
ORKESTRATOR_AGENT_TEST_RUN_ID=repro-10165-<label>-<n> \
xvfb-run -a env ORKESTRATOR_HOST_REACHABILITY_CHECK=off \
  bunx playwright test --config e2e/agent-testing/playwright.electron.config.ts \
  e2e/agent-testing/service-preview-seeded-electron.spec.ts
```

| Code | `ss` answer delay | Runs | Test 6 failed |
| --- | --- | --- | --- |
| unchanged | 0.4 s | 1 | 0 |
| unchanged | 1.0 s | 3 | 3 (`Expected: > 4, Received: 4` at line 772, as observed on 2026-12-08) |
| fixed | 1.0 s | 10 | 0 (all six tests passed every run) |
| fixed | none (real `ss`) | 10 | 0 (all six tests passed every run) |

An earlier batch of 25 runs with the real `ss`, started on the unchanged code,
all passed. The change landed in the worktree partway through that batch, so
it shows only that the failure needs a slow lookup.
