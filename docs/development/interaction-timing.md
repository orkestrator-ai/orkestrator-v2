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
results, trusted input and deadlines, Event Timing delivery, terminal output,
user rows and authenticated reporter errors.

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
  waited behind other main-thread work therefore counts.
- **Result:** a mutation observer and animation-frame checks look for the
  visible result. A
  message-channel task after the frame verifies that the result still holds
  and records its timestamp. A result after the deadline is a timeout. The
  deadline starts at the input event's timestamp.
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
- "Rendered" means the result's element has a layout box and is visible. The
  terminal switches require a fixture marker in the active xterm.js rows.
  Opening a file waits for the editor's first line. Streaming typing samples
  enter the report only when visible assistant deltas bracket the batch and
  the fixture stream stays active.
- The Stop acknowledgement depends on the backend: the turn's `cancelling`
  phase can be short or skipped, in which case the Stop button disappearing
  is the first sign.
- Headless Chromium on one host; the figures vary with the host's load (both
  load averages are recorded).

## Baseline

These historical runs used the original measurement predicates. Rerun the
harness for a baseline with terminal markers, user-row matching and
renderer-confirmed streaming windows.

Taken on 2026-12-07 on `beelink2` (Linux x64, Intel Core Ultra 9 285H, 16
threads, 62 GiB; kernel 7.2.15), headless Chromium 159.0.8154.6, the
`dev:test` Vite renderer at 1440×900. The tree was `main` at `8c206a56f` plus
this harness, which changes no application code (the reports say
`dirty: true` for that reason). Figures are milliseconds from the input to
the frame that showed the result.

- Normal: `mise run timing:interactions`, 5 runs; load average 3.1 at the
  start and 4.5 at the end. No errors or timeouts; the agent streamed through
  the whole typing window in every run.
- Slow link: `mise run timing:interactions -- --slow-link --runs 3`; load
  average 3.0 and 2.9. No errors or timeouts.

Typed keys are 20 per run, so the repeat rows hold 95 (normal) and 57 (slow
link) samples; every other row holds one sample per run.

| Interaction | Use | Median | Worst | Slow-link median | Slow-link worst |
| --- | --- | ---: | ---: | ---: | ---: |
| Switch to another environment | first use | 62.5 | 78.5 | 439.9 | 441.4 |
| Switch back | first use | 186.3 | 198.1 | 131.5 | 183.9 |
| Switch tab within a pane | first use | 35.6 | 38.7 | 34.0 | 35.4 |
| Cmd+K palette | first use | 334.8 | 336.3 | 3,130.2 | 3,178.5 |
| Cmd+K palette | repeat | 55.0 | 67.9 | 58.5 | 62.6 |
| Settings | first use | 370.5 | 433.8 | 15,784.1 | 15,794.2 |
| Settings | repeat | 51.1 | 53.0 | 45.7 | 72.8 |
| New environment dialog | first use | 349.9 | 358.9 | 1,874.3 | 1,875.4 |
| Open the Coordinator | first use | 397.0 | 410.0 | 8,881.2 | 8,909.5 |
| Open the board | first use | 31.7 | 33.5 | 70.6 | 88.2 |
| Open the files panel | first use | 110.9 | 117.7 | 45.0 | 48.8 |
| Open a file from the tree | first use | 1,209.7 | 1,798.1 | 31,969.3 | 32,165.6 |
| Send prompt: row appears | first use | 34.9 | 36.5 | 32.6 | 34.8 |
| Send prompt: composer usable again | first use | 359.0 | 441.4 | 1,852.2 | 1,860.3 |
| Stop: first acknowledgement | first use | 133.8 | 135.1 | 4,033.1 | 4,311.5 |
| Type in the composer, idle | first use | 12.1 | 33.7 | 26.5 | 27.0 |
| Type in the composer, idle | repeat | 14.5 | 31.3 | 14.2 | 30.6 |
| Type in the composer beside a streaming turn | first use | 12.4 | 22.1 | 27.9 | 28.4 |
| Type in the composer beside a streaming turn | repeat | 14.0 | 34.1 | 14.3 | 45.3 |

What the baseline shows, for the items that depend on this one:

- A cold view costs about 330–400 ms on this host before any network delay
  (Cmd+K, Settings, New environment, Coordinator); its repeat costs about
  50 ms. On the slow link the cold opens rise to 2–16 s and the first file
  open to 32 s, while the repeats barely move, which points to the cost
  being code loading rather than rendering.
- "Switch back" (about 190 ms) is three times "Switch to another
  environment" (about 60 ms).
- After a send, the row appears in about 35 ms, but the composer takes about
  360 ms to become usable again, and about 1.9 s on the slow link, so it
  waits on requests rather than on rendering.
- Stop's first acknowledgement is about 135 ms (4 s on the slow link). The
  page changes nothing on its own when Stop is pressed (the composer awaits
  the stop request), so the first sign comes from the backend.
- Typing stays at about 14 ms per key, idle or beside a streaming turn, with
  a worst of 30–45 ms.
