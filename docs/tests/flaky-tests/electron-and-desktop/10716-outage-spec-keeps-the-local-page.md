# The outage spec keeps the Local page after connecting to a remote

- **ID:** 10716
- **Status:** resolved
- **Date observed:** 2026-12-30
- **Test:** `a remote connection shows the banner, pauses reads and recovers, on a restart and on a silent link`
- **File:** `e2e/agent-testing/connection-outage-electron.spec.ts`

## Observation

- **Command:** `mise run test:agent:electron`, one Playwright worker, in a build's
  Test step at `4eea8dfbe`, base `8bc654a5b`, a shared Linux host (x86_64, 16 cores).
- **Failure:** `coordinatorDisconnected` was still `true` 30 s after the connect,
  before the spec caused any outage. The screenshot shows "Reconnecting live
  updates" and "Could not load projects" beside a connected remote.
- **Rerun alone**, unfixed: 2 of 2 completed repeats passed.

## Resolution (2026-12-30)

- **Root cause:** in the test. A Local window talks to the Local gateway at an
  address fixed when its page loads. Once main binds the window to a remote it no
  longer authorizes that page there. The app reloads the page after a connect
  (`reloadAfterConnectionChange`); the spec did not. An event stream that was
  already open went on working, which is why the spec usually passed. One that was
  not open yet could never open, and the page reported an outage for good. The
  spec is the same on `main` in this respect.
- **Fix:** the spec reloads the window after the connect and waits for its title,
  as the app does and as
  [agent-testing.md](../../../development/agent-testing.md) asks of such specs. It
  also attaches the output of Vite and Electron to a failure.
- **Reproduced:** yes. With the page's event stream held back until the connect
  had returned, the old steps failed 2 of 2 with the recorded error at the
  recorded assertion, and the new ones passed 2 of 2.
- **Follow-up in the same work:** the reload opens the startup dialogs again, and
  one run of four then failed: closing "GitHub CLI not found" delayed the check
  that the banner is still hidden three seconds after the stop until the banner
  was rightly there. The page now records when the banner first shows, and the
  spec compares that time with the same three seconds.
- **Stress:** `connection-outage-electron.spec.ts --repeat-each=10 --retries=0` through
  `scripts/test-agent-electron.sh`, under `scripts/test-under-contention.ts --cores
  0-7 --burners 8` next to other Electron and browser runs: 10 of 10 passed at
  `91097a838`, which has the follow-up (load average 45 to 122). Before it, 10 of 10
  at `ea7848b39` and 3 of 4 at `20b7bdc9b`.
