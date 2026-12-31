# The environment-switch timing run rejects a composer that leads the agent's connection

- **ID:** 10847
- **Status:** resolved
- **Test:** `interaction-timing.spec.ts >> environment switch timing`
- **File:** `e2e/agent-testing/interaction-timing.spec.ts` (the assertion "run
  1: focused agent paint dependencies"), with `agentPaintDependencies` in
  `e2e/agent-testing/environment-switch-timing.ts`

## Observation (2026-12-31)

- **Base:** `e8955630f`, on a branch that changed one unit test and
  documentation (pull request #3135, commit `204ab3c96`).
- **Host:** macOS, headless Chromium, one-minute load average 12.7 at the
  start and 17.6 at the end.
- **Command:** `mise run test:agent:environment-switch` (one run, one
  Playwright worker, a fresh isolated profile), in a pipeline's Test step.
- **Symptom:** 11 passed, 1 failed, 1 skipped. On the first visit to
  `switch-d` the composer painted at 262 ms and the connection was committed at
  307 ms, so `connectedAt` and `state` were null. Not rerun at the time.

The merge check of pull request #3126 also reported this suite as failed, on
Linux. That is unrelated: Electron exited with code 127 because
`libgtk-3.so.0` was missing, and no test ran.

## How often, and since when

Measured on 2026-12-31 on macOS (Apple silicon, 18 cores, one-minute load
average 14 to 44) with unchanged code, both commits side by side: five runs of
the suite each, then one `mise run timing:interactions -- --environment-switch
--focused-tabs --runs 10` each.

| Commit | Suite runs passed | First visits to `switch-d` | Composer first |
| --- | ---: | ---: | ---: |
| `8997172a5` (before #3126) | 4 of 5 | 15 | 1 (by 91 ms) |
| `e8955630f` (#3126) | 5 of 5 | 15 | 0 |

It is intermittent, and #3126 did not introduce it: the failure measured here is
on the commit before it. #3126 changes how a Multi Review tab closes and nothing
on the path that opens an agent tab.

In both failures the trace shows the same order: `ensure`, then the
**transcript** read accepted, then the composer, then the state read and the
connection. In every passing visit the state read or the `open_environment`
seed, which carries both parts, was accepted first.

## Resolution (2026-12-31)

- **Root cause:** a test fault. A cold tab reads its transcript and its session
  state in separate parallel requests, on purpose, and saved rows end the
  connecting screen. When the transcript answers first, the composer is up
  before the state read reports the connection. The assertion required the
  other order. That order was certain when it was written (#2764, 2026-12-11):
  `switch-d` had no messages, and an empty tab keeps the connecting screen until
  it is connected. #2909 (2026-12-19) gave `switch-d` 51 turns, which made the
  order a race.
- **Why the app is right:** nothing typed or sent early is lost. Only the state
  read authorises a send. Until then a send is held with a notice and the text
  stays in the composer
  ([native-transcripts.md](../../../architecture/native-transcripts.md#the-composer-before-the-connection)).
- **Fix:** the trace records which of the two came first. The harness waits for
  the connection, within the switch's existing time limit from the click, and
  `agentPaintFaults` accepts either order. It still fails when the connection
  does not follow in time or fails before it follows, when the state read or
  the ensure or adopt behind it is missing, when the composer painted on a
  failed connection, and when it led the connection with no saved conversation
  accepted. The suite also gained two page
  loads that hold the state read and type, or type and send, before the
  connection. No assertion was dropped and no startup budget changed.
- **Reproduced:** yes — with `switch-d`'s state reads delayed by 500 ms in the
  browser and its seed refused, the suite at `e8955630f` failed on this
  assertion and the fixed suite passed. With the state reads never answered, the
  fixed suite failed: the agent never connected. `agentPaintFaults` run over the
  traces of both real failures reports no fault.
- **Stress:** `mise run test:agent:environment-switch` passed 10 of 10 (up to
  two at a time, one-minute load average 15 to 75), and
  `mise run timing:interactions -- --environment-switch --focused-tabs --runs 6`
  passed once. In two of those 16 first visits the composer led the connection,
  by 76 and 78 ms, which the old assertion rejects. Both early-composer page
  loads passed in all 11 invocations. These runs came before the review of the
  fix, which made the check stricter: the time limit runs from the click, a
  connection that fails and recovers is a fault, and an early message must make
  exactly one model call.
- **Not covered:** Linux, a slow link, and providers other than Claude. The
  order was not seen in eight visits of the production renderer at `e8955630f`,
  which is too few to rule it out there.
