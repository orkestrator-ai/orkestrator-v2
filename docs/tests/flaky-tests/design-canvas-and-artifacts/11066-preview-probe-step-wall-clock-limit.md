# An interactive preview step failed at its fixed 2 s wall-clock limit

- **ID:** 11066
- **Status:** resolved
- **Date observed:** 2027-01-01
- **Test:** `interactive preview in Chromium > calculator passes its declared probes and captures initial and final PNGs`
- **File:** `apps/backend/src/core/transcript-artifacts/preview-interactive.test.ts:124`
- **Original command:** CI run 53059228534 on branch `container-gateway-failure-3eb412c5acea-r1`, job "Tests (backend-sensitive)" (`mise run test`, Linux runner, shard "contention-sensitive" of the backend package).
- **Failure:** probe 4 of 6, `set-number on "minutes"`, ended with `probe_action_failed`: `fill: Timeout 2000ms exceeded.` The test took 7,521 ms. The four probes before it passed, including the same action on another field (`tasks`), and a diagnostic capture was taken. Unrelated to pull request 3166, where it appeared.
- **Isolated rerun:** the runner's own rerun passed the file alone (24.4 s), so it is a load flake by the registry's rule.
- **Related:** [9876](9876-preview-interactive-chromium-page-crash.md) (another renderer stall in this file) and [10882](../backend-services-and-tooling/10882-fixed-limits-shorter-than-the-work.md) (fixed limits shorter than the work).

## What is proven, and what is not

**Proven: the limit.** `runProbes` gave every step a limit of 2 s on the wall clock (`stepMs`, capped by `INTERACTIVE_HTML_POLICY.maxProbeStepMs`), passed it to Playwright as the action's `timeout` and raced the step against it. Anything that stops the browser from running for that long, whatever the page does, is charged to the page. The limit is not "the page took 2 s": on an idle host a `fill` needs 1 to 10 ms (measured below).

**Proven by injection: it gives the recorded failure.** Pausing the browser's processes (`SIGSTOP`, 3 s, started just as the probes begin, then `SIGCONT`) in the unchanged worker job, on the calculator with ten `set-number` steps: 27 of 27 runs failed with `fill: Timeout 2000ms exceeded.` (10), `Evaluate: Timeout 2000ms exceeded.` (11) or `The step did not finish within … ms` (6), with the same `validation_failed` / "A declared interaction probe failed" result as CI. With the change, the same injection: 0 of 24 failed.

**Proven: it also happens under plain load, more rarely.** One core shared with a loop that spins 2.5 s and rests 2.5 s, the test at idle priority on that core, unchanged code: the calculator case failed in 1 of 15 runs, with `probe_not_visible` on probe 0 (`wait-visible` on `total`, 1,000 ms). With the change: 0 of 15, same conditions. A 10-step worker job under a loop that spins 3 s and rests 1 s, on four cores, unchanged code: 2 of 37 runs failed at a probe step after about 7.5 s, the same time CI's test took. With the change: 4 of 39 runs failed, each the last run of its lane, cut by the harness's own time limit ("Target page, context or browser has been closed" or a browser launch failure); none ran into a step limit. Three runs of the unchanged code ended the same way in the middle of a lane, and why is not known.

**Not proven: what stopped the browser on the CI runner.** The log holds no load figure or memory reading for that moment, and it failed at a `fill`, which measured 1 to 10 ms (median) even beside 60 busy loops on its core (p95 170 ms, max 416 ms for any one call). A pause over 2 s needs the browser starved by the scheduler or blocked, for example by other test files starting browsers on a four-core runner. That is likely and matches the pass alone, but nothing here observed it on the runner.

## Resolution (2027-01-01)

- **Root cause:** a step's limit was wall-clock time, so a stall of the browser that the page did not cause failed the page's check, and nothing told the user apart from a real fault: both read "could not be performed" or "did not finish within 2000 ms".
- **Fix:** `preview-step-clock.ts`. A step's 2 s now counts time the page could use: the worker asks the page for a beat every 50 ms and charges 50 ms per answered beat, however long the answer took. While a beat is unanswered it charges the processor time the page's renderer spends meanwhile (`SystemInfo.getProcessInfo`), so a script that loops forever is still stopped after 2 s of work. A page that neither answers nor computes is ended only by the preview's whole limit (30 s), less 2.5 s kept to close the browser and answer (`preview-jobs.ts`). The supervisor, whose wall clock still starts when it spawns the worker, is passed in as `started`, and the worker reports each step as it starts, so even a worker ended from outside names the step.
- **What the user is told:** a page that answered for the whole limit: `probe_action_failed` or `probe_not_visible`, now with the reason when it can be read (hidden, disabled, read-only, or something may cover it). A page whose own script hung: `probe_step_timeout`. The whole limit coming first: `probe_out_of_time` and `render_timeout` on `probes`, saying the page was not found at fault (unless it had raised errors or made blocked requests, which are then listed) and advising another preview instead of an edit, with the operation's `semantics` `not-assessed` instead of `probes-failed`.
- **Reproduced:** yes, by injection (above). The new cases pause the test's own browser: `preview-probes.test.ts` (a 2.6 s pause does not fail a 2 s step; a pause that lasts is ended by the whole limit and not blamed on the page) and `preview-jobs.test.ts` (the worker job ends inside its budget and names the step). The real-load failures above are weaker evidence: rare and not seen on the fixed code.
- **Still bounded:** a hung page (`for(;;){}` in a click) ends after 2 s of its own processor time (`preview-probes.test.ts`, `preview-runaway.test.ts`, `preview-interactive.test.ts`); a disabled, read-only, hidden or covered control still fails at the step limit and names why.
- **Stress:** the owning file under `bun scripts/test-under-contention.ts --core <n> --burners 6 --duration 104 -- bun test --cwd apps/backend --preload ../../tests/setup-node.ts ./src/core/transcript-artifacts/preview-interactive.test.ts` (calculator case `--rerun-each=8` on two cores, and the whole file on a third): passed 24 of 24 before and 24 of 24 after. That load did not reproduce the failure, so this proves only that the change breaks nothing under it.
- **Base commit:** `63b5e2b42`.

## Not tested

- The container worker (no worker image on the host that ran this).
- Other browsers' process accounting: the processor-time reading is Chromium's `SystemInfo.getProcessInfo`; when it is missing, a silent page waits for the whole limit instead.
- A real four-core CI runner; the numbers are from a larger Linux host with load pinned to single cores.
- In runs of the worker job under load, some runs ended with "Target page, context or browser has been closed" in both the unchanged and the changed code (some where the harness's own time limit cut the last run). They were not counted as probe failures and their cause is not known.
