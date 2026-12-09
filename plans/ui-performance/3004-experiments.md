---
id: 3004
title: "Experiments: WebGL terminal, decode skipping, one open-environment read"
phase: 3
plan: "IN-3, PL-4, PL-5"
status: done
depends_on: [1004, 2004, 2007]
blocked_by: ""
owner: "build pipeline (ui-performance 3004)"
branch: "slow-link-performance-5e5b6479d97f-r1"
pr: "#2717 (IN-3, PL-4, PL-5 measurement and design); this branch's PR (PL-5 build)"
updated: 2026-12-09
---

# 3004 · Experiments: WebGL terminal, decode skipping, one open-environment read

- **Report:** [IN. Typing, resizing and streaming](../../docs/reports/2026-12-07-ui-responsiveness.md#in-typing-resizing-and-streaming) (IN-3), [PL. Data sent from the backend](../../docs/reports/2026-12-07-ui-responsiveness.md#pl-data-sent-from-the-backend) (PL-4, PL-5)
- **Depends on:** [1004](1004-terminal-drag-find-and-paint.md), [2004](2004-first-visit-reads.md) (shared files), [2007](2007-interaction-timing-harness.md) (the measurement)
- **Blocks:** [3005](3005-open-environment-agent-and-file-seeds.md)
- **Parallel with:** 3001, 3002, 3003, except that 3001 and this item both edit the terminal files
- **Size:** S, S and L: three independent experiments
- **Area:** `apps/web/src/lib/terminal-xterm.ts`; `packages/protocol/src/contract`; `apps/backend/src/core/commands/registry-native.ts` and the environment-open reads

## Goal

Three ideas whose gain the report could not estimate from code. Each is
measured, and kept only if the figure justifies it. An experiment that shows
no gain is closed with its figure, and that is a complete outcome. The three
are independent: if one needs a pull request of its own, give it a new ID in
this phase.

## Findings covered

| ID | What | Where | Evidence | Payoff |
| --- | --- | --- | --- | --- |
| IN-3 | xterm loads only the fit, serialize and web-links add-ons, so it uses its default DOM renderer. | `apps/web/src/lib/terminal-xterm.ts:104-110`; `apps/web/package.json:50-53`; `docs/development/terminal-latency.md:180-186` | re-checked | Unknown until measured |
| PL-4 | Every command result is decoded against its schema unless the command is marked a hot path, and hot-path decoding is skipped only outside development and tests. Eleven commands are hot paths, all terminal and tmux. The file tree, the pipeline list and the environment list are validated on every read. Batches are also re-stringified to check their size. | `packages/protocol/src/contract/client.ts:416-423`; `packages/protocol/src/contract/command.ts:279-285`; `apps/web/src/lib/node-scope/domains/domain-api.ts:59-66`; `apps/web/src/lib/backend/projects-environments.ts:114-119` | re-checked (the decode and the gate); traced (the count and the size check) | Unknown until measured |
| PL-5 | Opening an environment reads the layout, then the pane dependencies, then each tab's transcript and state. The backend rejects any live window other than 100 messages and 512 KiB, so the first transcript read is always the full window. | `apps/backend/src/core/commands/registry-native.ts:70-76`; `apps/web/src/hooks/useNativeAgentSession.ts:2076-2083`; `packages/protocol/src/native-agent.ts:3090-3093`; item 2004's NV-3 citations | re-checked (the window check); traced (the rest) | Medium, after 2004 |

## Work

- [x] Re-open each cited site on the current tree and record drift in Notes.

### IN-3, the WebGL renderer

- [x] Look up the current documentation of `@xterm/addon-webgl` for the xterm version in `apps/web/package.json`.
- [x] Record a baseline with the terminal-latency browser harness (idle, busy, and agent visible) and with item 2007's splitter-drag interaction.
- [x] Behind a development flag, load the add-on for the visible terminal only, with a fallback to the DOM renderer on context loss and when a context cannot be created. Dispose it when the terminal is hidden.
- [x] Measure again. Record the figures, the number of contexts in use with several terminals visible, and whether hidden-terminal writes still work.
- [x] Keep it only if echo latency or drag smoothness improves by a margin the maintainer accepts; otherwise remove the flag and the dependency and record why.

### PL-4, schema decoding of large lists

- [x] Time `decodeCommandResult` in a production build for the three largest list reads (file tree at its 5,000-node cap, a pipeline list for a project with several completed pipelines, the environment list) on fixture data.
- [x] If any is long enough to be a visible pause (state the threshold), mark those commands as hot paths so production skips the decode; development and tests keep it. None was (threshold 16 ms); nothing marked.
- [x] ~~Replace the batch size check's re-stringify with the response's own length where the transport exposes it.~~ Not done, 2026-12-08: the transport does not expose the length to the caller, so the box's condition is not met, and the re-stringify costs about 3 ms at the cap (Notes, PL-4).
- [x] If none is, close the experiment with the timings.

### PL-5, one open-environment read and a smaller first window

- [x] After item 2004 has merged, measure a first visit to an environment and a first open of a chat tab with item 2007's harness, normal and slow-link. If 2004's prefetch and parallel read have removed the wait, close the experiment with the figures.
- [x] Otherwise design a single "open environment" read that returns the layout and the focused tab's state together, as an additive command with a conditional (`since`) form, and a negotiated first transcript window of about one screenful that then fills to the full window. Write the design into this file's Notes and bring it to the maintainer before building it. Design written 2026-12-08 (Notes, PL-5 design). The maintainer's rule of 2026-12-08: build it only if the focused tab's dependent chain is at least three round trips.
- [x] **PL-5, build.** Measure the slow-link first-visit request waterfall; build only if the focused tab's chain is at least three round trips. It was four to five, so `open_environment` was built, 2026-12-09, with the layout (conditional form) and a seed for a focused plain terminal. The agent and file seeds and the negotiated first window went to [3005](3005-open-environment-agent-and-file-seeds.md) (Notes, PL-5 build).

## Tests

- [x] IN-3: a lost WebGL context falls back to the DOM renderer without losing terminal content; a hidden terminal holds no context.
- [x] IN-3: copy, selection, links and the serialize add-on's snapshot behave as with the DOM renderer.
- [x] ~~PL-4: a hot-path-marked list command is still decoded in development and tests, and a malformed result still fails there.~~ Not applicable, 2026-12-08: no command was marked a hot path.
- [x] PL-5: an old client that asks for the 100-message window still gets it (this item changes no transcript read or window; the window negotiation is [3005](3005-open-environment-agent-and-file-seeds.md)); a new client against an old backend falls back to the current reads (`open-environment-seed.test.ts`: an `unknown-command` answer and a domain adapter below version 6 both leave the terminal on its own reads).

## Invariants to keep

- IN-3: terminal output and snapshot recovery are unchanged (invariant 5); the renderer choice is presentation only.
- PL-4: the version handshake and the backend's own validation are untouched; skipping a decode in the renderer never widens what the backend accepts.
- PL-5: transcript reads keep their `unchanged`, `delta`, `snapshot` and `cached` answers; everything outside the first window stays reachable through history paging (invariant 14); a new read must not touch liveness on the bridge unless it is the focused tab's own read.
- Contract changes are additive and capability-gated.
- Fake or loopback models only.

## Decisions

1. **IN-3, where WebGL is used.**
   - The visible, focused terminal only, with the DOM renderer elsewhere (recommended): stays far below browser context limits.
   - Every visible terminal: consistent rendering. Con: split layouts with many terminals approach the limit, and context loss becomes routine.
2. **PL-4, what to do if decoding is slow.**
   - Mark the specific large list commands as hot paths (recommended): uses the existing mechanism.
   - Decode in a worker: keeps validation in production. Con: a copy across the worker boundary for the same large payload.
3. **PL-5, whether to build it.**
   - Only if a wait remains after item 2004 (recommended): it is the largest change on this board.
   - Build it regardless: fewest round trips on a slow link. Con: a new command and a window negotiation to keep compatible for good.

   Settled 2026-12-08: build only if the focused tab's dependent chain is at
   least three round trips. It measured four to five; built 2026-12-09 for a
   focused terminal (Notes, PL-5 build).

## Done when

- [x] Each of the three experiments has a before and after figure in Notes and a recorded outcome: kept, or closed with the reason. IN-3 removed and PL-4 closed, 2026-12-08; PL-5 kept for a focused terminal, 2026-12-09, with the rest moved to [3005](3005-open-environment-agent-and-file-seeds.md).

## Validation

For anything kept: `mise run format:check`, `mise run lint`,
`mise run typecheck`, the owning tests through `mise run test:files`, and
`mise run test:browser`. PL-4 and PL-5 touch `packages/protocol`, which is
wide-reaching: also `mise run contract:check`. A new dependency (IN-3)
follows "Updating Bun and lockfiles" in `AGENTS.md`. Review preparation runs
`mise run test`.

## Needs live evidence or user approval

- IN-3 on a real display with many terminals: headless Chromium does not show
  GPU context limits or real rendering quality, so a person has to look.
- PL-5's design needed the maintainer's agreement before it was built.
  Settled on 2026-12-08 by the three-round-trip rule; built on 2026-12-09.
- PL-5's gain on a real remote connection needs two machines; the throttled
  browser against one `dev:test` profile is the agent-side proof.

## Notes

Worked by the build pipeline on 2026-12-08 against `main` at `3b1c2dae2`
(item 2004 merged). Run evidence (JSON reports, logs) is in the worktree's
git-ignored `output/3004/` and `output/interaction-timing/`, not committed.

### Drift in the cited sites

| Finding | Cited | On `3b1c2dae2` |
| --- | --- | --- |
| IN-3 | `terminal-xterm.ts:104-110` | unchanged: fit, serialize and web-links only |
| PL-4 | `contract/client.ts:416-423` | the hot-path skip is at 418-420, the decode at 421 |
| PL-4 | `node-scope/domains/domain-api.ts:59-66` | the development-and-tests check that turns hot-path validation on is at line 63 |
| PL-4 | `backend/projects-environments.ts:114-119` | unchanged: the batch re-stringify is at 115-120 |
| PL-5 | `registry-native.ts:70-76` | unchanged: `assertNativeAgentLiveWindow` accepts exactly 100 messages and 512 KiB (now 70-79) |
| PL-5 | `useNativeAgentSession.ts:2076-2083` | the window reads moved to lines 2147, 2182 and 2623 |
| PL-5 | `native-agent.ts:3090-3093` | now 3092-3095 |
| PL-5 | the layout read before the pane reads | 2004 replaced it with a prefetched read (`takePrefetchedPaneLayout`) started on intent |

### IN-3, the WebGL renderer: removed

**Documentation.** `@xterm/addon-webgl` 0.19.0 is the release built for
`@xterm/xterm` 6.0.0 (the version in `apps/web/package.json`). It is loaded
after `terminal.open()`; `loadAddon` throws where WebGL2 is unavailable;
`dispose()` puts the DOM renderer back; on `webglcontextlost` it waits about
3 s for the browser to restore the context and then fires `onContextLoss`,
after which the add-on has to be disposed.

**What was built and measured.** Behind a development switch
(`localStorage["orkestrator-terminal-renderer"] = "webgl"`, read once per
terminal mount), `PersistentTerminal` claimed one page-wide WebGL add-on for
the terminal that was focused, in the active pane and in the visible
environment; a new claim detached the previous owner, a released or hidden
terminal went back to the DOM renderer and redrew, a lost context fell back
to DOM until the next claim, and a page without WebGL2 or whose add-on chunk
failed to load stayed on DOM. Unit tests covered each of those paths. The
code is in this item's pull request history (the commit titled
"perf(web): IN-3 WebGL focused-terminal experiment"), not on `main`.

Two harnesses measured it against the same profile and build, on `mbp3`
(Apple M5 Max, 18 cores, macOS 27.2), headless Chromium 159.0.8154.6
launched with `--use-angle=metal --enable-gpu`, so WebGL ran on the real GPU
(`ANGLE Metal Renderer: Apple M5 Max`) rather than SwiftShader:

- The terminal-latency harness (`terminal-echo-latency-live.spec.ts`), DOM
  and WebGL cells alternated within each round, 200 keys a cell; three runs
  gave 16 cells, because the harness's own stream-coverage check stopped two
  of them part way. Echo was detected on xterm's own `onRender` plus a
  buffer read, which works for both renderers (the DOM-row observer the
  harness used before cannot see a WebGL canvas).
- A new splitter-drag and behaviour spec: four terminals in a 2x2 grid plus
  a hidden tab, two of them writing 256 KiB/s during a 60-step, 320 px
  splitter drag; three runs of three rounds, one at CPU throttle 1 and two at
  4 (the first 4x run stopped after one DOM cell). The 1x DOM rows are the
  baseline the plan asked for, taken in the same runs.

Key-to-echo latency, median of the per-cell figures (ms):

| Load | Renderer | Cells | p50 | p95 | p99 | Mean | Long tasks |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| idle | DOM | 2 | 26.7 | 33.3 | 34.3 | 26.3 | 0 |
| idle | WebGL | 3 | 25.5 | 33.5 | 34.2 | 25.9 | 0 |
| busy (backend only) | DOM | 2 | 26.6 | 33.6 | 34.3 | 26.2 | 0 |
| busy (backend only) | WebGL | 3 | 26.1 | 33.9 | 34.3 | 26.1 | 0 |
| agent visible | DOM | 3 | 26.7 | 38.5 | 62.3 | 27.7 | 0 |
| agent visible | WebGL | 3 | 27.1 | 38.2 | 58.0 | 28.3 | 0 |

Splitter drag (DOM-renderer baseline and WebGL, per cell):

| CPU | Renderer | Frame gap p50 / p95 / max ms | Frames over 25 ms | Main thread per drag ms | Focus change ms |
| --- | --- | --- | ---: | ---: | ---: |
| 1x | DOM (3 cells) | 16.7 / 16.7–16.8 / 16.8 | 0 | 398–407 | 130–146 |
| 1x | WebGL (2 cells) | 16.7 / 16.8 / 16.8 | 0 | 409–423 | 134–154 |
| 4x | DOM (4 cells) | 16.7 / 16.7–16.8 / 16.8–33.2 | 0–1 | 1564–1713 | 114–135 |
| 4x | WebGL (3 cells) | 16.7 / 16.7–16.8 / 16.8–33.4 | 0–1 | 1627–1773 | 109–139 |

**Contexts.** With four terminals visible and one hidden, exactly one WebGL
context was in use at every check, held by the focused terminal; it followed
focus (A, then B, then the revealed hidden tab), and DOM cells created none.
Each focus change creates a fresh context (seven created in a cell's run of
claims), because the add-on is disposed on release rather than parked.

**Behaviour.** Selection (triple-click), copy (the platform shortcut, read
back from the clipboard), the link pointer over a printed URL and the
serialize add-on's snapshot matched the DOM renderer in every cell that
found its marker (all 7 DOM cells, 3 of 7 WebGL cells), and the hidden tab
received all 200 lines it was written while hidden. Losing the context (`WEBGL_lose_context`) kept the buffer and
the snapshot byte for byte, the DOM rows showed the content about 3 s later
(the add-on's restore wait), output written after the loss arrived, and the
next focus claimed a new context (checked in the last 4x run and in the
debugging runs; the earlier runs stopped before reaching it).

**Why it was removed.**

1. No gain. Echo latency is the same within noise at every load (the p50 is
   one 16.7 ms frame plus the round trip); the drag runs at 60 fps with or
   without it and costs the same main-thread time; the focus change costs
   the same 120–150 ms.
2. It changes terminal geometry. The WebGL renderer measures the cell width
   differently: the focused terminal fitted 63 columns where the DOM renderer
   fitted 58 in the same pane. Every focus change that moves the context
   therefore resizes two PTYs, and a full-screen program in either terminal
   receives a resize on each click.
3. Output went missing in WebGL cells. The behaviour check prints a marker
   line in the focused terminal and waits up to 15 s for it in the buffer.
   It was not found in 4 of the 7 WebGL cells across the three recorded
   runs and in none of the 7 DOM cells; those cells could not run the
   selection, copy, link and snapshot checks. During debugging runs before
   the check was moved after the reload, the restored marker line was in a
   WebGL cell's buffer right after a reload and gone 500 ms later. The cause
   was not established; the resize in point 2 is the likely trigger. Either
   way it breaks "terminal output and snapshot recovery are unchanged".

The switch, the hook, its tests, the three `renderer.webgl-*` log events and
the dependency were removed, and the two harness additions that only served
the switch (the renderer option in the echo spec and the renderer spec) went
with them. Revisit only with a real display showing a gain (the plan's
human-only check), and fix the column difference first.

### PL-4, schema decoding of large lists: closed, no change

**Method.** `bun scripts/benchmark-list-decode.ts` (added by this item). It
builds a fixture result for each of the three largest list reads, checks each
one decodes, bundles `decodeCommandResult` and the command definitions for the
browser (`Bun.build`, minified, `NODE_ENV=production`), and times them in
headless Chromium 159.0.8154.6 on `mbp3` (Apple M5 Max, macOS 27.2). For each
case it times `JSON.parse` of the wire text and the decode: the first decode
in a fresh page (five pages, "cold", which includes Effect building and
caching the schema's parser), and 30 decodes after that ("warm"). It repeats
with Chromium's 4x CPU slowdown as a stand-in for a slower machine.

| Command (`hotPath`) | Fixture | Bytes | Cold median / max ms | Warm median / p95 ms | 4x cold median / max ms, warm batch mean ms |
| --- | --- | ---: | ---: | ---: | ---: |
| `get_local_file_tree` (no) | 5,000 nodes (the `MAX_FILE_TREE_NODES` cap), historical checkout tree, conditional form | 637,235 | 3.2 / 3.3 | 1.0 / 1.6 | 14.0 / 14.8; 3.9 |
| `list_build_pipelines` (no) | 50 completed pipelines, 1–3 rounds each | 2,874,391 | 1.1 / 1.3 | 0.0 / 0.1 | 4.9 / 5.0; 0.1 |
| `get_environments` (no) | 100 environments, mixed kinds | 175,609 | 2.9 / 3.1 | 0.5 / 0.6 | 11.2 / 12.1; 1.7 |
| `get_environment_snapshots` (no) | 100 environments, the frequent refresh | 180,684 | 3.0 / 3.2 | 0.4 / 0.5 | 11.3 / 12.9; 2.0 |

These figures are from the original run. The retained benchmark now builds a
fixed synthetic tree, asserts the 5,000-node count and records the tree
digest. Two repeats at the default sample counts produced the same digest
and the same 704,357-byte conditional result (reports
`output/3004/pl4-decode-address-first.json` and
`output/3004/pl4-decode-address-repeat.json`). Their 1x cold medians were
4.1 and 3.8 ms. At 4x, cold medians were 15.9 and 15.8 ms and the sample
maxima were 17.1 and 16.1 ms. The synthetic tree puts cold decode near
one frame under emulation. Warm batch means remained under 4.6 ms and
the unthrottled cold maximum was 4.2 ms, so the experiment keeps
result validation.

The smaller sizes (10 pipelines, 20 environments) and the tree's bare form are
in the script's output; all are lower. `JSON.parse` of the same text took
0.4 ms for the tree and 1.1 ms for the 50 pipelines.

**Threshold.** A decode would count as a visible pause at 16 ms (one 60 Hz
frame) on this host, or close to it under the 4x slowdown. None reaches it:
the worst is the 5,000-node tree, about 3.3 ms on its first decode in a page
and about 1 ms after that. At 4x the cold median was 14.0 ms and the
maximum was 14.8 ms. A pipeline's `snapshot`
is declared `Schema.Unknown` (`pipelines/schemas.ts`), so the 2.8 MB pipeline
list decodes in about 0.02 ms warm; parsing it is the cost. No command was
marked a hot path, so the test box for a hot-path list command does not
apply.

**The batch size check.** `getScopedResourceSnapshots`
(`projects-environments.ts:115-120`) re-stringifies the decoded batch to
check it against `SCOPED_RESOURCE_SNAPSHOT_BATCH_MAX_BYTES` (2 MiB + 64 KiB).
The domain client hands the caller the parsed value only; the transport does
not expose the response's length to it, so the box's condition ("where the
transport exposes it") is not met. Measured in the same Chromium, stringifying
and encoding a 1.47 MB object took 2.2 ms (median of 30, worst 3.8 ms), about
3 ms at the cap. Exposing the length would need a transport change for that
saving, so the check is left as it is.

### PL-5, one open-environment read: a wait remains on a slow link

**Method.** Item 2007's harness on `mbp3` (Apple M5 Max, 18 cores, 128 GiB,
macOS 27.2, headless Chromium 159.0.8154.6) with `--production-renderer`, on
`main` at `3b1c2dae2` (2004 merged). The environment-switch mode's first
switch in each run, to an environment not yet visited in that page, is the
first visit. The agent milestone in that switch is the composer of the
Claude tab already selected in its saved layout. The
list mode adds "Switch to another environment" and "Open the Coordinator".
The slow link is the harness's 150 ms latency, 1.6 Mbit/s down, 750 kbit/s
up. Other work on the host put the one-minute load average at 5 to 10.

"Before" is `main` at `5fb7941bf`, the commit before 2004 merged, run from a
separate worktree with the same harness options straight after the "after"
runs; "after" is `3b1c2dae2`. The after runs were taken with this item's
IN-3 code uncommitted in the tree, its switch off (the add-on is loaded only
when the switch is on). Medians of the first use, ms.

Environment-switch mode, switch to an unvisited environment (the first
visit), first use:

| Link | Build | Runs | Highlight | Tab bar | Terminal rows | Agent composer | File | Last paint |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| normal | before | 5 | 30.0 | 72.5 | 125.0 | 140.9 | 90.0 | 140.9 |
| normal | after | 5 | 75.0 | 75.0 | 124.6 | 146.8 | 108.0 | 146.8 |
| slow | before | 3 | 28.0 | 459.4 | 3636.7 | 3324.2 | 1823.7 | 3636.7 |
| slow | after | 3 | 68.5 | 68.5 | 3585.7 | 3249.2 | 1688.3 | 3585.7 |

All samples of each switch (first use and repeat):

| Link | Build | Unvisited: last paint median / worst | Reads (median) | Visited: last paint median / worst |
| --- | --- | --- | ---: | --- |
| normal | before | 138.0 / 146.7 | 49 | 90.0 / 91.2 |
| normal | after | 142.7 / 151.8 | 46.5 | 91.3 / 109.6 |
| slow | before | 3553.2 / 3671.1 | 53.5 | 90.6 / 103.8 |
| slow | after | 3510.4 / 3585.9 | 52 | 95.9 / 104.6 |

List mode, first use (median, worst in brackets where it differs by more
than 10%):

| Interaction | Normal before (3 runs) | Normal after (3) | Slow before (2) | Slow after (2) |
| --- | ---: | ---: | ---: | ---: |
| Switch to another environment | 52.6 | 67.2 | 961.8 | 937.6 |
| Open the Coordinator | 70.4 | 69.2 (350.8) | 1965.9 | 2052.8 |
| Open a file from the tree | 385.7 | 390.3 | 6582.1 | 6612.3 |

Reports: `output/interaction-timing/2026-12-08T15-24-16-652Z-environment-switch-production-bc7ac706.json`,
`…15-28-03-143Z-environment-switch-slow-link-production-4b983cbc.json`,
`…15-31-06-151Z-normal-production-bad04f5a.json` and
`…15-32-34-869Z-slow-link-production-d471730a.json` (after); the before
reports are `…16-16-58-329Z-…-e5f56cf7`, `…16-19-28-769Z-…-a927c887`,
`…16-22-27-461Z-…-ecc3928a` and `…16-23-56-346Z-…-1e1daa2f`. The first
after run of the environment-switch mode exited 1 on two harness checks
while its report recorded no errors: the paint-order check (the highlight
painted with the body at 85.8 ms in run 3) and the probe's one-frame
animation case. The slow-link after-run also exited 1 when the same
paint-order check failed at 85.4 ms on a return visit. Both after-runs are
exploratory evidence. The paint-order failure belongs to item
[3001](3001-environment-keep-alive.md). The report's empty `errors` array
covers interaction execution, while the Playwright exit also covers
assertions made after the report is saved and the separate probe spec.

In review, the same 3001 assertion reproduced at 85.1 ms on a return
visit in the post-2004 normal-link run. Separately, delaying the probe's
confirmation task until a later frame reproduced a missed one-frame
result. The probe now retains observations from the completed frame when
Chromium advances the animation timeline before the task. All nine tests
in the standalone probe spec passed, including the delayed-task case.
After fixing the fixture's active pane and seeding order, the post-2004
normal and slow-link reruns each passed all 11 Playwright checks. The
pre-2004 normal and slow-link runs used below also passed.

**First activation of an unvisited chat tab.** Each page first finished its
environment switches and returned to loaded `switch-a`. A separate click
selected the second chat for the first time in that page. A setup browser
context had seeded its transcript with a fake-model turn. Times below are
from that tab click to the editable composer and the first visible seeded
user row. Both builds used production renderer mode and the same
interaction and result selectors. Before is `5fb7941bf`. After includes
2004, the review branch's startup-prefetch bookkeeping repair, and the
fixture and probe corrections. The chat UI was already loaded in another
tab in each page.

| Link | Build | Chat samples | Editable composer median / worst ms | Seeded transcript row median / worst ms |
| --- | --- | ---: | ---: | ---: |
| Normal | Before | 5 | 59.9 / 79.1 | 62.0 / 79.1 |
| Normal | After | 5 | 60.7 / 96.3 | 72.9 / 110.3 |
| Slow | Before | 3 | 804.3 / 804.6 | 823.3 / 824.0 |
| Slow | After | 3 | 763.3 / 774.9 | 774.6 / 790.6 |

The respective JSON reports in `output/interaction-timing/` end in
`33fd0cdd.json`, `beb0aa55.json`, `8bad15b8.json` and `688787ca.json`.
Earlier reports and their partial sample counts remain in the same directory.
The slow-link chat activation still took about 0.8 s. These small samples
characterize the remaining wait and do not establish a speedup.

**One side effect of 2004.** On a first visit the sidebar highlight now
paints together with the tab bar: 30 ms before 2004 and 75 ms after on
loopback, while the slow link's tab bar fell from 459 ms to 69 ms. The
highlight is still under 100 ms; it is recorded here for whoever owns the
highlight-first order (3001), not changed by this item.

**Reading.** On loopback the first visit paints everything in about 150 ms,
so there is nothing left to save there. On the slow link the sidebar
highlight and the tab bar still answer in about 70 ms, but the first
terminal's rows take 3.5 s, the agent tab's composer 3.1–3.2 s and the file
tab 1.6–1.7 s, against about 100 ms for a switch back to a visited
environment. A first visit issued a median of 52 reads (88 requests in all,
three event-stream opens). The list mode's first switch took 0.94 s and the
first Coordinator open 2.05 s on the slow link. 2004's prefetch took the
layout off the slow link's critical path (the tab bar went from 459 ms to
69 ms) but left the tab-level reads as they were: the first visit's last
paint is 3.55 s before and 3.51 s after, within noise. By the plan's rule
PL-5 was therefore not closed: the design below went to the maintainer,
who set the build rule on 2026-12-08, and the build is recorded under
"PL-5 build".

### PL-5 design (2026-12-08)

**What it replaces.** On a first visit, after the layout is known, each
mounted tab issues its own reads: a terminal creates or attaches its session,
loads the saved buffer and asks for a state snapshot; an agent tab ensures
and adopts its session and reads transcript, state, discovery and live
updates (100 messages, 512 KiB window); a file tab reads the file and its
draft. Over 150 ms of latency each dependent step costs at least one round
trip, and the 512 KiB first window costs up to 2.6 s of transfer at
1.6 Mbit/s.

**1. `open_environment` read.** An additive command in the environments
domain, arriving in the domain's next version (`since: N+1`):

- Pass `environmentId` and, for agent tabs, an optional `firstWindow`
  (see 2). A client with a held layout may send `focusedTabId` as a hint
  and `since: { layoutRevision, focused?: { tabId, cursor } }` as a cursor.
  An empty client starts with `environmentId` and the negotiated window.
- The backend resolves focus from one saved layout revision. Use the hint
  only when its revision matches and the tab is active in a visible pane
  of that layout. Otherwise use the saved focused pane's active tab, then
  the first visible pane with a valid active tab in layout order. A missing
  layout or no valid active tab returns no focus. Only use a focused cursor
  when its tab and projection identity match the resolved seed.
- The answer includes `layout` with its revision (or
  `{ unchanged: true, revision }` when `since.layoutRevision` is current,
  or `null` when there is no saved layout). It includes `focusedTabId` or
  `null`. The `focused` seed is one of
  `{ kind: "terminal", snapshot }` (the `get_terminal_state_snapshot`
  answer with its generation and revision), `{ kind: "agent", state,
  transcript }` (the session state update and the transcript read with its
  existing `unchanged`, `delta`, `snapshot` or `cached` answer), `{ kind:
  "file", file, draft }`, or `{ kind: "none" }` when focus or a bounded seed
  is unavailable. For each other mounted tab, `others` holds only the cursor
  a later read would send.
- It is a read: no session is created or adopted, nothing is written, and
  only the focused tab's part may touch the bridge's liveness, exactly as
  that tab's own read does today. The other parts read backend stores only.
- Reuse the separate reads' projection and reconciliation rules. The
  small transcript view uses a read-only path with checkpoint scheduling
  disabled for all outcomes, including empty and cached tails. The ordinary
  full-window read retains its checkpoint behavior.

**2. A negotiated first window.** `firstWindow: { messages: 20, targetBytes:
64 KiB }` (about one screen of rows). The backend accepts it only from a
client that negotiated the domain version carrying it. Apply both caps to
the newest rows from either a provider projection or a restored durable
tail before serializing the seed. The 64 KiB budget includes encoded
transcript rows and their metadata. Preserve message IDs, detail locators,
and the history boundary and truncation markers when rows or details are
omitted. Return no seed if a valid bounded projection cannot be represented.
The existing reads keep their 100-message, 512 KiB window.

After the first paint, request the full window through
`get_native_agent_transcript_update` with no small-window cursor. Cursors
are scoped to the message and byte limits, so the follow-up is a full-width
snapshot or cached result. Install it through the current reconciliation
path if the session and generation still match. The first full response
may repeat all bytes sent in the seed. Budget for up to 64 KiB of transcript
payload plus the ordinary 512 KiB window across the two reads. Older rows
and omitted details stay reachable through ordinary history and detail
reads (invariant 14).

**3. Client.** The plain-terminal implementation starts its seed alongside
layout hydration and requests `omitLayout` because hydration already reads
the layout. The following describes the proposed combined hydration path for
later seeds. Paint a held prefetch immediately when available. With no
held layout, start the ordinary layout read in parallel with
`open_environment` and paint as soon as either supplies a valid layout.
Visible panes can then start their ordinary reads without waiting for the
focused seed. The combined request needs no preceding round trip to
resolve focus. Its seed is usable only for the environment, layout
revision, focused tab and session generation still on screen. A missing,
failed or late seed falls back to the focused tab's current read, with
a bounded seed wait and no duplicate adoption. Measure the extra layout
request on uncached visits. Clients on a negotiated version below N+1
take the existing path.

**4. Tests it would need.** Confirm the old client still gets the
100-message window and the new client falls back to the existing reads
against an old backend. Verify the combined read preserves all four
transcript answers, only the focused part can touch liveness, and a
revision gap triggers that tab's normal reconcile. Use a restored
100-message tail above 64 KiB and an equivalent
provider-backed tail to check both caps, history paging and detail reads.
Request a seed, flush pending checkpoints and restart to check that the
full recovery tail survived. Verify the follow-up starts without the
small cursor, accounts for repeated bytes, and reconciles a generation
change. Exercise missing layouts, deleted hints and uncached visits with a
delayed or failing seed. Capture first tab-bar paint and progress of other
visible panes in that last case.

**Expected gain and what to measure first.** At best it turns the focused
tab's dependent reads into one round trip plus the transfer of a 64 KiB
window for first paint. Transfer and request savings depend on the full
snapshot and the parallel layout fallback. The figures above do not show
how many of the 52 reads are on the critical path. Before building,
capture the request waterfall of a
slow-link first visit (CDP network timing in the environment-switch mode) and
build only if the focused tab's chain is at least three round trips long.

**Alternatives.** Prefetching the focused tab's reads on hover, as 2004 does
for the layout, needs no contract change but cannot shorten a chain whose
steps depend on each other, and it costs reads for environments the user
never opens. Building the combined read for every mounted tab returns more
on one answer but makes the first paint wait for the largest tab.

### PL-5 build (2026-12-09): `open_environment` with a terminal seed, kept

Worked by the build pipeline on 2026-12-09 on branch
`slow-link-performance-5e5b6479d97f-r1`, from `main` at `c99e02ba0`. Runs on
`beelink` (Intel Core Ultra 9 285H, 16 cores, 62 GiB, Linux 7.1.8),
headless Chromium 159.0.8154.6, item 2007's environment-switch mode with
`--production-renderer --runs 3`, through `xvfb-run` with
`ORKESTRATOR_HOST_REACHABILITY_CHECK=off`. The slow link is the harness's
150 ms latency, 1.6 Mbit/s down, 750 kbit/s up. Each run makes two first
visits (to `switch-b` and `switch-c`), so three runs give six. Reports and
logs are in the worktree's git-ignored `output/interaction-timing/` and
`output/3004/`, not committed.

**Measuring the waterfall first.** The harness now records every backend
request of a switch (Chromium's request start and body completion on the
same timeline as the trusted input) and, for each milestone of a first
visit, the chain of dependent
requests that ended before it painted: a request's depth is one more than
the deepest request that finished before it started
(`e2e/agent-testing/request-waterfall.ts`). Requests are attributed to a tab
by the fixture's tab ids and by the session ids the answers return. The
fixture's saved focus identifies the terminal for `open_environment`. It also
checks that the focused terminal shows a consecutive tail of its fill
output ending at its last line, so a seed that painted stale or partial
content would fail the run.

**What the waterfall showed.** In each fixture environment the focused tab
is the plain terminal `t1` (the layout's active pane is the terminals pane).
About 35 requests leave at the click. Chromium allows six HTTP/1.1
connections to one origin and the backend's event streams hold some of
them, so the requests queue and complete roughly 40 ms apart. The focused
terminal's chain was four round trips (five when the prefetched layout read
counts), for example on `switch-b`, run 1, of the before run:

| Step | Request | Start – end, ms |
| ---: | --- | --- |
| 1 | `create_local_terminal_session` (queued behind the burst) | 163 – 1468 |
| 2 | `local_terminal_resize`, the terminal event stream, `get_terminal_session` | about 1500 – 2200 |
| 3 | `get_terminal_state_snapshot` | 2765 – 3380 |
| — | first terminal rows painted | 3354 |

That is at least three round trips, so by the rule set on 2026-12-08 the
read was built.

**What was built.**

- `open_environment`, an additive read in the `native-sessions` domain,
  `since: 6` (the domain's current version, where the layout read lives).
  Arguments: `environmentId`, the conditional form the layout read already
  uses, and optional `omitLayout`. Answer: `layout` (the layout, a
  conditional "unchanged" answer, or `null` when the caller opts out),
  `focusedTabId` (the active pane's active tab, else the first pane in
  layout order with a valid active tab, else `null`) and `focused`. `focused`
  is `{ kind: "terminal", terminal: { sessionId, snapshot } }` when the
  focused tab is a plain terminal whose session the backend already holds
  (the snapshot is the `get_terminal_state_snapshot` answer), and
  `{ kind: "none" }` otherwise. `kind` is an open string so later seed kinds
  stay additive. The read creates, adopts and writes nothing.
  (`apps/backend/src/core/commands/open-environment.ts`.)
- The renderer starts it beside the layout hydration on a first visit
  (`TerminalContainer.view.tsx`), requests `omitLayout` to avoid a second
  layout transfer, and keeps the answer in a node-scoped slot
  for 20 s, at most eight environments (`lib/open-environment-seed.ts`).
  The focused terminal's mount takes the seed once
  (`use-terminal-open-seed.ts`). If the terminal has no output yet and no
  resume owner, it replays the snapshot and records its cursor, so the
  terminal's own reconcile asks for a delta (`get_terminal_output_snapshot`)
  rather than the full state. A missing, failed or late seed leaves the
  terminal on its own reads.
- A node whose `native-sessions` domain is below version 6 is never sent
  the command. A peer that answers `unknown-command` is not asked again for
  ten minutes. A transient failure is retried on the next first visit.
- While measuring, the seeded terminal uploaded its buffer twice per first
  visit: the DOM effect's cleanup ran again when the session id arrived and
  now found content. `PersistentTerminal` now skips the upload when the
  same buffer was already saved for the same persistent session.

**Not built, moved to [3005](3005-open-environment-agent-and-file-seeds.md).**
The agent and file seeds, the negotiated first transcript window, the focus
hint and focused cursor arguments, and the `others` cursors. No client uses
the hint, cursor or `others` yet. The agent tab's chain starts with
`ensure_native_agent_session`, which adopts the session, a write, so an
agent seed needs a read-only transcript path that this item did not build.
The harness's focused tab is a terminal, so the agent and file seeds have no
measurement yet.

**Original results.** The paint measurements start at the trusted click.
The original waterfall captured request starts on a separate clock before
arming the click probe, so its round-trip counts are historical estimates.
First visits, medians in ms (worst in brackets). "Before" is
the tree before PL-5 (`03ce820ec`, which has the waterfall recorder); "after"
is `9b95a3121` (PL-5 and the buffer-upload fix) unless noted. Four of the
seven invocations failed run 1 of 3 with `SwitchFixtureNotReady (agent)`,
two on each tree; those rows have two runs (four first visits). That
failure is not caused by this change and is recorded as flake case
[10221](../../docs/tests/flaky-tests/native-agents-and-transcripts/10221-environment-switch-first-agent-open-not-ready.md).

Slow link:

| Build (report) | Visits | Highlight | Tab bar | Focused terminal | Agent | File | Last paint | Terminal chain, round trips | Reads |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- | ---: |
| before (`3eb4514a`) | 6 | 55.9 | 156.0 | 3287.8 (3500.7) | 3045.3 | 1635.0 | 3287.8 (3500.7) | 4–5 | 49 |
| before, content check (`e1379967`) | 4 | 43.4 | 134.7 | 3386.6 (4535.2) | 3046.9 | 1637.3 | 3386.6 (4535.2) | 4–7 | 49 |
| after, without the upload fix (`f04f6332`, `3ca0a885f`) | 6 | 40.2 | 151.1 | 367.3 (429.7) | 3090.5 | 1626.4 | 3090.5 (3237.5) | 1 | 48 |
| after (`1aa4be5c`) | 6 | 50.9 | 147.7 | 267.9 (319.6) | 2967.9 | 1486.8 | 2967.9 (3112.7) | 1 | 48 |

Normal link (loopback), each with two of three runs:

| Build (report) | Visits | Highlight | Tab bar | Focused terminal | Agent | File | Last paint | Terminal chain, round trips |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| before (`df80f4be`) | 4 | 43.1 | 43.1 | 186.5 (210.6) | 211.5 | 133.1 | 211.5 (218.4) | 3–4 |
| after (`92a24ef0`) | 4 | 62.5 | 62.5 | 203.1 (230.1) | 303.7 | 203.1 | 303.7 (341.3) | 1–2 |

- **The focused terminal.** On the slow link it paints after one round trip
  instead of four to five: 3.29 s to 0.27 s at the median, 3.50 s to 0.32 s
  at the worst. `open_environment` left at 62–96 ms and finished at
  268–337 ms; the terminal painted 10–30 ms before the request's
  `requestfinished` event, which fires after the last body byte, so its paint
  waits on that read and nothing else. (The waterfall's chain names an
  unrelated request that happened to end just before the paint, because the
  seed's own request had not yet reported finished.) The terminal's
  ordinary reads still run behind it; its reconcile now reads a delta
  (`get_terminal_output_snapshot`) instead of the full state. The content
  check passed on every first visit of every run (the seeded terminal shows
  a consecutive tail of its fill lines ending at the last one, as the full
  snapshot does).
- **The whole visit.** The agent tab is now the last thing to paint, so the
  last paint fell only from 3.29 s to 2.97–3.09 s: the agent's chain of four
  to five round trips (`ensure_native_agent_session` twice, then two
  transcript reads) is unchanged and is [3005](3005-open-environment-agent-and-file-seeds.md)'s
  starting point. The file tab and the highlight are unchanged within
  noise. Reads per visit are unchanged (48–49): the new read replaces the
  focused terminal's full state read with a delta.
- **Loopback.** No gain and none expected: one round trip there costs
  little. The after run's figures are higher (304 ms against 212 ms last
  paint), but those two runs were taken under different host load (the
  one-minute load average reached 11.9 during the after run and 13.5 at the
  start of the before run), with four samples each; they do not support a
  conclusion either way.
- **Switching back** to a visited environment is unchanged: 133.0 to
  143.8 ms before and 134.1 to 149.3 ms after, slow link.
- **First chat activation** (the separate click on the unvisited second
  chat tab) is unchanged: editable composer 768–770 ms before and
  772–787 ms after on the slow link.
- **Buffer uploads.** Before PL-5, each switch uploaded the two terminal
  buffers of the environment being left. Without the upload fix, a seeded
  first visit also uploaded its own terminal twice (four per first visit).
  With it, a slow-link run of the six switches uploads 15 buffers against
  the baseline's 24: the seeded buffer is uploaded once on arrival and is
  then skipped on departure if unchanged.

**Outcome.** Kept. PL-5 is done for a focused terminal. A node that does not
offer the command keeps the old reads. The layout, tabs and transcripts are
still painted from their existing reads: the renderer uses only the
terminal seed from the answer, and only while that terminal has no output
and no resume owner, so what is shown matches the old reads (the content
check above). The rest of
the design is [3005](3005-open-environment-agent-and-file-seeds.md).

### PL-5 review recheck (2026-12-09)

The corrected browser recorder uses the trusted input epoch for network
membership and paint attribution. Slow-link production renderer report
`7ea3e65c` (commit `8c9cbe9b0`) captured two first visits in run 2.

| Environment | Focused terminal paint (ms) | Seed finished (ms) | Seed transfer (encoded bytes) | Separate layout transfers (encoded bytes) |
| --- | ---: | ---: | ---: | --- |
| `switch-b` | 436.8 | 419.5 | 920 | 728, 770 |
| `switch-c` | 252.0 | 227.5 | 921 | 722, 725, 769 |

Each focused terminal's chain contained exactly one round trip,
`open_environment`. Both terminals ended with a consecutive tail through
the last fill line. The seed-only request omitted the layout body.
The return and reload checks passed for terminal and agent output,
including a reload where the node refused the seed command.

Run 1 stopped at the known agent-composer readiness wait
([case 10221](../../docs/tests/flaky-tests/native-agents-and-transcripts/10221-environment-switch-first-agent-open-not-ready.md)).
The harness consequently exited with a failure. These two first visits
confirm the corrected attribution and terminal output in the completed
run.
