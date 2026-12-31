# Launch-override marker review repair: component browser owners

- **ID:** 9953
- **Status:** resolved
- **Date observed:** 2026-11-11
- **Branch / base:** `launch-override-marker-043a84998c41-r1` at `a600bdd5a`, merge base `498b68766f5c9f357a3a86782406d1e9e0977559`.
- **Original command:** `mise run test:logged -- --name browser-rerun -- mise run test:browser`, Playwright config defaults, both Chromium viewport projects, host load average about 42.
- **Aggregate result:** killed at the runner's 1,800 s group deadline at progress 1,129/1,846: the mobile project had finished and the desktop project had reached `e2e/DiffBase.spec.ts`. Nine named failures; public-site tests not reached.
- **Evidence:** `/var/folders/w0/qhqx9hyx0kz0625nb35b7vv40000gq/T/orkestrator-test-run.eQd4Qq/browser-rerun.log.gz`.

## The one failure this branch caused

`e2e/TabLaunchOverride.spec.ts` ("the whole strip makes one coordinator read"
and the branch's new leaf case) failed 4 of 8 when run alone: two command-node
reads instead of one. The fixture renders under React StrictMode, whose effect
replay re-retained the override store while its first read was running; that
queued a second read after the 500 ms coalescing window, so the count depended
on whether the spec's click landed before it. This is the `TabLaunchOverride`
failure case [7272](7272-transcript-repair-browser-owners.md) left unclassified.
Commit `a600bdd5a` lets a remount join an in-flight read started within the
window (unit tests in `coordinatorLaunchOverrideStore.test.ts`); afterwards the
spec passed 24 of 24 with `--repeat-each=3` at load average about 33. It is a
product fix, not a flake.

## Failures whose complete owning file passed alone

| Project | Owning file and exact test | Aggregate failure | Owner result |
| --- | --- | --- | --- |
| mobile | `e2e/InteractionPolicyChecks.spec.ts:198` a coordinator turn delegates through Orkestrator tools, is refused a write and asks a question | route callback after the page closed | Passed (four-owner rerun, default workers) |
| mobile | `e2e/PaneBreakpoint.spec.ts:103` split panes keep terminal output, scroll positions and the draft across the breakpoint (in the app shell, moveBefore) | anchor "Transcript message 35." instead of 36 | Passed; the pane-tree variant then failed (0342) and passed with one worker |
| mobile | `e2e/SidebarMotion.spec.ts:26` real panels restore width, bound reversal pins and release once | three sizes, bound two | Passed (four-owner rerun) |
| mobile | `e2e/SidebarMotion.spec.ts:167` root CSS zoom 0.8 keeps pins in layout pixels | `NaN` against `<= 487.5` | Passed (four-owner rerun) |
| mobile | `e2e/DataSavingGateway.spec.ts:18` data saving survives reload… (1310) | 60 s deadline | Failed in the four-owner rerun; passed with one worker |
| desktop | `e2e/ChangeTracking.spec.ts:137` an unreachable image stream retries base64 and releases its capability | 30 s deadline, image attribute | Passed with one worker |
| desktop | `e2e/ChangeTracking.spec.ts:80` real change commands retain history and tool evidence… | 30 s deadline | Passed with one worker |
| desktop | `e2e/CodexSubagentCards.spec.ts:185` Codex sub-agent cards stay one per child through reload and a cold restart | card count 0, expected 1 | Passed with one worker |
| desktop | `e2e/DesignCanvas.spec.ts:50` canvas edits, script isolation, missed events, conflict and reload | 42 s deadline, count mismatch | Passed with one worker |

The desktop specs the killed run never reached then ran on their own
(`--project=desktop-chromium` with every spec from `DiffBase` on, default
workers): 686 passed, 30 skipped, two failed, in 19.1 min. Both failures,
`DataSavingGateway.spec.ts:18` (1310) and `TranscriptPaging.spec.ts:42`
"native: paging before prose holds the original tool position" (0483), passed
with one worker (129.4 s). `TabLaunchOverride.spec.ts` passed there on
desktop. The public-site suite passed (13.8 s).

Commands (one per owner group, each through `test:logged`):

```sh
bun scripts/loopback-network.ts -- bunx playwright test --config e2e/playwright.config.ts --project=mobile-chromium e2e/InteractionPolicyChecks.spec.ts e2e/PaneBreakpoint.spec.ts e2e/SidebarMotion.spec.ts e2e/DataSavingGateway.spec.ts
bun scripts/loopback-network.ts -- bunx playwright test --config e2e/playwright.config.ts --project=mobile-chromium e2e/PaneBreakpoint.spec.ts e2e/DataSavingGateway.spec.ts --workers=1
bun scripts/loopback-network.ts -- bunx playwright test --config e2e/playwright.config.ts --project=desktop-chromium e2e/ChangeTracking.spec.ts e2e/CodexSubagentCards.spec.ts e2e/DesignCanvas.spec.ts --workers=1
bun scripts/loopback-network.ts -- bunx playwright test --config e2e/playwright.config.ts --project=desktop-chromium e2e/DataSavingGateway.spec.ts e2e/TranscriptPaging.spec.ts --workers=1
```

None of these owners imports the changed store, and none was changed. No
assertion, deadline, retry or skip changed. This establishes intermittency
under host load, not its cause; known cases record their own recurrences
(0342, 1310, 0483).

## Recurrence 2026-11-15 (8103 reviewer-rerun review repair)

`rerun-reviewer-7b5831fd4bed-r1` at `06d5743d7`, merge base
`a8b89f1541e7abb6af36d45121593ae14640a3ca`, which changes only the build
pipeline's reviewer rerun and its graph model. `ORKESTRATOR_TEST_GROUP_TIMEOUT_MS=6600000 mise run test:logged -- --name test-browser-2 -- mise run test:browser`
(five workers): 1750 passed, 154 skipped, 2 failed. The SidebarMotion failure
was desktop `e2e/SidebarMotion.spec.ts:167` "root CSS zoom 1.25 keeps pins in
layout pixels" (the other failure is 0252). The complete owner run alone with
default workers passed that case but failed `SidebarMotion.spec.ts:26` (three
sizes, bound two), as in the table above; the complete owner then passed with
`--workers=1` (35.0 s). `mise run flaky:recurrence 9953 --base a8b89f154`
reported `open`. No assertion, deadline, retry or skip changed.

## Sweep note (2026-12-08)

Reviewed in the 2026-12-08 aggregate-validation-runs flake sweep (base
`922113751`); kept open.

- **Covered:**
  - `TabLaunchOverride.spec.ts` command-node reads: not a flake (a product
    race fixed on the branch in `a600bdd5a`).
  - `a coordinator turn delegates through Orkestrator tools, is refused a
    write and asks a question` (`e2e/InteractionPolicyChecks.spec.ts`):
    [9913](../coordinator-and-multi-review/9913-interaction-policy-route-response-disposed.md)
    (resolved).
  - `split panes keep terminal output, scroll positions and the draft across
    the breakpoint` (`e2e/PaneBreakpoint.spec.ts`):
    [0342](../web-ui/0342-pane-breakpoint-terminal-startup.md) (resolved),
    [0351](../web-ui/0351-pane-breakpoint-parallel-startup.md) (open).
  - `data saving survives reload…` (`e2e/DataSavingGateway.spec.ts`):
    [1310](../previews-annotations-and-gateway/1310-data-saving-gateway-browser-timeout.md)
    (open).
  - `an unreachable image stream retries base64 and releases its capability`
    (`e2e/ChangeTracking.spec.ts:137`):
    [6660](../web-ui/6660-change-tracking-image-reload.md) (resolved).
  - `real change commands retain history and tool evidence…`
    (`e2e/ChangeTracking.spec.ts:80`, the component suite's then 30 s
    default): fixed by `6302f96c6`.
  - `Codex sub-agent cards stay one per child through reload and a cold
    restart` (`e2e/CodexSubagentCards.spec.ts`, card count at the then 5 s
    assertion default): fixed by `6302f96c6`.
  - `canvas edits, script isolation, missed events, conflict and reload`
    (`e2e/DesignCanvas.spec.ts`):
    [0174](../design-canvas-and-artifacts/0174-design-canvas-parallel-browser-timeout.md)
    (resolved).
  - `native: paging before prose holds the original tool position`
    (`e2e/TranscriptPaging.spec.ts`):
    [0483](../native-agents-and-transcripts/0483-transcript-paging-prepend-index-timing.md)
    (resolved).
  - The 2026-11-15 run's other failure:
    [0252](../native-agents-and-transcripts/0252-claude-paused-question-route-disposal.md)
    (resolved).
- **Still uncovered:**
  - `real panels restore width, bound reversal pins and release once`
    (`e2e/SidebarMotion.spec.ts:26`) - last observed 2026-11-15, three sizes
    against a bound of two; no owning case.
  - `root CSS zoom 0.8 keeps pins in layout pixels` and `root CSS zoom 1.25
    keeps pins in layout pixels` (`e2e/SidebarMotion.spec.ts:167`) - last
    observed 2026-11-15, `NaN` against `<= 487.5` (0.8) and a desktop failure
    (1.25); no owning case.
- **Tried:** searched every group index for `SidebarMotion`; only
  [4291](../web-ui/4291-sidebar-motion-network-change.md) (environmental,
  `ERR_NETWORK_CHANGED` at fixture startup) and aggregate records match.
  `672c26a57` (#2483, case
  [4290](../web-ui/4290-sidebar-consumer-show-layout.md), resolved) changed
  `useSidebarPanelMotion` so pins are not released before a late-starting
  show transition ends, and touched `e2e/SidebarMotion.spec.ts`; it may
  address the three-sizes symptom, but neither that case nor the commit names
  these tests. No rerun (browser spec).
- **Needed:** an owning case for the `SidebarMotion` pin assertions in
  web-ui, recording whether `672c26a57` fixed the three-sizes failure (a
  throttled rerun of `e2e/SidebarMotion.spec.ts` before and after it), and
  the cause of the `NaN` zoom measurement.

## Recurrence 2026-12-13 (feature build flow review validation)

`feature-build-flow-8280dadaafc7-r1`, review validation prepared
2026-12-13T22:29Z against `main` at `7f8f4f9498e791fa588fdec82c35255b4a8620af`.
The branch changes feature planning, story tickets and `FeaturesView`, not the
sidebar. `cd '.' && mise run test:browser` did not finish (exit 130); in it
`e2e/SidebarMotion.spec.ts` "root CSS zoom 1.25 keeps pins in layout pixels"
failed once and passed on the runner's retry. Review triage: not
import-traceable to the branch, verdict unrelated.
`mise run flaky:recurrence -- 9953 --base 5b0c948ee --registry-ref origin/main`
reported `open`. No assertion, deadline, retry or skip changed.

## Sweep note (2026-12-16)

Open on Linux at `fc552f5`. SidebarMotion and PaneBreakpoint had no failures in
the five-worker Chromium batch. Need per-frame pin widths at both zoom levels
during a failure. This run did not exercise the original full-suite watchdog. The
17-spec Chromium run used five workers and zero retries (223 passed, 32 skipped,
one failure in 10326).

## Recurrence 2026-12-23 (worker settings layout review, address findings)

`responsive-machine-settings-d9089790791c-r1` at `a48e8b27d`, merge base
`0fc289553`. The branch changes the machine settings popup, not the sidebar. In
the component suite with default workers and no retries, mobile
`e2e/SidebarMotion.spec.ts:225` "root CSS zoom 1.25 keeps pins in layout pixels"
read `NaN` for the pinned width at `:239`. The run stopped at its 30-minute
limit (1,362 passed, 1 failed, 4 interrupted, 1,128 not run; host load about 28
on 12 cores). The complete owner then passed in a one-worker run without retries
(22 passed, 1.8 min, host load about 20). `mise run flaky:recurrence -- 9953
--base 0fc289553933619d741a145f9b25f690f543647b --registry-ref origin/main`
reported `open`. No assertion, deadline, retry or skip changed.

## Settlement (2026-12-31)

How the tests were run is in the
[group index](0000-index.md#settlement-of-2026-12-31).

| Test | Owner | Now |
| --- | --- | --- |
| `real panels restore width, bound reversal pins and release once` | `e2e/SidebarMotion.spec.ts` | Passed four repeats per project under load. |
| `root CSS zoom 0.8` and `1.25 keeps pins in layout pixels` | `e2e/SidebarMotion.spec.ts` | Fixed: [10829](../web-ui/10829-sidebar-zoom-pins-read-after-release.md) |

Every other test this file names is listed under **Covered** in the sweep note
above: fixed, removed, not a flake, or in a case of its own.

Cases linked above that are still open:
[0351](../web-ui/0351-pane-breakpoint-parallel-startup.md).

The other 1 unit test file named here that still exists also ran under load; 0
passed every run.

- `coordinatorLaunchOverrideStore.test.ts`: fixed,
  [10848](../web-ui/10848-component-tests-one-second-waits.md).

Closed: nothing in this file is left without an owner.
