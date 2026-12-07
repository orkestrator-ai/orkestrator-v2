# Interaction timing harness

Status: Living — how to run `timing:interactions`, what it measures and what
it cannot. Built as item 2007 of
[`plans/ui-performance/`](../../plans/ui-performance/2007-interaction-timing-harness.md).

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

# Through test:logged, as validation records it
mise run test:logged -- --name interaction-timing -- mise run timing:interactions
```

On Linux, run it from a shell without a display (`env -u DISPLAY -u
WAYLAND_DISPLAY …`) or as an agent; the profile is always headless.

Each command:

1. starts a disposable profile, `qa-interaction-timing-<id>`, with
   `--fixture --headless --no-agent-credentials --no-host-seed
   --agent-platforms claude` and `ORKESTRATOR_HOST_REACHABILITY_CHECK=off`.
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
  result still holds and records its timestamp. A result after the deadline
  is a timeout. The deadline starts at the input event's timestamp.
- **Event Timing:** alongside, the report keeps each input's Event Timing
  duration (input to the first paint after its handlers) and input delay.
  Chromium reports an entry only for events of 16 ms and longer, rounded to
  8 ms, so many are `null`. The probe allows up to 64 ms for late delivery
  without extending the measured duration. For a view that renders synchronously the duration
  is the result; for a lazy one it is the loading state's paint, which is why
  the mutation timing is the primary figure.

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

## The report

`output/interaction-timing/<time>-<mode>-<id>.json` (git-ignored) holds:

- `commit` and `dirty` (whether uncommitted tracked changes were measured;
  never which);
- `host`: host name, platform, kernel release, architecture, CPU count and
  model, memory, and the load average at the start and end;
- `browser` (Chromium's version, headless), `viewport` (1440×900), `renderer`
  (the `dev:test` Vite server's unbundled modules);
- `profile`: the profile's name and its `dev:test` flags;
- `runs`, `mode` (`normal`, `slow-link` or `self-test`) and `slowLink`;
- `rows`: the table's figures; `samples`: every timed interaction (name, run,
  occurrence, milliseconds); `eventTiming`: Event Timing per sample;
- `streamCoveredTyping`: per run, whether the agent was still streaming for
  the whole beside-a-stream typing window;
- `errors`: interaction names and error classes only;
- `table`: the printed table.

It contains no prompts, terminal contents, file contents or tokens. Prompts
are fixed marker strings held in memory, conditions are selectors, and error
messages are reduced to their class because a Playwright message can quote
page markup. The Playwright reporter emits only status and counts. Its artifacts go to
`output/agent-testing/<profile>/interaction-timing/` with traces, videos and
screenshots off, and pass through the artifact sanitizer.

## Limitations

- The renderer is the `dev:test` Vite dev server, which serves unbundled
  modules. A first use loads many small modules rather than a production
  chunk, so cold figures (and slow-link cold figures above all) are larger
  than a packaged build's. Compare runs with each other, not with production.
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

Taken on 2026-12-07 on `beelink2` (Linux x64, Intel Core Ultra 9 285H, 16
threads, 62 GiB; kernel 7.2.15), headless Chromium 159.0.8154.6, the
`dev:test` Vite renderer at 1440×900. The tree was this branch at
`4b1041f87`, the harness with its terminal markers, user-row matching and
renderer-confirmed streaming windows, with no uncommitted changes (both
reports say `dirty: false`). The harness changes no application code, so the
application measured is `main` at `8c206a56f`. Figures are milliseconds from
the input to the frame that showed the result.

- Normal: `mise run timing:interactions`, 5 runs
  (`2026-12-07T22-05-30-980Z-normal-01172388.json`); load average 0.8 at the
  start and 1.6 at the end. No errors or timeouts; the agent streamed through
  the whole typing window in every run.
- Slow link: `mise run timing:interactions -- --slow-link --runs 3`
  (`2026-12-07T22-07-18-596Z-slow-link-398e24b7.json`); load average 2.2 and
  0.9. No errors or timeouts; the agent streamed through the whole typing
  window in every run.

Typed keys are 20 per run, so the repeat rows hold 95 (normal) and 57 (slow
link) samples; every other row holds one sample per run.

| Interaction | Use | Median | Worst | Slow-link median | Slow-link worst |
| --- | --- | ---: | ---: | ---: | ---: |
| Switch to another environment | first use | 198.6 | 200.0 | 1,130.1 | 1,214.7 |
| Switch back | first use | 183.3 | 185.5 | 2,049.6 | 2,127.3 |
| Switch tab within a pane | first use | 35.0 | 46.1 | 102.5 | 104.0 |
| Cmd+K palette | first use | 344.2 | 350.2 | 1,798.2 | 1,819.3 |
| Cmd+K palette | repeat | 57.4 | 70.5 | 56.3 | 56.5 |
| Settings | first use | 375.7 | 421.4 | 15,880.7 | 15,934.1 |
| Settings | repeat | 26.0 | 38.0 | 46.4 | 46.5 |
| New environment dialog | first use | 355.1 | 389.0 | 1,853.0 | 1,856.7 |
| Open the Coordinator | first use | 452.4 | 457.0 | 8,937.9 | 9,029.1 |
| Open the board | first use | 42.1 | 62.3 | 70.4 | 87.9 |
| Open the files panel | first use | 41.9 | 48.8 | 44.9 | 45.6 |
| Open a file from the tree | first use | 1,221.7 | 1,823.3 | 31,770.3 | 32,035.2 |
| Send prompt: row appears | first use | 37.5 | 44.7 | 35.3 | 41.2 |
| Send prompt: composer usable again | first use | 317.3 | 353.7 | 1,791.7 | 1,824.8 |
| Stop: first acknowledgement | first use | 133.7 | 136.1 | 4,131.9 | 4,255.4 |
| Type in the composer, idle | first use | 9.7 | 11.2 | 11.5 | 26.6 |
| Type in the composer, idle | repeat | 14.9 | 47.2 | 15.6 | 30.6 |
| Type in the composer beside a streaming turn | first use | 12.5 | 26.9 | 18.1 | 25.9 |
| Type in the composer beside a streaming turn | repeat | 23.5 | 39.1 | 19.2 | 35.4 |

What the baseline shows, for the items that depend on this one:

- A cold view costs about 340–450 ms on this host before any network delay
  (Cmd+K, Settings, New environment, Coordinator); its repeat costs 25–60 ms.
  On the slow link the cold opens rise to 2–16 s and the first file open to
  32 s, while the repeats barely move, which points to the cost being code
  loading rather than rendering.
- An environment switch takes about 190 ms either way until the other
  environment's terminal shows its content, against 35 ms for a tab switch
  inside a pane. On the slow link the switches take 1–2 s and the tab switch
  about 100 ms, so a switch waits on requests.
- After a send, the row appears in about 35 ms, but the composer takes about
  320 ms to become usable again, and about 1.8 s on the slow link, so it
  waits on requests rather than on rendering.
- Stop's first acknowledgement is about 135 ms (4 s on the slow link). The
  page changes nothing on its own when Stop is pressed (the composer awaits
  the stop request), so the first sign comes from the backend.
- Typing takes about 15 ms per key when idle and about 20–25 ms beside a
  streaming turn, with a worst of 35–47 ms.
