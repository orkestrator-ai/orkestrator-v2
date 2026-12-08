# 2026-08-27 resolution sweep

- **ID:** 0139
- **Status:** resolved
This sweep resolves only entries with an identified cause, a concrete fix, and
focused verification. The unattributed NativeAgent and FeaturesView incidents
remain open. Aggregate validation after the initial sweep exposed further
process-contention recurrences; the updated fixes subsequently passed the
complete concurrent suite. “This change” is the fix reference for the rows
below.

| Entries | Root cause | Fix | Verification |
| --- | --- | --- | --- |
| Multi Review address restart and missing-session activity | The tests treated the persisted workflow transition as if the derived environment activity write had completed in the same operation. `save()` deliberately persists the workflow first and then projects its activity, so aggregate scheduling could expose the durable terminal workflow during that short projection window. | Wait for both authoritative snapshots: the terminal/pending workflow condition and `agentActivitySources.multi-review === idle`. The missing-session case that failed the initial full run was fixed at the same boundary. | The owner passed 79/79 in isolation, then 237/237 across three repetitions while the ACP, root, and web stress groups ran concurrently. |
| OpenCode circular tool-payload fallback | The deliberately circular value drives the serializer's exception/fallback path; under a saturated host it exhausted Bun's generic outer test budget even though the fallback result was correct. | Give this CPU-bound exceptional-path case an explicit 30-second outer budget without changing either assertion. | The owner passed as part of a concurrent two-file web run: 252 tests, 893 assertions, zero failures. |
| ACP startup/readiness family: overflow, persistence quarantine, replay bounds/status/model attribution, and local-default prompt | The shared `afterEach` sent `SIGTERM`, immediately forgot every child, and deleted its state directories without awaiting exit. Bridge-heavy files therefore accumulated children still shutting down while later cases spawned more processes; cleanup could also race a child's final state access. | Materialize the child set, await `stopChild` for every process, delete each child from tracking in `finally` even when it already exited, and only then delete temporary directories. | A focused harness regression covers live and already-exited children plus fixture-deletion ordering. The final two-worker bridge run passed 3,152 tests, skipped 11, and failed zero. |
| Pi ACP settled-child re-adoption | `/activity` becoming `working` and the transcript projecting the new child card are separate asynchronous updates. Checking only arrival allowed a wrongly re-adopted card's transient active state to pass. | Poll for arrival, then require `working` activity and an active `cursor-subagent-2` card to persist across more than one complete background-discovery cycle. | The focused ACP run passed 35 tests with 164 assertions. |
| Gateway slow-progress and buffered-abort cases | The slow-progress fixture left only a 3:1 gap-to-timeout ratio, so host starvation could legitimately make one test-produced gap look idle. On deliberate abort, Bun can surface several socket-close messages. | Use a 25:1 progress-to-idle margin while keeping total transfer time beyond the idle deadline. Require the abort body to match a known abort/socket-close error, plus 502 and successful compressed recovery. | Included in the focused 293-test root/UI run with zero failures. |
| ActionBar keyboard shortcuts and Resolve long press | Shortcut cases could dispatch before the async Run control was enabled; the current test now waits for that accessible control before key events. The Resolve case slept just past the long-press threshold and synchronously queried before React necessarily committed the dialog. | Keep the shortcut readiness boundary and replace the Resolve dialog's immediate query with the bounded accessible `findByRole` condition. | The two shortcut cases and Resolve case passed 20 repetitions each (60 tests, 400 assertions) under concurrent load. |
| Electron command shims and aggregate 5-second timeout clusters | Subprocess-backed `git`, `gh`, Docker, launcher, runtime-shell, gateway, title-generation, backend-startup, and repository-scan cases could outlive Bun's generic outer deadline. Cleanup then removed a shim underneath the still-running command, producing misleading follow-on failures. The readiness case additionally gave the post-start shim only a two-second inner observation window. | Retain bounded condition diagnostics and give the affected subprocess-backed cases explicit outer budgets, including PR verification, Linux fallback, three direct-container credential cases, and slow managed-Serve readiness; give the readiness signal a ten-second diagnostic window. | The seven affected Electron owners passed inside the focused 293-test run. The complete `bun run test` then passed all four groups: root/agent-support in 72.7 s and bridges in 52.1 s. |
| Oversized tmux blocking hook | The deny response and removal of the pending approval file are separate filesystem observations. The test synchronously checked deletion immediately after the response appeared. | Poll the pending path's absence with the existing bounded diagnostic before asserting that no truncated approval event was broadcast. | Included in the 577-test root stress run. |
| `scripts/test-all.ts` concurrency assertion | The original five-millisecond and replacement one-second bounds both assumed artifact pruning would finish within an arbitrary threshold. Removing the bound entirely made a sequential regression deadlock on the deliberately held WORKSPACE gate. | Use a 15-second diagnostic bound and a 30-second test budget, capture the groups that started before releasing WORKSPACE, then assert against that captured set after the run settles. | Included in the focused 293-test root/UI run. |
| Virtuoso delayed-handle retry | The assertion slept for 30 ms before readiness, while readiness advances through animation frames; replacing that sleep with arrival polling stopped observing later duplicate retries. | Wait for the first `scrollToIndex` call, then retain a short settling interval before asserting the final call arrays contain exactly one activation. | Included in the focused 293-test root/UI run. |
| Create Environment default mode | The owning module captured “defaults” with each Zustand store's mutable `getState()` at module evaluation. In a combined Bun process, another loaded test could mutate that singleton before this file captured it, turning a contaminated terminal mode into the baseline restored by `beforeEach`. | Capture immutable store creation baselines through `getInitialState()` for config and all model stores. | The exact historical mixed-file command passed 179/179 with 683 assertions; it also passed inside the 577-test root stress run. |

Focused validation and the passing complete concurrent suite are recorded in
the rows above. NativeAgent and FeaturesView remain open because stress passes
alone do not supply the root cause and fix required for resolution.

## Resolution (2026-12-08)

Closed by the 2026-12-08 aggregate-validation-runs flake sweep: fixed on main
and covered by owning-group cases.

- **Root cause:** each row of the sweep table above records its own cause and
  fix, landed as "this change", which is `8eb6e23c4` (#507, 2026-08-27). The
  two incidents left open here are tracked by their owning cases: the
  unattributed NativeAgent incident is the parked-dispatch retry case and the
  FeaturesView incident is the owning-file worker crash.
- **Fix:** `8eb6e23c4` (#507), in `HEAD`, for every row of the sweep table;
  none in this change for the two owning-case incidents.
- **Owning cases:**
  - Every row of the sweep table (Multi Review restart, OpenCode circular
    payload, ACP harness children, Pi ACP re-adoption, gateway cases,
    ActionBar, Electron command shims, tmux blocking hook, `test-all.ts`
    concurrency, Virtuoso retry, Create Environment defaults): fixed by
    `8eb6e23c4`.
  - `NativeAgentService > retries once past a parked dispatch the provider can
    now vouch for` (`apps/backend/src/core/native-agent-service-dispatch.test.ts`,
    now `apps/backend/src/core/native-agent/service-dispatch.test.ts`):
    [0032](../native-agents-and-transcripts/0032-nativeagentservice-retries-once-past-a-parked-di.md)
    (resolved).
  - `FeaturesView` owning-file worker crash
    (`tests/unit/components/FeaturesView.test.tsx`):
    [0137](../web-ui/0137-featuresview-owning-file-worker-crash.md) (open).
- **Reproduced:** no - sweep closure from the recorded evidence.
- **Stress:** none run. A new failure of one of these tests is recorded
  against its owning case (or, with no owning case, as a new case in the
  owning group).
