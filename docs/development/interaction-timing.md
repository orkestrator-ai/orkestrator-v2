# Interaction timing harness

Status: Living — how to run `timing:interactions`, what it measures and what
it cannot. Built as item 2007 of the UI performance plan, retired on
2026-12-09 (`git show 57152c1e1:plans/ui-performance/2007-interaction-timing-harness.md`).

The harness gives a repeatable figure for how long the app takes to respond
to an input: the time from a click or key press to the frame that shows its
result. It drives the browser client in headless Chromium against a
disposable `dev:test --fixture` profile, performs a fixed list of
interactions several times, and reports the median and the worst for each,
labelled first use or repeat. It complements the other measurements:

- `apps/desktop/scripts/measure-launch.ts`: first window and mounted workspace.
- [`terminal-latency.md`](terminal-latency.md#in-a-real-browser): keydown to
  echo in a terminal.
- [`efficiency-harness.md`](efficiency-harness.md): request counts and bytes.

It is on demand only. It boots a whole profile and takes minutes, so it is
not part of `mise run test`, CI or review preparation
(`tests/unit/mise-tasks.test.ts` checks that). Nothing is billed: the agent
interactions use the profile's own Claude pointed at the loopback
`e2e/agent-testing/fake-anthropic-model.ts`.

## Running

```bash
# The full list, five fresh page loads
mise run timing:interactions

# The same through the slow-link profile (see below)
mise run timing:interactions -- --slow-link

# Fewer or more page loads (1 to 20)
mise run timing:interactions -- --runs 3

# The harness's own check: two interactions, one run, exits 0
mise run timing:interactions -- --self-test

# The environment-switch measurement (below) instead of the list
mise run timing:interactions -- --environment-switch --runs 3

# The same, adding first visits with an agent tab and a file tab focused
mise run timing:interactions -- --environment-switch --focused-tabs --slow-link --runs 3

# Either mode against a production renderer build instead of the dev server
mise run timing:interactions -- --environment-switch --production-renderer --runs 5

# Through test:logged, as validation records it
mise run test:logged -- --name interaction-timing -- mise run timing:interactions
```

On Linux, run it from a shell without a display (`env -u DISPLAY -u
WAYLAND_DISPLAY …`) or as an agent; the profile is always headless.

Each command:

1. starts a disposable profile, `qa-interaction-timing-<id>`, with
   `--fixture --headless --no-agent-credentials --no-host-seed
   --agent-platforms claude` and `ORKESTRATOR_HOST_REACHABILITY_CHECK=off`,
   adding `--production-renderer` when that option is given (the profile
   builds the renderer and serves the bundle with `vite preview`; see
   [agent-testing.md](agent-testing.md#a-production-renderer---production-renderer)).
   `--no-host-seed` means the profile downloads its Claude toolchain and reads
   nothing from the production data directory;
2. runs `e2e/agent-testing/interaction-timing.spec.ts` with
   `e2e/agent-testing/playwright.interaction-timing.config.ts`;
3. stops and resets the profile, whether the run passed or failed, through the
   same supervised lifecycle as the other one-shot suites
   (`apps/desktop/scripts/dev/isolated-browser.ts`). It signals only the
   process groups it started;
4. prints the table and the path of the JSON report.

The dedicated Playwright config also runs fixture regressions for transient
and one-frame results, trusted input and deadlines, Event Timing delivery,
terminal output, user rows and authenticated reporter errors. CI runs these
same synthetic fixtures in Chromium without starting a profile, through
`e2e/agent-testing/playwright.interaction-probe.config.ts`.

The command fails if a fixture regression fails, an interaction step fails,
or an interaction never shows its result in any run. The table counts
timeouts for interactions that succeed in at least one run.

## What it times

Each run is a fresh browser context, so its cache and module graph are empty
and a view's first open in it is a cold one. The run signs in with
`dev:login`, selects the `timing-local` environment and then performs, in
order:

| Interaction | Input | The result it waits for |
| --- | --- | --- |
| Switch to another environment | click `timing-other` in the sidebar | that environment's terminal marker rendered |
| Switch back | click `timing-local` | its terminal marker rendered |
| Switch tab within a pane | click the second terminal tab | the second terminal marker rendered in the active tab |
| Cmd+K palette (twice) | Ctrl+K (Cmd+K on macOS) | the palette's search box rendered |
| Settings (twice) | click Global settings | the settings dialog's section navigation rendered |
| New environment dialog | click New environment on the project | the Create Ork (environment) dialog |
| Open the Coordinator | click the project row | the loaded Coordinator panel (`data-agent-scope`) |
| Open the board | click the Kanban tab | the board's Backlog column |
| Open the files panel | click Show file panel | the panel's All files tab |
| Open a file from the tree | click `server.ts` | a line of the Monaco editor rendered |
| Send prompt: row appears | Enter in the composer | the matching user-authored row in the transcript |
| Send prompt: composer usable again | the same Enter | the composer editable and empty |
| Stop: first acknowledgement | click Stop | "Stopping…" or the Stop button gone, whichever shows first |
| Type in the composer, idle | 20 key presses, each timed | the composer ending with the typed text |
| Type in the composer beside a streaming turn | the same, while the agent streams a 600-delta answer | the same |

The Cmd+K palette and Settings are opened twice per run, so their rows show a
first use and a repeat. Every other interaction happens once per page load
and is a first use; the typed keys after the first are repeats. Before each
interaction the harness waits for two frames and an idle period, so one
interaction's tail does not count toward the next.

The fixture setup is the harness's own: it creates two local environments in
the fixture project (`timing-local`, with two terminal tabs beside a Claude
tab, and `timing-other`), writes the loopback model's `settings.json` into the
profile's isolated Claude home, and warms the agent with one prompt before
the first run.

## How it measures

An init script (`e2e/agent-testing/interaction-timing-probe.ts`) is installed
in each page; nothing is added to the application.

- **Start:** the `timeStamp` of the trusted `pointerdown` or `keydown` that
  starts the interaction (a chord's modifier is skipped). Time the event
  waited behind other main-thread work therefore counts. If any result is
  already visible when the trusted input arrives, the sample is rejected.
- **Result:** a mutation observer and animation-frame checks look for the
  visible result, including changes made by application callbacks in the
  same frame. A message-channel task after the frame verifies that the
  result still holds and records its timestamp. If the next frame starts
  first, the probe uses the last visible observation from the completed
  frame. A result after the deadline is a timeout. The deadline starts
  at the input event's timestamp.
- **Event Timing:** alongside, the report keeps each input's Event Timing
  duration (input to the first paint after its handlers) and input delay.
  Chromium reports an entry only for events of 16 ms and longer, rounded to
  8 ms, so many are `null`. The probe allows up to 64 ms for late delivery
  without extending the measured duration. For a view that renders synchronously the duration
  is the result; for a lazy one it is the loading state's paint, which is why
  the mutation timing is the primary figure.
- **Long tasks:** a separate observer counts main-thread long tasks and sums
  their durations during each beside-a-stream typing batch, from before the
  composer click through the last measured key. The batch still has to pass
  the visible-stream checks to enter the report.

`e2e/agent-testing/interaction-timing-reducer.ts` groups the samples by
interaction and use and reports the median (the mean of the middle pair for
an even count) and the worst. Its unit test runs in the default suite.

### Slow-link mode

`--slow-link` applies Chromium's network emulation
(`Network.emulateNetworkConditions`) to the measured page once the app has
loaded: **150 ms latency, 1.6 Mbit/s down, 750 kbit/s up**. The figures are in
the report's `slowLink` field. The first page load is not throttled, so a run
measures interactions rather than launch; cold chunks and command requests
pay the throttle. The result deadline rises from 30 s to 120 s.

Pages load modules through Chromium's own network stack rather than the
browser suite's out-of-Chromium module route (`browser-test.ts`), which would
hide cold-chunk cost and bypass the throttle. A host interface change can
abort a Chromium load on Linux (flake 2340): the sign-in is retried, and a
lost chunk shows as a failed or timed-out interaction.

## Environment-switch mode

`--environment-switch` replaces the interaction list with the measurement
ui-performance item 3001 (environment keep-alive) needed
(`e2e/agent-testing/environment-switch-timing.ts`). It creates three local
environments, `switch-a`, `switch-b` and `switch-c`, each with two
terminal tabs, two Claude tabs and a `server.ts` file tab in three panes. The
first terminal of each prints a marker and 120 numbered fill lines. Each run
is a fresh page load that:

1. opens `switch-a`, scrolls its first terminal into the middle of the fill
   lines and reads the heap (one environment visited);
2. switches to `switch-b` (heap: two visited), back to `switch-a`, to
   `switch-c` (heap: three visited) and back to `switch-a`;
3. clicks the second Claude tab in the loaded `switch-a` pane for the first
   time in that page, and measures its editable composer and first visible
   seeded transcript row separately from the sidebar switch. Setup seeds
   the transcript with a fake-model turn in a separate browser context.

The first visit to `switch-b` also measures a cold agent tab. Setup gives
its first Claude tab a completed loopback turn and restores the saved
session ID in the layout. Before each timed click the harness stops B's
local Claude bridge and verifies it is down. The terminal has focus, so
the visible chat pane has to load its own rows. The backend stays up and
can answer from its in-memory view or persisted display tail.

The three **Cold agent visit** samples time the first visible saved user row,
the editable composer and the same row while it is still the read-only
preview (its content inert) from the sidebar click. They are separate from
the five parts used for last paint. Editing is possible while a send is
still held. The provisional-row milestone is required: with B's bridge
stopped, adoption has to start it again, so a run whose saved row appears
only after adoption never matches it and fails. Compare the row time with the
first completed `adopt_native_agent_session` for `switch-b-a1` in the request
waterfall to see by how much history led adoption. After the switch settles,
the harness checks for one copy of the saved prompt and no inert row content.

With `--focused-tabs` (to-do 8373 task 1) two more environments of the same
shape take part: `switch-d`, whose saved focus (the layout's `activePaneId`)
is its first Claude tab, and `switch-e`, whose saved focus is its file tab.
`switch-a`, `switch-b` and `switch-c` focus their first terminal. Each run then
continues with `switch-d`, back to `switch-a`, `switch-e` and back to
`switch-a`, before the second-Claude-tab click, so a first visit with each kind
of focused tab is measured on the same page, link and attribution. Their
first-visit rows are named "agent tab focused" and "file tab focused"; their
returns count with the other returns, and the heap is read with up to five
environments visited. Without the flag the run is unchanged.

Before timing, the control page sends 51 turns to D's first Claude tab.
Each turn has a unique marker and 46 deterministic base64 strings, which
the loopback model echoes. This keeps the payload reproducible and prevents
compression from collapsing 100 identical rows. Setup checks that a normal
snapshot actually returns 100 messages. Each fresh page times the first
rendered message containing the fixture marker in D's panel (`firstRowMs`)
alongside the five existing milestones. This separate sample leaves the
composer and last-paint series comparable. The report table pairs it with
the encoded size of the whole `open_environment` response. Check the
waterfall for additional transcript reads and the projection trace for
which response supplied the rows.

For every switch it records:

- the time from the click to the frame that showed each part of the incoming
  environment: the sidebar row's highlight (`aria-current`), the first
  terminal's tab in the tab bar, the first terminal's rows, the first Claude
  tab's composer and the file tab's first editor line. **Last paint** is the
  latest of the five;
- **reads**: read invokes classified by the protocol's node command classifier.
  Other invokes and event-stream opens have separate counts. A breakdown by
  command covers all gateway requests from the click until 1.5 s of quiet
  (10 s at most);
- on a switch back to `switch-a`, whether the first terminal still shows the
  fill lines it was left on (**scroll kept**);
- on a switch to an unvisited environment (a first visit), the **request
  waterfall** (`e2e/agent-testing/request-waterfall.ts`, ui-performance
  3004 PL-5): each gateway request's start and finish relative to the click,
  with the fixture tab its arguments name (or a session id an earlier answer
  for that tab returned). `open_environment` is attributed to the tab the
  fixture saves as focused only when `open_environment` seeds that kind of
  tab (`SEEDED_FOCUS_KINDS`: a terminal or a resident agent session); otherwise it is no tab's. A
  file tab's reads name no tab, so the file read is attributed by the fixture
  file and the environment's worktree, and the draft read by its draft key. Chromium's request timestamps and the
  trusted input event are aligned to the browser's epoch timeline. The
  waterfall reports the encoded transfer size for completed requests. A
  request is one round trip deeper than the deepest request that had
  finished before it started, and each pane records the
  deepest chain finished by its paint, overall and ending in a request
  attributed to the tab. Earlier requests in that chain may belong to another
  tab or have no tab attribution. The timing depth is an upper bound on data
  dependency. The diagnostic trace keeps the commands and subjects of every
  link. The **by saved focus** table reports the focused tab's median paint and
  both median timing depths. A request's finish is Chromium's
  `Network.loadingFinished`, which fires after the last body byte, so a pane
  can paint from an answer a few milliseconds before that answer counts as
  finished. Its chain then stops
  one link short and names whichever request ended just before. The table
  prints one row per first visit and pane;
- for the agent-focused first visit, a renderer trace records the layout
  response used for hydration (prefetch or direct), successful ensure/adopt
  responses, the accepted state read, the authoritative connection commit and
  what the connection was in the composer's first frame (`composerFrame`).
  Saved rows can bring the composer up before the state read lands
  ([either order is intended](../architecture/native-transcripts.md#the-composer-before-the-connection)),
  so the harness waits for the connection before it reads the trace. The wait
  starts after the requests above are read, so it adds nothing to their
  counts or the waterfall, and it ends at the switch's own time limit, counted
  from the click. A connection after that limit does not count. If a cached
  projection lets the state read run beside adoption, the trace links the read to the response that supplied
  that projection's session identity. The report counts dependent request
  waves only when the trace links them. When the state comes from
  `open_environment`, the seed starts alongside layout hydration. The tab
  still waits for ensure or adoption before using it. The trace counts the
  layout and establishment chain once, with no extra wave for the parallel seed. A layout reply already available at
  input contributes zero wait. Times are relative to the same input event.
  The probe records transition names and timestamps for one fixture tab.
  `agentPaintFaults` names what is wrong with a trace: a connection that does
  not follow in time, or that fails between the composer and the connection
  even if it recovers, a composer on a failed connection (an error surface has
  a textbox too), or one that leads the connection with no saved conversation
  accepted;
- on a first visit, whether the first terminal ends up showing its last fill
  lines once each, in order (**terminal content consistent**): what a full
  state snapshot paints, so a seeded paint followed by its delta must paint
  the same.

Heap is `Runtime.getHeapUsage` after `HeapProfiler.collectGarbage`, with the
DOM node and listener counts from `Performance.getMetrics`. Each reading
also records a separate main document tree count (`mainDocumentDomNodes`),
which excludes shadow trees and iframe documents. Chromium's `Nodes` can
include connected nodes outside that tree as well as retained detached nodes.
Use heap snapshot retainers to identify detached nodes. The harness saves
terminal screenshots through the first complete run. It captures
`switch-a` before leaving and after each return, plus the focused terminal
of each first visit, beside the report as `<report>-frames/`. The fixture
shell prompt is set to `$ ` so the screenshots omit user and host names.

After the runs, one more page load follows the inactive-environment path
from `AGENTS.md`: it starts 12 numbered terminal lines (after a two-second
sleep) and a 40-delta agent answer in `switch-a`, switches to `switch-b`
until both finish, returns, and then reloads. The report says whether the
terminal lines and agent steps were present once each and in order, before
and after the reload. On reload the harness returns an unknown-command error
for the seed read to exercise the older-node fallback. The command fails after saving the report if any of
these four checks fail, if a cold visit or first-chat milestone is missing, if either
the return switches have no complete paint sample,
if any first visit has a missing paint milestone or incomplete terminal content,
or if a complete sample shows the sidebar highlight or tab bar arriving
with or after a pane body.

With `--focused-tabs`, two further page loads open `switch-d` with its
session-state reads held in the browser, so the composer leads the connection
every time. One types a draft, the other also presses Enter. The report's
`earlyComposer` says for each whether the composer took the text, whether the
text stayed there and nothing reached the model until the read was released,
and whether the message then arrived exactly once: one model call, watched for
two seconds after the turn ends in case a duplicate was queued behind it, and
one transcript row. The command fails unless all of them hold.

Use `mise run test:agent:environment-switch` for a single-run validation of
paint order, restored focus, five heap readings and the inactive path with a
credential-free loopback model. The task enables `--focused-tabs` and checks
that the renderer focuses D's first agent tab and E's file tab on their
first visits, checks that D paints a populated row, verifies the state response
behind D's connection and checks that text typed or sent before that connection
is not lost.
The review scheduler lists this command for changes to the switch surfaces
and the timing harness.

### Cold visit comparison

On 2026-12-19, `mise run test:agent:environment-switch` ran on the same
Apple M5 Pro Mac with the Vite renderer, headless Chromium 159.0.8154.6
at 1440×900 and no link throttling. All three runs used
the populated B fixture above, based on `e451e8e1e`. Times are milliseconds
from the click. Report IDs are the suffixes under `output/interaction-timing/`.

| Renderer | Report | First saved row | First adoption response | Editable composer |
| --- | --- | ---: | ---: | ---: |
| Before | `008f68f7` | 518.1 | 459.9 | 234.6 |
| With preview, visual check | `7cce1e04` | 286.7 | 447.3 | 226.5 |
| With preview, final run | `28bd7801` | 416.4 | 576.5 | 319.9 |

The first row moved from 58 ms after the first adoption response to
about 160 ms before it in both preview runs. The first two runs also
captured the pane for visual inspection. Each row is a single sample.
The comparison shows the order of events on a stopped bridge with a
running backend. It does not isolate SQLite read time or measure a change
in bridge startup.

## The report

`output/interaction-timing/<time>-<mode>-<id>.json` (git-ignored) holds:

- `commit` and `dirty` (whether uncommitted tracked changes were measured;
  never which);
- `host`: host name, platform, kernel release, architecture, CPU count and
  model, memory, and the load average at the start and end;
- `browser` (Chromium's version, headless), `viewport` (1440×900), `renderer`
  (the `dev:test` Vite server's unbundled modules, or the production bundle
  with `--production-renderer`);
- `profile`: the profile's name and its `dev:test` flags;
- `runs`, `mode` (`normal`, `slow-link`, `self-test`, `environment-switch` or
  `environment-switch-slow-link`), `focusedTabs` (environment-switch mode
  only) and `slowLink`;
- `rows`: the table's figures; `samples`: every timed interaction (name, run,
  occurrence, milliseconds); `eventTiming`: Event Timing per sample;
- `streamCoveredTyping`: per run, whether the agent was still streaming for
  the whole beside-a-stream typing window;
- `streamTypingLongTasks`: per run, the long-task count and total duration in
  milliseconds for a confirmed streaming typing batch, or `null` when no
  such batch was measured;
- `environmentSwitch` (environment-switch mode only): the per-switch
  measurements (with each first visit's `waterfall`, which names its
  `focus` and `focusedTabId`, and `terminalContentConsistent`), their
  summary, `focusedFirstVisits` (the by-saved-focus table), the heap readings by
  environments visited, the inactive-path result and, with `--focused-tabs`,
  `earlyComposer`;
- `errors`: interaction names and error classes only;
- `table`: the printed table.

It contains no prompts, terminal contents, file contents or tokens. Prompts
are fixed marker strings held in memory, conditions are selectors, and error
messages are reduced to their class because a Playwright message can quote
page markup. The Playwright reporter emits only status and counts. Its artifacts go to
`output/agent-testing/<profile>/interaction-timing/` with traces, videos and
screenshots off, and pass through the artifact sanitizer.

## Limitations

- By default the renderer is the `dev:test` Vite dev server, which serves
  unbundled modules with development React. A first use loads many small
  modules rather than a production chunk, so cold figures (and slow-link
  cold figures above all) are larger than a packaged build's, and renders
  are slower: a switch back to an environment measured 362 ms there and
  138 ms with `--production-renderer` (ui-performance 3001). Compare runs on
  the same renderer only, and use `--production-renderer` for figures that
  stand for a packaged build.
- "Rendered" means the result's element has a layout box and is visible.
  Fully transparent elements and elements under fully transparent ancestors
  do not qualify. Terminal switches require a fixture marker in the active
  xterm.js rows.
  Opening a file waits for the editor's first line. Streaming typing samples
  enter the report only when visible assistant deltas bracket the batch and
  the fixture stream stays active.
- The Stop acknowledgement depends on the backend: the turn's `cancelling`
  phase can be short or skipped, in which case the Stop button disappearing
  is the first sign.
- Headless Chromium on one host; the figures vary with the host's load (both
  load averages are recorded).

## Baseline

Taken on 2026-12-07 on Linux host B (x64, 16 cores, Intel Core Ultra
9 285H, 16 threads, 62 GiB; kernel 7.2.15), headless Chromium 159.0.8154.6, the
`dev:test` Vite renderer at 1440×900. Both reports used a clean checkout of
`4cff61e64`, with same-frame result confirmation and opacity-aware visibility.
The application code measured is `main` at `8c206a56f`. Figures are milliseconds
from the input to the frame that showed the result.

- Normal: `mise run timing:interactions`, 5 runs
  (`2026-12-07T22-28-14-819Z-normal-b53ccdaf.json`). The one-minute load
  average was 5.25 at the start and 5.07 at the end.
- Slow link: `mise run timing:interactions -- --slow-link --runs 3`
  (`2026-12-07T22-30-19-608Z-slow-link-01d5e47c.json`). The one-minute load
  average was 4.18 at the start and 3.03 at the end.

Both runs finished without errors or timeouts. The agent streamed through
every streaming-typing batch. Each run sends 20 keys per typing batch, so
the repeat typing rows aggregate 95 normal and 57 slow-link samples. Every
other row has one sample per run.

| Interaction | Use | Median | Worst | Slow-link median | Slow-link worst |
| --- | --- | ---: | ---: | ---: | ---: |
| Switch to another environment | first use | 187.5 | 187.8 | 1,118.5 | 1,185.0 |
| Switch back | first use | 191.9 | 199.2 | 2,037.7 | 2,069.6 |
| Switch tab within a pane | first use | 38.6 | 42.4 | 112.5 | 115.3 |
| Cmd+K palette | first use | 338.9 | 350.9 | 1,747.9 | 1,847.2 |
| Cmd+K palette | repeat | 48.4 | 71.3 | 69.3 | 73.7 |
| Settings | first use | 367.3 | 457.6 | 15,842.1 | 15,889.2 |
| Settings | repeat | 37.3 | 61.5 | 51.6 | 51.9 |
| New environment dialog | first use | 358.3 | 370.4 | 1,837.4 | 1,917.6 |
| Open the Coordinator | first use | 450.9 | 456.2 | 8,865.8 | 8,881.7 |
| Open the board | first use | 34.1 | 93.3 | 70.3 | 96.4 |
| Open the files panel | first use | 48.6 | 50.6 | 57.1 | 58.4 |
| Open a file from the tree | first use | 1,234.6 | 1,716.9 | 32,029.7 | 32,061.1 |
| Send prompt: row appears | first use | 63.3 | 67.2 | 49.4 | 60.4 |
| Send prompt: composer usable again | first use | 338.9 | 343.9 | 1,826.4 | 1,856.5 |
| Stop: first acknowledgement | first use | 149.1 | 189.5 | 4,129.1 | 4,151.4 |
| Type in the composer, idle | first use | 11.3 | 28.4 | 26.0 | 27.4 |
| Type in the composer, idle | repeat | 15.4 | 45.9 | 15.7 | 83.0 |
| Type in the composer beside a streaming turn | first use | 25.6 | 31.3 | 11.3 | 23.7 |
| Type in the composer beside a streaming turn | repeat | 16.2 | 36.7 | 16.5 | 87.6 |

What the baseline shows, for the items that depend on this one:

- The first Cmd+K, Settings, New environment and Coordinator opens take
  340–450 ms in normal mode and 1.7–15.8 s on the slow link. Repeat Cmd+K
  and Settings opens stay under 70 ms at the median in both modes.
- Environment switches take about 190 ms until the active terminal shows
  its fixture output. Tab switches take about 39 ms. On the slow link,
  environment switches take 1.1–2.0 s and a tab switch takes about 113 ms.
- The submitted row appears in about 50–63 ms in both modes. The composer
  becomes usable again in about 339 ms in normal mode and 1.8 s on the slow
  link. Stop is acknowledged in about 149 ms and 4.1 s, respectively.
- Repeat typing takes 15–17 ms per key at the median in both modes. The
  worst slow-link samples are 83 ms when idle and 88 ms during streaming.
