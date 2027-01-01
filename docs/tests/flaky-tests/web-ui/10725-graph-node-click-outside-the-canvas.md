# A click on a graph node outside the canvas is lost

- **ID:** 10725
- **Status:** resolved
- **Date observed:** 2026-12-30
- **Test:** `switching graphs off persists across reload and keeps an open designer usable`;
  `Graphs designer shows built-ins, imports JSON and pins diagnostics` clicks the
  same node the same way
- **File:** `e2e/agent-testing/graph-designer.spec.ts`

## Observation

- **Command:** `mise run test:agent:browser:isolated` (three parts, one worker
  each) in the Test step of pull request 3107, base `8bc654a5b`, on a shared
  16-core Linux host.
- **Failure:** the click on the Review step reported success, but 30 s later
  nothing was selected.
- **Alone:** the one test ten times on a `--headless --fixture` profile, two
  profiles side by side, load average 40 to 105. With `e948ebcfa`, the fix for a
  lost click in the same designer (1311): 9 of 10. Without it, at `8bc654a5b`: 9
  of 10. Each failure was the recorded one, so that fix does not settle this.

## Resolution (2026-12-30)

- **Root cause:** in the test. At 1600x1000 the build pipeline graph opens on its
  start, and Review lies wholly outside the canvas: x 1437 to 1581, where the
  canvas ends at 1280. Playwright scrolls the canvas element to reach a hidden
  node. React Flow answers every scroll of that element by scrolling back to 0,0.
  When that happens between Playwright's check and its press, the click lands on
  the minimap. A person cannot scroll the canvas that way, so the app is right.
- **Fix:** both tests press the canvas's "Fit View" first, check that the node is
  in view, and then click it. The assertions are the same.
- **Reproduced:** yes. In a browser slowed 20 times (`Emulation.setCPUThrottlingRate`)
  the old click selected Review 7 of 20 times, and after "Fit View" 20 of 20. At a
  factor of 6 it was 19 of 20 and 20 of 20; at full speed 20 of 20 both ways.
- **A second cause, also in the test:** with three profiles and three Electron
  suites on the host, 2 of 9 cases failed at the first action after the page load,
  a step before the graph. In one the page loaded modules from the development
  server for 13.8 s without drawing a frame, and the click on the project ran into
  the spec's 15 s action limit. In the other the ticket board's own code, loaded
  when the board first opens, took over 20 s from a server that had just started.
  Those two actions now have 30 s, the limit the suite gives its other waits.
- **Stress:** the whole file with `--repeat-each=10 --workers=1 --retries=0` on a
  `--headless --fixture` profile, next to Electron runs and two more profiles: 20 of
  20 passed at `91097a838`, 10 of each case (load average 60 to 122).

## Resolution (2026-12-31): the suite's module route made every load slow

- **Observed:** `mise run test:agent:browser:isolated` (three parts, one worker each) in
  the Test step of a review of `fba42df33`, load average about 160 on the 16-core host.
  No trace was kept: one was over the sanitizer's 64 MiB limit, which ended the cleanup.
  - `Graphs designer builds the design bake-off …` (1311): `[data-graph-designer]` was not
    visible 30 s after the click on "Graphs" (`graph-designer-editing.spec.ts:87`). The tab
    was open and its panel was empty: its code had not arrived.
  - `Graphs designer shows built-ins …`: no step failed. The last screenshot was written
    121 s after the start, and the case's 120 s limit had passed. The two loads before it
    took 68 s and 46 s of that.
- **Root cause:** in the suite. `fetchModulesOutsideChromium` answered each script and
  stylesheet with `route.fetch()`, a read of its body, and `route.fulfill()`. Playwright
  records a step for its API calls, with a stack trace, and searches the steps already
  recorded. Opening an environment loads about 1,100 modules and the designer about
  670 more, so the one test process was busy for 44 of the 49 s of a measured load.
- **Measured** on one profile, load average 160 to 210, from the click to a visible
  designer: 2.8 s when Chromium loads the modules itself, 11.7 to 16.0 s through the old
  route. A warmed-up Vite server made no difference (13.6 s cold, 12.0 s warm).
- **Not from this branch:** `main` at `e8955630f` failed the bake-off case with the same
  message at the same line, next to a run with the fix that passed it.
- **Fix:** the route fetches with the test process's own `fetch`, signed in with the
  context's cookie, and makes one Playwright call for each module. No host network change
  aborts that fetch either (2340). No wait or test limit was raised.
- **Reproduced:** yes, by load. With both versions running side by side at a load average
  of 180 to 240, `main` failed the bake-off case 1 of 2 times, and its first built-ins run
  took 111 s of the 120 s allowed. With the fix both cases passed, 2 of 2 each (bake-off
  135 and 105 s of its 300 s, built-ins 53 and 71 s).
- **Weaker evidence:** the 120 s limit was not passed again. The old route took 75 and
  90 s for that case at a load average near 180, the new one 53 and 71 s near 220.
- **The third case in this file** failed once with the old route, waiting 15 s for the
  first settings read after a reload. That reload also goes through the route; it is not
  shown separately that the fix settles it.

### The same run: two more cases, and two parts cut off

- **Two cases the result list did not name** also ran past their 120 s limit, for the
  same reason. Both parts they were in were stopped later, so only the log and the
  traces show them.
  - `host picker creates and browses folders … (narrow)` (`browser-gateway.spec.ts:190`):
    its trace holds 3,872 modules answered by the route, and three waits for a page to
    appear took 26.6, 24.6 and 22.7 s. Not the closed tools popover first recorded
    in [0224](../previews-annotations-and-gateway/0224-host-picker-narrow-tools-popover.md),
    but probably the slow start for which that case was reopened on 2026-12-31.
    See "Two cases this was thought to explain" below.
  - `account switching and errors rehydrate from the real backend`
    (`agent-accounts.spec.ts:146`): 2,914 modules, and 24.9 and 22.4 s for the first
    action after each load.
- **"Command timed out":** parts 1 and 3 reached their 25 minutes at case 30 of 60 and 62
  of 182, so the suite would have failed without the graph cases as well. In passing runs
  on this host part 1 took 612 to 924 s, past the half of the limit at which
  `BROWSER_SUITE_PARTS` asks for a new split. Part 2, which did finish, took 1,372 s
  against 590 s in the run of 2026-12-30 at `2deb85528`.
- **Fix:** `lazy-startup-dialogs` moved to the last part, `agent-accounts` and
  `file-save-conflicts` to the second. By the times of that passing run the parts come to
  712, 754 and 741 s. The limit for a part is now 40 minutes: at the slowdown seen here
  (2.3 times) even an evenly split part needs about 29. No case's own limit changed, and
  a silent run is still ended after five minutes in review validation.
- **Not shown:** the new split has not run yet, and how much the cheaper route saves over
  the whole suite was not measured.

### Two cases this was thought to explain

Another branch's run of the same suite on 2026-12-31, on a busy host at base
`e8955630f`, recorded two slow loads. That base has the old module route, so the
route is a likely cause of both. That is not proved: neither run kept a trace that
shows it. Both were repeated under load on 2027-01-01. Each had a fault in the app that
makes it fail, and neither slow load recurred; their own records have the details.

- [0224](../previews-annotations-and-gateway/0224-host-picker-narrow-tools-popover.md):
  the narrow host picker case could not click the drawer toggle within 15 s, because
  the app was still loading behind it.
- [10848](10848-file-save-conflicts-exceeds-test-budget.md): the file save conflict
  journey ran past its 120 s limit.

## Traces are kept (2027-01-01)

The trace deleted on 2026-12-31 was too large because Playwright records the body of every
module the suite's route serves. The sanitizer now leaves those bodies out, so a failing
run keeps its steps and requests. Measurements are in
[1311](1311-graph-designer-keyboard-undo-edge.md).
