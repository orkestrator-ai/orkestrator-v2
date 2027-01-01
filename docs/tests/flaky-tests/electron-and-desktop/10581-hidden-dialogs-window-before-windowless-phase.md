# Hidden dialogs spec found a window before its windowless phase

- **ID:** 10581
- **Status:** resolved
- **Date observed:** 2026-12-24
- **Base:** `a2c24ed5165087782137305b0cdf63dc60e1a217`.
- **Observed head:** `48174307c` on branch
  `machine-settings-check-c291cb041a6d-r1`. It changes the machine settings
  text, the hello latency and other Electron specs; nothing in Electron main,
  the dialog guard or this spec.
- **Test:** `a hidden macOS profile cancels every native dialog without UI or
  focus` in `e2e/agent-testing/hidden-dialogs-electron.spec.ts` (line 184, now 228).
- **Failure:** `early.windowsBefore` at line 289 was 1, expected 0: "main
  created a window before the windowless phase ran".
- **Original command:** `mise run test:agent:electron` in review preparation,
  one worker, no retries, on Mac A (Apple M5 Pro, 18 cores; macOS): 1 failed, 12
  skipped, 90 passed in 21.4 minutes.
- **Alone:** `mise run test:agent:electron -- hidden-dialogs-electron.spec.ts`
  passed on the same head plus test-only review fixes. It also passed in a run
  with `machine-names-electron.spec.ts`.

## Hypothesis (unproven)

The spec raises its first dialogs right after `electron.launch()` and relies on
main creating its first window only once the local backend has started. Nothing
holds the window back, so if the test process is slow to send that first call,
or the backend starts quickly, the window can come first. Not reproduced. A fix
would hold the backend's start until the windowless phase has run.

## Resolution (2026-12-30)

Reproduced at `fb076263b`, stressed at `8997172a5`; macOS 27.3 arm64.

- **Root cause:** a race between the spec and main. Main opens its first window while
  the local backend is still starting, not after it as the spec assumed. Nothing made
  that window wait for the spec's first call, so a slow test process found it already
  there.
- **Fix:** the spec loads a small preload into main (`HOLD_STARTUP_PRELOAD`) that holds
  startup at `app.whenReady()`. The spec waits until main's code has loaded, raises the
  windowless dialogs, checks that there is still no window, and then releases startup.
  The app itself is unchanged. The check after the dialogs is stricter: it now expects
  no window at all, where it used to allow a hidden one.
- **Reproduced:** yes — a 10 s wait before the first call failed the old spec with the
  recorded error (`windowsBefore` 1, expected 0). With the same wait the new one passed.
- **Stress:** `mise run test:agent:electron -- hidden-dialogs-electron.spec.ts
  --repeat-each=15` under `bun scripts/test-under-contention.ts --burners 18`, beside the
  iPhone test and a watcher test: 15 of 15, load average 52.
