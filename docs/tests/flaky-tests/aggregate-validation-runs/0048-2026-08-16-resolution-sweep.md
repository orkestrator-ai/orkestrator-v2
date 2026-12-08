# 2026-08-16 resolution sweep

- **ID:** 0048
- **Status:** resolved
The remaining open entries were reconciled against their current owning files
after the large test-module split and resolved in `fix-flaky-tests-3`. Historical
observations below remain unchanged; the rows here provide the root cause, fix,
and verification for entries whose status links back to this sweep.

| Entries | Root cause | Fix | Verification |
| --- | --- | --- | --- |
| ACP bridge health failures, including the oversized-response and concurrent-turn cases | A fresh bridge used the same 5-second deadline as an ordinary state poll. Aggregate child-process contention could exhaust readiness before the behavior under test began. | Give startup its own 15-second readiness deadline and retain a tighter 5-second state-poll diagnostic inside a 30-second outer budget. | The ACP owner passed in the concurrent bridge-owner run and in the complete aggregate suite. |
| All tmux lifecycle, MCP-config, hook, launch, and cleanup clusters | Real shim and tmux processes shared Bun's 5-second outer budget and a 2-second internal poll. An outer timeout interrupted fixture cleanup, causing the later missing-shim and missing-log cascade. | Set a 30-second file budget and a 10-second condition deadline in the shared post-split tmux harness, so cleanup completes and a genuine stall still names its condition. | The current `tmux-commands.test.ts` owner passed inside the 70.7-second four-worker root-owner contention run and the complete aggregate suite. |
| Standalone backend shutdown and Tailscale Serve lifecycle entries | Tests combine real backend startup, child-tree shutdown, and sometimes a second startup. The startup loop could also remain blocked in `reader.read()` past its nominal deadline. | Race the startup read against a 20-second deadline so the named diagnostic no longer depends on the child closing stdout, escalate `SIGTERM` to `SIGKILL` after a 2-second grace, bound the stderr drain used for the message, and add a 30-second file budget plus a 60-second budget for the two-lifecycle Serve case. | The built standalone owner passed with two workers; backend typecheck and the complete aggregate suite passed. |
| Packaged CLI backend lifecycle | The test's real readiness and graceful-exit deadlines could outlive Bun's 5-second outer budget under workspace contention. | Keep the diagnostic 20-second readiness and 10-second exit deadlines inside a 40-second file budget. | The package build/test passed in 3.8 seconds and the complete workspace aggregate passed. |
| Command-registry Git fixture, deduplicated/admitted container starts, and process-launch coverage | The former monolithic command file performed real Git/Docker/launcher work against 3-5 second wall-clock budgets. The split reduced contention, but the shared condition deadline and individual outer budgets were still shorter than the supported process window. | Raise the shared condition deadline to 10 seconds and its outer budget to 30 seconds; give the Git and launcher cases explicit bounded budgets. Because the raised condition deadline now exceeds Bun's 5-second default, every remaining case that waits on the shared helper without its own budget was given one, so the helper's named diagnostic still wins the race. | Current split owners passed together under four-worker contention in 70.7 seconds and in the complete aggregate suite. |
| Download and install shell-script entries | Real shell/shim processes were killed by Bun's outer timeout, producing downstream exit code 143; one install assertion also spawned `ls` only to inspect a directory. | Use 30-second downloader and 20-second installer budgets. The artifact-sanitizer directory assertion now uses `readdir` directly, removing its unrelated child process. | Root owners passed under contention; the sanitizer staging case passed 30/30 repetitions; the complete aggregate suite passed. |
| ActionBar long-press unmount entries | The assertion queried immediately after sleeping only 25 ms beyond the production long-press timer, before React was guaranteed to commit the dialog. | Wait for the accessible dialog with a bounded 10-second UI wait before unmounting, within a 20-second test budget. | The exact case passed 10/10 repetitions, the complete owner passed, web typecheck passed, and the aggregate suite passed. |
| Mobile drawer focus-restoration entries | Each case mounts the complete Radix mobile shell, then crosses an asynchronous dismissal/focus boundary inside Bun's 5-second outer budget. | Preserve the dismissal and focus assertions but give each close-and-restore case its own 20-second budget. | The selected mobile, queue, and resync cases passed 10/10 repetitions under concurrent stress; the owner and aggregate suite passed. |
| Prompt-queue live lease recovery | The test stopped polling as soon as durable queue recovery was visible, even though the resource-change listener is a distinct asynchronous observation. | Poll the actual conjunction: recovered queue state and the expected listener announcement. | The exact case passed 20/20 repetitions and the backend owner and aggregate suite passed. |
| UpdateCoalescer dynamic interval | A fixed 5 ms negative assertion could run after the configured 35 ms interval when the worker was descheduled, observing the legitimate fourth publish early. | Assert the observable cadence between the third and fourth publication instead of racing a short sleep against the timer, timestamping each publication with `performance.now()` so the bound is measured on the same monotonic clock the timer uses. | The exact case passed 30/30 repetitions and the bridge owner and aggregate suite passed. |
| Shared-thread generated title persistence | The test used a fixed delay without waiting for title generation to start or for both persistence writes to finish. Repetition exposed that the deferred resolver itself could be called before assignment. The post-split owner also prevents unrelated runtime files from sharing its harness state. | Wait for resolver installation, then poll both persisted records for the generated title and source; the shared wait helper now accepts asynchronous predicates, covered directly by `app-server-runtime-wait-helpers.test.ts` so a helper that stops awaiting its predicate fails there rather than silently degrading every caller. | Ten fresh-process repetitions passed, as did the bridge-owner run and the aggregate suite. |
| Authoritative collection resync after backend restart | Fixed 80 ms sleeps were treated as completion signals for initial hydration and reconnect reconciliation. | Poll the actual project/environment collections and manifest generation boundary with a bounded diagnostic, then settle once past the reconciliation window so an uncoalesced third manifest load is still counted by the exact-count assertion rather than arriving after the test passes. | The owner passed, and the selected resync case passed 10/10 concurrent repetitions; web typecheck and the aggregate suite passed. |
| Structured Claude usage timeout | Bun schedules timers on a monotonic clock, while the lower-bound assertion measured `Date.now()`. Wall-clock adjustment made a correct 1-second timeout appear 5 ms too early. | Measure the elapsed interval with `performance.now()` while retaining both lower and upper bounds. | The exact one-second timeout case passed 5/5 concurrent repetitions and the bridge owner and aggregate suite passed. |
| QueuedPromptsDialog action ordering | Polling around synchronous mock callbacks added scheduler windows unrelated to the move/remove behavior and left the original aggregate failure without a stable matcher. | Flush each click's async React action with `act`, then assert exact call order and identifiers directly. | The selected case passed 10/10 concurrent repetitions, the owner passed, and web typecheck and the aggregate suite passed. |
| NativeMessage MIME previews and FilesPanel confirm/retry | Both multi-transition component cases exhausted only the generic outer budget under severe renderer contention; the NativeMessage Escape-listener race was already fixed separately. | Retain all UI assertions and give each integration-style component case an explicit 20-second budget. | Both owners passed together in the four-worker root contention run and in the complete aggregate suite. |
| Runtime-environment refresh and Codex title-generation failure matrix | Each case deliberately launches shell subprocesses; the isolated functional paths were fast but aggregate process startup could consume the generic outer budget. | Give the runtime helper 15 seconds and the four-mode title failure matrix 15 seconds without changing their product assertions. | Both bridge owners passed concurrently and in the aggregate suite. |
| EnvironmentSettingsDialog duplicate tabs | A document-wide role query included tabs leaked elsewhere in the shared happy-dom document. | The current test scopes the exact tab-set assertion to the dialog's labelled `Agent extensions` tablist. | The root owner contention run and aggregate suite passed. |
| Artifact-sanitizer staging | The test used an external `ls` subprocess solely to read one directory, and interpreted empty stdout as an empty basename under aggregate process pressure. | Use `readdir` and assert the exact surviving entry without another process boundary. | The exact case passed 30/30 repetitions and the root owner run passed. |

The verification commands were all run through `test:logged`. The first complete
post-fix aggregate passed in 145.1 seconds; a second aggregate was then run after
the title-start and artifact-directory stress findings were incorporated and
passed in 94.7 seconds.

Review follow-up, same branch. The standalone startup deadline was verified
directly by shortening `BACKEND_READY_TIMEOUT_MS` to 150 ms against a backend
that had not yet printed its ready line: the helper failed at 155 ms with
`Timed out waiting for standalone backend after 150ms`, proving the diagnostic
no longer waits for the child to close stdout. The new
`app-server-runtime-wait-helpers.test.ts` was verified against the pre-fix
helper body (`while (!predicate())`), where its three asynchronous cases fail and
the two synchronous cases still pass; all five pass against the current helper.
The three web, codex-bridge, and electron owners passed individually, the three
typechecks passed, and a third complete aggregate passed in 162.9 seconds.

Second review follow-up, same branch. The standalone ready helper now kills
only on the timeout path, clears the deadline before reading the auth file, and
is covered by `standalone-ready.test.ts` (named timeout without waiting for
stdout to close, SIGTERM-to-SIGKILL escalation, bounded stderr drain,
abandoned-read swallowing, slow auth-file success without a kill, and a missing
token that fails immediately). The authoritative resync case fires the boot
connect before restart work so it stays inside `BOOT_ANNOUNCE_COALESCE_MS`,
asserts that coalesced load count, then settles for that window after the
reconnect.

## Resolution (2026-12-08)

Closed by the 2026-12-08 aggregate-validation-runs flake sweep: fixed on main.

- **Root cause:** this record is the 2026-08-16 sweep's own summary, not an
  open failure. Each table row names the race or starved budget behind the
  entries it closed (ACP readiness, the tmux harness, standalone and packaged
  CLI lifecycle, command-registry fixtures, shell scripts, ActionBar
  long-press, mobile drawer focus, prompt-queue recovery, UpdateCoalescer,
  shared-thread titles, collection resync, the Claude usage timeout,
  QueuedPromptsDialog, NativeMessage and FilesPanel, runtime-environment
  refresh, EnvironmentSettingsDialog tabs and artifact-sanitizer staging). It
  lists no failure left unresolved.
- **Fix:** `f65cc0044` (#424, 2026-08-16, in `922113751`) "resolve open flake
  entries with deterministic waits and budgets" landed every row's fix and
  this record. `6302f96c6` (#2306) later raised the default test and hook
  budget to a 60 s hang watchdog (`tests/default-test-timeout.ts`).
- **Owning cases:**
  - All eighteen rows (the entries whose status linked back to this sweep):
    fixed by `f65cc0044`.
- **Reproduced:** no - sweep closure from the recorded evidence.
- **Stress:** none run. A new failure of one of these tests is recorded
  against its owning case (or, with no owning case, as a new case in the
  owning group).
