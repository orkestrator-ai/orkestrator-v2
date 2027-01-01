# open_environment: agent and file seeds, and a smaller first transcript window

## Task analysis

Analysed 2026-12-09 against `main` at `57152c1e1`. Moved from UI performance
plan item 3005 (not started) when `plans/` was retired; the plan item, its
parent 3004 and the report behind them are in Git history
(`git show 57152c1e1:plans/ui-performance/3005-open-environment-agent-and-file-seeds.md`,
`git show 57152c1e1:plans/ui-performance/3004-experiments.md`, Notes "PL-5",
and `git show 57152c1e1:docs/reports/2026-12-07-ui-responsiveness.md`,
finding PL-5). Task 1 measured 2026-12-11 against `main` at `69d101351`
(harness commit `99318f84b`). Item 3004 built the PL-5 read for the case the harness
measured, a focused plain terminal, and took that tab's first paint on a slow
link from 3.3 s to 0.37 s. This file covers the rest of 3004's design. Build
each part only if a measurement shows it pays.

### Tasks

1. **Measure the focused agent tab's and file tab's first-visit waterfalls.** Status: done (2026-12-11).
2. **Build the agent seed if its chain is at least three round trips.** Status: done (2026-12-16). The focused tab consumes a read-only seed after establishment.
3. **Build the file seed on the same rule.** Status: done (2026-12-11), closed without a seed. Layout and the parallel file/draft wave are below the three-round-trip rule.
4. **Add the negotiated first transcript window.** Status: done (2026-12-19). The populated transfer delayed paint in all three baseline visits.
5. **Add the focus hint, the focused cursor and the `others` cursors where a seed needs them.** Status: open. Check whether a held layout or cursor can remove work beyond the cold first visit.

### 1. Measure the focused agent tab's and file tab's first-visit waterfalls

**Problem.** Restoring a focused agent tab or file tab on a first visit
requires data from the backend. Measure when each tab paints and identify
which responses gate that paint before deciding whether to seed it.

**Context.** The interaction timing harness's environment-switch mode
(`e2e/agent-testing/environment-switch-timing.ts`,
[interaction-timing.md](../../development/interaction-timing.md#environment-switch-mode))
records every backend request of a switch and, for each first-visit
milestone, a timing-based upper bound on the sequential request waves
before it painted
(`e2e/agent-testing/request-waterfall.ts`). Its fixture environments
(`switch-a`, `switch-b`, `switch-c`) focus the plain terminal `t1`. The slow
link is 150 ms latency, 1.6 Mbit/s down and 750 kbit/s up.

**Investigation.** 3004's measurement (Linux host A, x64, 16 cores, headless
Chromium 159.0.8154.6, `--production-renderer --runs 3`, 2026-12-09) found, with
the terminal focused, the agent tab (not focused) became the last thing to paint
on a slow-link first visit, at a median of 3.09 s, with a timing depth of
four or five request waves. The visit included two
`ensure_native_agent_session` calls and two transcript reads. The file tab
painted at about 1.5–1.6 s. Medians
after 3004 on the slow link: focused terminal 268 ms, agent 2968 ms, file
1487 ms, last paint 2968 ms, 48 reads per visit. Run 1 of some invocations
fails with `SwitchFixtureNotReady (agent)`, flake case
[10221](../../tests/flaky-tests/native-agents-and-transcripts/10221-environment-switch-first-agent-open-not-ready.md).

**Results (2026-12-11).** The harness gained `--focused-tabs`: two more
fixture environments of the same shape, `switch-d` (saved focus: its first
Claude tab `switch-d-a1`) and `switch-e` (saved focus: its file tab
`switch-e-file`), visited after the plain run on the same page, with the
same slow link and waterfall attribution
([interaction-timing.md](../../development/interaction-timing.md#environment-switch-mode)).
Measured with
`env -u DISPLAY -u WAYLAND_DISPLAY ORKESTRATOR_HOST_REACHABILITY_CHECK=off mise run timing:interactions -- --environment-switch --focused-tabs --slow-link --production-renderer --runs 5`
on Linux host C (AMD Ryzen 5 PRO 5650U, 12 threads, 30.7 GiB, Linux
7.3.6-15-omarchy), headless Chromium 159.0.8154.6, an isolated `dev:test`
profile with the loopback fake model, commit `99318f84b` (clean tree).
Run 1 of 5 failed with `SwitchFixtureNotReady (agent)` (flake 10221), so the
figures are from runs 2 to 5: four first visits with each of the agent and
file tabs focused and eight with the terminal focused. The host was shared
with other pipelines: the one-minute load average was 63.6 at the start and
58.0 at the end, so absolute times are not comparable with 3004's Linux host A
figures.

| Saved focus | First visits | Focused tab's median first paint | Timing-based request depth before paint (median upper bound) |
| --- | --- | --- | --- |
| Terminal (`switch-b`, `switch-c`) | 8 | 804 ms | 2 (chain ending at the tab: 1, `open_environment`) |
| Agent tab (`switch-d`) | 4 | 3122 ms | 5 |
| File tab (`switch-e`) | 4 | 1603 ms | 2 |

- **Agent composer paint.** Median paint was 3122 ms focused, 3150 ms with
  the terminal focused and 3087 ms with the file tab focused. The focused
  waterfall's median timing depth was five. In report `7a07c89e`, run 4,
  the overall chain ends in a terminal resize, and the chain ending in an
  agent request contains an unrelated file read and `list_user_commands`.
  The last transcript read starts at 2436 ms with adoption still in flight
  until 2695 ms. The observed wave count cannot establish which responses
  gate the composer.
- **File editor paint.** After layout, `FileViewerTab` starts
  `read_local_file` and `get_file_draft` together and awaits both via
  `Promise.allSettled`. The editor painted within about 40 ms of the later
  response. Its median paint was 1603 ms focused and 1687 ms with the
  terminal focused. The two reads returned 926 and 296 bytes and took
  about 0.95 s and 1.05 s respectively amid roughly 50 requests. A combined
  seed available with layout could remove one post-layout request wave.
  The measured request durations are not a prediction of the time saved.
- **At the time of task 1, only a terminal received a seed.**
  For the agent- and file-focused fixtures it answered `focused: none`, so the
  harness left the request without tab attribution (`SEEDED_FOCUS_KINDS`).
  The renderer requests layout separately. A visit sent about 50 reads and
  75 KB either way.
  Without the terminal seed, the unfocused terminal paints last, at a median
  of 3363 ms (804 ms when focused and seeded), so a first visit's last
  paint is about 3.4 s whichever of the agent or file tab is focused.
- **Corroborating run.** An earlier invocation on commit `146b1a836` (the
  same fixtures, before the file-read attribution was added; run 1 also lost
  to flake 10221) gave paint medians within 30 ms: agent 3105 ms, file 1630 ms.

Reports (git-ignored, not committed):
`output/interaction-timing/2026-12-11T02-29-32-272Z-environment-switch-slow-link-focused-tabs-production-7a07c89e.json`
and the earlier
`…2026-12-11T02-12-17-284Z-…-focused-tabs-production-8ebc45e8.json`. Both
invocations exit 1 only because of run 1's flake; every other check (paint
order, terminal content, the inactive path and its reload) passed.

**Renderer trace (2026-12-11).** A follow-up five-run production-renderer
measurement on the same host, headless Chromium 159.0.8154.6 and the same
slow link completed all five runs (report `d31d861c`, probe in
`ca264e8be`). Median focused paints were 434 ms for the terminal, 2907 ms
for the composer and 1487 ms for the file. In all five agent visits the
renderer consumed the `get_pane_layout` prefetch started by pointer
intent, established the session and painted after accepting a
`get_native_agent_session_state_update` snapshot. The accepted state read
started while `adopt_native_agent_session` was in flight and supplied the
authoritative connected state for paint.

The projection trace in `d58484bd7` followed the response that provided
the cached session identity. Report
`output/interaction-timing/2026-12-11T04-45-46-617Z-environment-switch-slow-link-focused-tabs-production-907bca98.json`
used the same host, browser and slow link. Run 1 hit fixture-readiness case
10221 before measurements. Both remaining samples identified the same
four dependent requests:

| Run | Layout prefetch answered | Awaited ensure answered | Transcript supplied session identity | State accepted | Connected commit | Composer painted |
| --- | --- | --- | --- | --- | --- | --- |
| 2 | 181 ms | 1730 ms | 2371 ms | 3003 ms | 3044 ms | 3066 ms |
| 3 | 174 ms | 1735 ms | 2312 ms | 2897 ms | 2927 ms | 2946 ms |

Times are relative to the switch input. The transcript read started after
the ensure result and supplied the provider session ID for the cached
projection. The subsequent refresh read state using that cached projection
while adoption ran in parallel. The accepted state changed the connection
to authoritative and connected before the first composer frame. The four
links are the layout read, the ensure awaited by the transcript refresh,
that transcript read and the final state read. The evidence establishes
these four links and leaves the earlier ensure outside the count. A repeat
(report `7fcc11fe`, clean tree at `31cd1041b`) also verified four links in
both measured visits. It recorded composer paints of 2961 ms and 2891 ms
after run 1 hit the same fixture-readiness case.

**Decisions.**

- **How to get a focused agent or file tab.** Done with the recommended option.
  - **Add two fixtures to the harness whose saved focus is an agent tab and a file tab (recommended).**
    - Pros: the same switch, network shaping and waterfall attribution as 3004, so the figures compare.
    - Cons: the agent fixture inherits flake 10221's readiness wait.
  - **Click the tab after the switch instead.**
    - Pros: no fixture change.
    - Cons: measures a tab activation, not a first visit with the tab focused, which is what a seed would shorten.

### 2. Build the agent seed if its chain is at least three round trips

**Problem.** A focused agent tab's dependent reads cost one round trip each
on a slow link, and the full first transcript window costs up to 2.6 s of
transfer at 1.6 Mbit/s.

**Context.** Before task 2, `open_environment`
(`apps/backend/src/core/commands/open-environment.ts`; contract in
`packages/protocol/src/contract/domains/native-sessions/commands-sessions.ts`,
`native-sessions` `since: 6`) answers `layout`, `focusedTabId` and `focused`,
where `focused` is `{ kind: "terminal", terminal: { sessionId, snapshot } }`
or `{ kind: "none" }`. `kind` is an open string so later seed kinds stay
additive. The renderer starts it beside layout hydration on a first visit,
keeps the answer for 20 s in a node-scoped slot of at most eight environments
(`apps/web/src/lib/open-environment-seed.ts`), and never sends it to a node
whose `native-sessions` domain is below 6. The agent tab's reads are in
`apps/web/src/hooks/useNativeAgentSession.ts`. Read
[`bridges/AGENTS.md`](../../../bridges/AGENTS.md) on which reads may touch a
session.

**Investigation.** The visits in 3004 included
`ensure_native_agent_session`, a write. A seed must stay a read, so it can
only carry the transcript and state of a session the backend already holds.
The tab still ensures or adopts the session. 3004's design for
the agent seed: `{ kind: "agent", state, transcript }`, the session state
update and the transcript read with its existing `unchanged`, `delta`,
`snapshot` or `cached` answer, reusing the separate reads' projection and
reconciliation rules. Only the focused tab's part may touch the bridge's
liveness, exactly as that tab's own read does. The seed is usable only for
the environment, layout revision, focused tab and session generation still
on screen; a missing, failed or late seed falls back to the tab's own read
with a bounded wait and no duplicate adoption.

The renderer supplies a causal baseline for a successful cold connection.

1. `TerminalContainer.view.tsx` waits for the saved layout and hydrates its
   dependencies before restoring the tab. The layout may already be
   prefetched, so count this as a network round trip only when the request
   is on the measured switch's path.
2. With no provider session ID in the tab, `useNativeAgentSession.connect`
   awaits `ensure_native_agent_session`. With a saved ID it awaits adoption on
   the normal resume path. The early transcript read on resume can overlap
   adoption. Matching saved rows can [paint read-only](../../architecture/native-transcripts.md#restart-previews-display-tails)
   while the attempt waits for adoption.
3. The ensuing `refresh` starts transcript and session state independently.
   `applyProgressiveState` provides the authoritative connection state
   consumed by `AgentNativeTab.controller.tsx`. On the empty cold-connect
   path, `NativeChatShell` hides the composer while the connection is pending.
   Discovery is scheduled separately, and an unfinished transcript can
   paint its own loading UI.

The instrumented visits show how that baseline extends on the fixture's
cached resume path. After layout and establishment, the renderer needs an
initial transcript read for the cached projection's identity. The state
read using that projection overlaps adoption and supplies the authoritative
connection state that releases the composer. The earlier timing-only report
`7a07c89e` measured five waves. The renderer trace identifies four dependent
round trips and the response that released the composer.

**Rule outcome (2026-12-11).** Task 2 meets the three-round-trip rule in
every usable slow-link projection trace. Build the agent seed in task 2.
Keep the seed read-only and measure which edges it can remove, since
session establishment still belongs to the tab.

**Task 2 measurement (2026-12-16).** On Linux host A (Linux x64, Core Ultra 9
285H, 16 CPUs, 62.3 GiB), headless Chromium 159.0.8154.6 used a production
renderer, a disposable profile without credentials or host seeding, and
the loopback fake model. The slow link was the same as task 1. Run with

```sh
env -u DISPLAY -u WAYLAND_DISPLAY ORKESTRATOR_HOST_REACHABILITY_CHECK=off \
  ORKESTRATOR_TEST_NO_PROGRESS_TIMEOUT_MS=900000 \
  mise run test:logged -- --name timing8373 -- mise run timing:interactions -- \
  --environment-switch --focused-tabs --slow-link --production-renderer --runs 4
```

The first pair of attempts hit the logged runner's five-minute silence
watchdog while Playwright buffered output. Both were discarded. The longer
watchdog changes no browser or fixture timeout. Reports are under
`output/interaction-timing/` and identified by their filename suffixes.

The baseline on `5c9024ac5` (report `76c10d63`) needed four dependent
requests in each measured visit. In the first implementation (`9c7c18cc`),
the median fell from 3009 to 2761 ms. Run 2 accepted the seed at 802 ms,
committed connected at 825 ms and disconnected at 837 ms. Clearing launch
options and writing the established ID back to the pane started another
connection. The hook now recognizes those updates for the session it just
established. A different session or a return after going inactive still
connects normally.

Run 1 failed before measurement with `SwitchFixtureNotReady (agent)`
([10221](../../tests/flaky-tests/native-agents-and-transcripts/10221-environment-switch-first-agent-open-not-ready.md))
in all three reports. Each invocation exited 1 with 11 passed, 1 failed
and 1 skipped. The comparison uses only runs 2–4. The inactive terminal
and agent finished and both results survived reload in each report.

| Report | Focused composer first paint, runs 2–4 (ms) | Median (ms) | Dependent rounds | Timing upper bound (median) | One-minute load, start → end |
| --- | --- | --- | --- | --- | --- |
| Base `76c10d63` | 2976, 3013, 3009 | 3009 | 4 | 5 | 2.69 → 10.54 |
| Seed with pane feedback handled `2004e8b8` | 870, 862, 854 | 862 | 2 | 2 | 1.70 → 1.36 |

Median first paint fell by 2147 ms (71%). Host load differed, but all
three final traces show the same change in dependencies. The seed arrived
at 392–395 ms alongside layout hydration, before the single ensure
answered at 827–845 ms on the waterfall clock. The composer used
`open_environment` for both views, without a separate first state or
transcript request or an adoption. Layout then establishment still gate
paint. The focused terminal median went from 446.5 to 418.5 ms and file from
1653 to 1652 ms. D's entire encoded open response was only 2208–2211
bytes. This measures an empty conversation and says nothing about the
transfer cost of a populated window.

**Decisions.**

- **Whether to build it.** Task 1 verified four dependent round trips. Proceed with the read-only seed in task 2.
  - **Only if the measured chain is at least three round trips (recommended).**
    - Pros: the maintainer's rule of 2026-12-08, already applied to the terminal seed.
    - Cons: the seed still needs a before-and-after measurement to quantify its savings.
  - **Build it regardless.**
    - Pros: no measurement step.
    - Cons: a second transcript read path to keep consistent with the first, possibly for no gain.
- **Whether the seed may adopt the session.**
  - **No: seed only a session the backend already holds and leave the adopt to the tab (recommended).**
    - Pros: `open_environment` stays a read, as 3004's design requires.
    - Cons: a session the backend does not hold yet gets no seed.
  - **Adopt inside `open_environment`.**
    - Pros: covers every agent tab.
    - Cons: the command becomes a write, and a retried read could adopt twice.

### 3. Build the file seed on the same rule

**Problem.** A focused file tab must wait for layout and then load its
file and draft before it paints.

**Context.** 3004's design for the file seed is `{ kind: "file", file, draft }`
on the same `open_environment` answer, with the same staleness and fallback
rules as the agent seed.

**Investigation.** In task 1 the file tab was off the slowest path (about
1.5 s against the agent's 3.0 s), so the decision used the file-focused measurement.

Task 1 (2026-12-11) measured a 1603 ms median with file focus. The
layout is followed by one parallel file/draft wave, so the path is below
three round trips. A combined seed available with layout could remove one
post-layout wave. **Task 3 is closed without a seed.**

**Decisions.**

- **Whether to build it.** Task 1 did not meet the rule (two round trips): not built.
  - **On the same rule as task 2: only for a measured chain of at least three round trips (recommended).**
    - Pros: consistent with the terminal and agent seeds.
    - Cons: may close with no change if the chain is two round trips.
  - **Build it with the agent seed regardless.**
    - Pros: one contract change.
    - Cons: code for an unmeasured gain.

### 4. Add the negotiated first transcript window

**Problem.** Before task 4 the first transcript read was always the full 100-message,
512 KiB window: the backend still rejects any other ordinary live window
(`assertNativeAgentLiveWindow` in
`apps/backend/src/core/commands/registry-native.ts`).

**Context.** 3004's design, section 2: `firstWindow: { messages: 20,
targetBytes: 64 KiB }` (about one screen of rows), accepted only from a
client that negotiated the domain version carrying it. Apply both caps to the
newest rows from either a provider projection or a restored durable tail
before serializing the seed; the 64 KiB budget includes encoded rows and
their metadata. Preserve message ids, detail locators and the history
boundary and truncation markers when rows or details are omitted; return no
seed if a valid bounded projection cannot be represented. The existing reads
keep their 100-message, 512 KiB window. After the first paint, request the
full window through `get_native_agent_transcript_update` with no small-window
cursor (cursors are scoped to the message and byte limits), and install it
through the current reconciliation path if the session and generation still
match. Budget for up to 64 KiB of seed plus the ordinary 512 KiB window
across the two reads. The small read uses a read-only path with checkpoint
scheduling disabled for every outcome, including empty and cached tails;
the full read keeps its checkpoint behaviour.

**Investigation.** On 2026-12-19 the control page populated D with 51
loopback Claude turns and checked a normal snapshot held 100 rows. The
fresh browser timed a rendered message independently of the composer.
Each prompt contained 46 deterministic base64 strings plus a marker. The
model echoed the prompt. Compression still benefits from each echo, so
these figures describe this workload rather than the maximum transfer.

On Linux host B (Linux x64, 16 CPUs, Core Ultra 9 285H), headless Chromium
159.0.8154.6 at 1440 × 900 used 150 ms latency, 1.6 Mbit/s down and
750 kbit/s up. Both measurements used the task 2 command above with
`--runs 3` and the same production renderer settings. The baseline used
`e451e8e1e` with the populated probe subsequently committed in `b3f802c49`.
The related early saved-preview change was still in progress and unavailable
on the target branch. Its feature branch (`e437c3a7f`) covers saved-ID
adoption in B. D has no saved ID and awaits ensure, so that preview cannot
supply D’s first row.

Times are milliseconds from the click, rounded. Bytes are Chromium's
encoded transfer sizes for each entire response. The first response also
carries session state. The second is a fallback before the change and a
full read afterwards, including unread confirmation in run 1.

| Report / run | Ensure answered | Open bytes | Open finished | Transcript bytes | Transcript finished | Composer | First row |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Before `d7cf45df` / 1 | 998 | 88539 | 1447 | 85546 | 2675 | 2244 | 2827 |
| Before / 2 | 978 | 88539 | 1429 | 85546 | 2710 | 2267 | 2813 |
| Before / 3 | 1066 | 88532 | 1510 | 85546 | 2776 | 2403 | 2919 |
| After `481d79bd` / 1 | 934 | 15898 | 596 | 85507 | 2434 | 2081 | 2562 |
| After / 2 | 937 | 15898 | 628 | 85534 | 2518 | 999 | 1044 |
| After / 3 | 1012 | 15886 | 651 | 85534 | 2594 | 1079 | 1130 |

In all three baseline visits the open answer finished 444–451 ms after
establishment, past the 250 ms wait. The separate transcript transfer
finished 103–152 ms before the first rendered row. The median first row
took 2827 ms and the two responses together cost a median 174085 bytes.

An intermediate version (report `f1a8abde`) returned 362-byte open
answers without a seed. Rows painted at 2521, 3078 and 2993 ms. The
latter two runs tried a separate small read (404 bytes) before the full
read. A regression test reproduced the budget failure with updates to
older rows. The corrected version leaves those updates to the full read,
since a cold reader has no older rows to patch.

With the fix in `06b6e774b`, the median first row took **1130 ms**,
1697 ms earlier (60%). The median open response fell from 88539 to
15898 bytes. The two responses together cost a median 101420 bytes,
including the repeated newest rows. All three open responses arrived
before establishment. In runs 2 and 3 the tab accepted the seed and
painted 1474 and 1464 ms before the full response finished. Run 1
also issued a separate state read and cleared an unread result. Unread
confirmation requires a fresh read, so that visit still painted after
the full response. The median includes all three visits. These are
single-host throttled measurements, with no independent relay timing.

**Decisions.**

- **Whether to build it.**
  - **Gate the change on the measured delay (recommended).** Avoids a second read without evidence. Requires a populated baseline. The baseline met the rule.
  - **Always shrink the first read.** Saves the experiment but risks an extra round for no gain.
- **Which first reads to cover.**
  - **Seed and direct cold reads (recommended).** Covers both the initial transfer and the fallback observed here. Requires tests of both paths.
  - **Seed only.** Simpler, but tabs without usable seeds still wait on the full transfer.

### 5. Add the focus hint, the focused cursor and the `others` cursors where a seed needs them

**Problem.** 3004's design lets a client with a held layout send
`focusedTabId` as a hint and `since: { layoutRevision, focused?: { tabId,
cursor } }`, and returns `others`, the cursor each other mounted tab's later
read would send. None of these was built, because the terminal seed did not
need them.

**Context.** The backend resolves focus from one saved layout revision: the
hint only when its revision matches and the tab is active in a visible pane;
otherwise the saved focused pane's active tab, then the first visible pane
with a valid active tab. A focused cursor is used only when its tab and
projection identity match the resolved seed. For each other mounted tab,
`others` holds only the cursor.

**Investigation.** The first-open caller has no transcript base. It starts
the seed beside layout hydration, and cached remounts already use the
conditional progressive reads. Measure how often saved and local focus
differ and whether returning views have a usable base before adding fields.
The file fixture has no seed and the terminal already resumes by cursor.

**Decisions.**

- **Whether to build them.**
  - **Only with a seed whose conditional form or whose neighbours need them (recommended).**
    - Pros: no unused contract surface.
    - Cons: a later seed may need a contract version bump of its own.
  - **Build them now.**
    - Pros: one contract change.
    - Cons: surface with no caller.

## Current state

Built by 3004 (2026-12-09): `open_environment` with the layout (conditional
form, optional `omitLayout`) and a seed for a focused plain terminal; the
terminal replays the seed only while it has no output and no resume owner,
then its own reconcile reads a delta. Task 2 now also serves the focused agent when its mapping and provider are resident.

Task 1 (2026-12-11) measured agent-focused and file-focused first visits
on the slow link. The focused composer median was 3122 ms in the original
run and 2907 ms in the five-run follow-up. The projection trace verified
four dependent requests through the accepted state and connected composer
paint. Task 2 met the three-round-trip rule and is implemented here.
Task 3 is closed without a file seed because the layout
and parallel file/draft reads take two rounds. Task 4 added a negotiated
first read for both seeded and unseeded cold visits.

## Outstanding work

- Task 5 needs evidence for a caller with a held base. Test conditional
  `unchanged` and `delta` replies against that base and reject a cursor
  whose focus, projection or generation no longer matches.
- Record before and after figures for each additional optimization.

Validation: `mise run format:check`, `mise run lint`, `mise run typecheck`,
`mise run contract:check`, the owning tests through `mise run test:files`,
and the harness's first-visit case on the slow link before and after. The
change touches `packages/protocol`, so review preparation runs
`mise run test`.

## Constraints and rationale

- `open_environment` stays a read: no session is created or adopted and
  nothing is written.
- Everything outside the first window stays reachable through history paging
  (invariant 14).
- Contract changes are additive; contract tooling owns version negotiation.
- Fake or loopback models only.

## Assumptions and decisions

### Task 1: focused fixtures as two extra environments behind a flag

Chose two more fixture environments, `switch-d` and `switch-e`, visited only
with `--focused-tabs`, over changing the saved focus of `switch-b` and
`switch-c`. One invocation then measures all three focus kinds on the same
page and link. The timing command keeps the flag opt-in for manual runs.
The scheduled `mise run test:agent:environment-switch` enables it to check
focus restoration and the heap readings for all five environments.

### Task 1: what counts as a focused tab's link

`open_environment` is attributed to the focused tab only for a focus kind it
seeded at measurement time (a terminal). For the agent and file fixtures it answered
`focused: none`, and counting it as their first link would credit the tab with
a seed it never got. Task 2 added the agent to `SEEDED_FOCUS_KINDS`.
A file tab's reads name no tab, so they are
attributed by the fixture file and worktree (`read_local_file`) and by draft
key (`get_file_draft`). The first invocation lacked this, which is why its
file chain is not used.

### Task 1: five runs, four counted

Asked for five runs to leave at least three after flake 10221, which
spoiled run 1 in both original invocations. The figures use runs 2 to 5.

### Tasks 1–3: count the responses the renderer uses

The waterfall gives a timing upper bound. For task 1, the opt-in renderer
probe follows the layout read, successful establishment, accepted
projection and connected commit. It links the cached resume's state read
to the earlier projection that made that read possible. All complete
slow-link projection traces count four dependent round trips. Adoption
overlapped the state read. The agent seed meets task 2's threshold and
stays read-only. Task 3 is closed because file and draft reads share one
wave after layout. Task 5 depends on task 2.

### Task 2: resident provider and one cold snapshot

A stored mapping alone cannot justify launching a bridge during a read.
Use the provider already in memory and the existing progressive projection
code. Read state and transcript together, suppressing checkpoint, title,
permission, usage, catalogue and recovery writes. A later normal provider
read still schedules recovery and checkpointing. The cold caller has no
token, so a successful transcript is a snapshot, possibly marked cached.
Conditional reads after it retain their normal token and delta semantics.

Version 8 of `native-sessions` keeps the version 6 command and adds the
pane revision to the agent seed and a response-only generation to ensure
and adopt. Use the result only after matching the current pane, tab,
provider session, backend instance and source generation. Allow up to
250 ms of additional waiting after establishment before falling back.
An older peer, unread confirmation, failed read or stale seed takes the
ordinary progressive path. The seed never establishes a session.

### Task 2: review fixes to the seeded first open

- A saved tab that adopts with launch options (model, reasoning, mode,
  fast mode, execution profile) never uses the seed: adoption writes those
  controls in place without moving the view generation, so a seed read
  before it would pass every identity check with the old controls. It
  reads state after adoption instead. Comparing control values was not
  chosen because the seed does not say which write it saw.
- A tab with a saved session starts its early transcript read beside
  adoption as soon as the open answer shows no views for it, or once that
  answer is later than the 250 ms seed wait. A usable seed still saves
  the separate read. Unread tabs bypass the seed, start the preview
  immediately and confirm with a fresh read after adoption. The early
  read asks for a bounded first window; a saved tail answers it only as a
  read-only preview, and a provider answer widens to the full snapshot
  after paint.
- The first open keeps its establishment marker when the seed is rejected,
  so the session-ID write-back and the launch-option clear do not establish
  the session a second time. The marker is still refused for any other
  session or generation, and cleared on deactivation or a failed read.

### Task 4: keep the first snapshot out of live synchronization

Version 9 clients request the 20-row, 64 KiB window explicitly. Project
the provider at that boundary to keep its paging cursor valid and apply
the same limits to saved rows. Leave 2 KiB for metadata and check the
whole encoded transcript update. Fall back when even one valid update
cannot fit. The ephemeral projection bypasses cache publication and
checkpointing. The tab gives the rows a frame, then forces the live
snapshot without a token and checks the generation before merging it.
The full read owns recovery. An unread confirmation needs current provider
evidence and keeps its original full read.

### Task 4: review fixes to the widening read

Review found two gaps in widening the first window.

- **A restarted provider blanked the saved rows.** A first read answered
  from the saved tail left the normal window with no base. The forced full
  read then had no recovery guard against a restarted Codex bridge's empty,
  cached, incomplete preview. Chosen: the saved-tail first read installs the
  whole tail as the normal window's base, as a normal first read already did.
  A cached view is never checkpointed. The alternative, keeping displayed rows
  in the renderer across any pending full snapshot, would also hide genuine
  empty answers, which the backend guard already tells apart.
- **The reader's row moved.** A browser test held the full read, scrolled up
  and released it. On desktop the row settled 16 px lower: list prepend
  compensation counts only the new rows, not the old first row's new top gap.
  Chosen: the hook reports `transcriptWidening`, and the tab holds a reader
  who left the newest rows with the same held-place restoration a history page
  uses. A reader still following is not held, so follow stays armed.

## Related

- [Manual-test checklist](../manual-test/7568-manual-test-checklist.md#transcripts-observation-and-bandwidth) for task 4's two-machine comparison.
- [interaction-timing.md](../../development/interaction-timing.md): the harness.
- [federation.md](../../architecture/federation.md): node scopes, where the seed slot lives.
- Flake case [10221](../../tests/flaky-tests/native-agents-and-transcripts/10221-environment-switch-first-agent-open-not-ready.md).

## Replaces

UI performance plan item 3005, retired with `plans/` on 2026-12-09
(`git show 57152c1e1:plans/ui-performance/3005-open-environment-agent-and-file-seeds.md`).
