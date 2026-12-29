# Isolated browser suites on a host whose firewall drops Docker traffic

- **ID:** 10605
- **Status:** resolved
- **Date observed:** 2026-12-29
- **Base commit:** `c18ccd245` (failures seen at branch commit `4c353e0f2`)
- **Host:** Linux, `ufw` drops traffic from Docker containers to the host

## Observation

A build pipeline's Test step ran both suites on the same commit, with the
default worker configuration (three profile shards for the browser suite, one
worker for the design suite).

| Command | Result |
| --- | --- |
| `mise run test:agent:browser:isolated` | shards: 47 passed and 4 failed; 12 passed; 34 passed and 2 failed |
| `mise run test:agent:design:isolated` | 6 passed, 1 failed |

At startup the backend checks whether containers can reach its agent tools
port. Here they cannot, so the app opened the "Docker containers can't reach
Orkestrator" dialog during the tests.

| Test | What the failure output shows |
| --- | --- |
| `file-save-conflicts.spec.ts:27` and `:169` | The dialog is the only content in the page snapshot, so the project button is not found. This spec does not close the dialog. |
| `lazy-startup-dialogs.spec.ts:311`, `:363` and `:476` | Playwright found the dialog and ran the handler that closes it while the assertion waited. The handler was still trying to click Close when the test ended. |
| `lazy-startup-dialogs.spec.ts:852` | The handler closed the dialog during the test. The Agent Info button then never had focus. That the dialog took the focus is likely, not proved. |
| `design-canvas.spec.ts:903` | The handler's click on Close was blocked for 15 s, first by the `lazy-dialog-loading` overlay and then by the dialog's own header. |

`design-canvas.spec.ts:903` passed in the browser suite on the same commit, so
the result depends on when the dialog opens. The browser suite also reported an
`ArtifactBoundError` in two shards, for oversized traces of failed tests.

## Assessment

The same dialog caused [4250](../design-canvas-and-artifacts/4250-design-electron-reachability-dialog-race.md)
and part of [0620](../previews-annotations-and-gateway/0620-service-preview-keyboard-picker-register-item.md).
Electron specs already turned the check off, but the isolated browser suites did
not. The failing files were not rerun alone.

## Resolution (2026-12-29)

- **Root cause:** the backend's boot check for container reachability finishes
  some seconds after start. On such a host it reports `blocked`, and the app
  opens its modal over whichever case is running. Specs without a handler stay
  covered; in the others the handler races the step or takes the focus.
- **Fix:** `runIsolatedBrowser` (`apps/desktop/scripts/dev/isolated-browser.ts`)
  starts the browser and design profiles, and their Playwright runs, with
  `ORKESTRATOR_HOST_REACHABILITY_CHECK=off`, whatever the caller's shell says.
  These suites start no container, so nothing else runs the check. Docker
  qualification and suites with their own configuration are unchanged.
- **Reproduced:** no. Neither suite was started without the fix to provoke the
  dialog again; the failures above are the only runs without it. The launcher
  tests in `apps/desktop/scripts/dev/isolated-browser.test.ts` failed before the
  fix (an inherited `on` reached the profiles) and pass after it.
- **Stress:** none. Each suite ran once with the fix (`5278908c8`), in a build
  pipeline's Test step, on a Linux host with the firewall problem: there, a
  labelled throwaway container from the check's own probe image timed out
  reaching a listener on the host that answered locally.

  | Command | Passed | Failed | Skipped |
  | --- | --- | --- | --- |
  | `mise run test:agent:browser:isolated` (three shards, one worker each) | 98 | 1 | 159 |
  | `mise run test:agent:design:isolated` (one worker) | 7 | 0 | 0 |

  All seven tests in the table above passed. The one failure is the capped file
  tree, [2930](../previews-annotations-and-gateway/2930-capped-file-tree-exceeds-test-budget.md),
  whose page snapshot shows no dialog. One run of each suite is weaker evidence
  than a reproduction, but with the check off nothing in these suites opens the
  dialog.
