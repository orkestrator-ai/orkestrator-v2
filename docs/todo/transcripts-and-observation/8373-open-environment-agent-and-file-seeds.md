# open_environment: agent and file seeds, and a smaller first transcript window

## Task analysis

Analysed 2026-12-09 against `main` at `57152c1e1`. Moved from UI performance
plan item 3005 (not started) when `plans/` was retired; the plan item, its
parent 3004 and the report behind them are in Git history
(`git show 57152c1e1:plans/ui-performance/3005-open-environment-agent-and-file-seeds.md`,
`git show 57152c1e1:plans/ui-performance/3004-experiments.md`, Notes "PL-5",
and `git show 57152c1e1:docs/reports/2026-12-07-ui-responsiveness.md`,
finding PL-5). Item 3004 built the PL-5 read for the case the harness
measured, a focused plain terminal, and took that tab's first paint on a slow
link from 3.3 s to 0.37 s. This file covers the rest of 3004's design. Build
each part only if a measurement shows it pays.

### Tasks

1. **Measure the focused agent tab's and file tab's first-visit waterfalls.** Status: open.
2. **Build the agent seed if its chain is at least three round trips.** Status: open (depends on 1).
3. **Build the file seed on the same rule.** Status: open (depends on 1).
4. **Add the negotiated first transcript window.** Status: open (depends on 2).
5. **Add the focus hint, the focused cursor and the `others` cursors where a seed needs them.** Status: open (depends on 2 or 3).

### 1. Measure the focused agent tab's and file tab's first-visit waterfalls

**Problem.** On a first visit, a focused agent tab adopts its session and
then reads transcript and state one after another; a focused file tab reads
the file and then its draft. Neither has been measured with the tab focused,
so nobody knows whether a seed would pay.

**Context.** The interaction timing harness's environment-switch mode
(`e2e/agent-testing/environment-switch-timing.ts`,
[interaction-timing.md](../../development/interaction-timing.md#environment-switch-mode))
records every backend request of a switch and, for each first-visit
milestone, the chain of dependent requests that ended before it painted
(`e2e/agent-testing/request-waterfall.ts`). Its fixture environments
(`switch-a`, `switch-b`, `switch-c`) focus the plain terminal `t1`. The slow
link is 150 ms latency, 1.6 Mbit/s down and 750 kbit/s up.

**Investigation.** 3004's measurement (beelink, headless Chromium
159.0.8154.6, `--production-renderer --runs 3`, 2026-12-09) found, with the
terminal focused, the agent tab (not focused) became the last thing to paint
on a slow-link first visit, at a median of 3.09 s, after a chain of four or
five round trips that begins with two `ensure_native_agent_session` calls and
then two transcript reads. The file tab painted at about 1.5–1.6 s. Medians
after 3004 on the slow link: focused terminal 268 ms, agent 2968 ms, file
1487 ms, last paint 2968 ms, 48 reads per visit. Run 1 of some invocations
fails with `SwitchFixtureNotReady (agent)`, flake case
[10221](../../tests/flaky-tests/native-agents-and-transcripts/10221-environment-switch-first-agent-open-not-ready.md).

**Decisions.**

- **How to get a focused agent or file tab.**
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

**Context.** `open_environment`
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

**Investigation.** The chain 3004 measured starts with
`ensure_native_agent_session`, which adopts the session: a write. A seed must
stay a read, so it can only carry the transcript and state of a session the
backend already holds; the adopt still runs from the tab. 3004's design for
the agent seed: `{ kind: "agent", state, transcript }`, the session state
update and the transcript read with its existing `unchanged`, `delta`,
`snapshot` or `cached` answer, reusing the separate reads' projection and
reconciliation rules. Only the focused tab's part may touch the bridge's
liveness, exactly as that tab's own read does. The seed is usable only for
the environment, layout revision, focused tab and session generation still
on screen; a missing, failed or late seed falls back to the tab's own read
with a bounded wait and no duplicate adoption.

**Decisions.**

- **Whether to build it.**
  - **Only if the measured chain is at least three round trips (recommended).**
    - Pros: the maintainer's rule of 2026-12-08, already applied to the terminal seed.
    - Cons: needs task 1 first.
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

**Problem.** A focused file tab reads the file and then its draft, two
dependent round trips before it paints.

**Context.** 3004's design for the file seed is `{ kind: "file", file, draft }`
on the same `open_environment` answer, with the same staleness and fallback
rules as the agent seed.

**Investigation.** The file tab is not on the slowest path today (about
1.5 s against the agent's 3.0 s), so its seed only matters once the agent
tab is no longer last, or when a file tab is focused.

**Decisions.**

- **Whether to build it.**
  - **On the same rule as task 2: only for a measured chain of at least three round trips (recommended).**
    - Pros: consistent with the terminal and agent seeds.
    - Cons: may close with no change if the chain is two round trips.
  - **Build it with the agent seed regardless.**
    - Pros: one contract change.
    - Cons: code for an unmeasured gain.

### 4. Add the negotiated first transcript window

**Problem.** The first transcript read is always the full 100-message,
512 KiB window: the backend rejects any other live window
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

**Investigation.** None beyond 3004's design; it was never built.

**Decisions.**

- **Whether to build it.**
  - **Only if the agent seed is built and the full window's transfer is on its critical path (recommended).**
    - Pros: the window only shortens a paint the seed already carries.
    - Cons: depends on task 2.
  - **Build it for the agent tab's own first read as well.**
    - Pros: helps without the seed.
    - Cons: changes every first read and its checkpoint rules for an unmeasured gain.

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

**Investigation.** No client uses them yet.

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
then its own reconcile reads a delta. Nothing in this file is built.

## Outstanding work

Tests each built part needs:

- An old client that asks for the 100-message window still gets it, and the
  backend accepts `firstWindow` only from a client on the domain version that
  carries it.
- A new client against a backend without the seed kind falls back to the
  tab's own reads.
- The agent seed preserves the `unchanged`, `delta`, `snapshot` and `cached`
  answers, and touches the bridge's liveness only as the tab's own read does.
- A seed for a session or generation no longer on screen is dropped, and the
  tab reads as it does today.
- For the first window: a restored 100-message tail above 64 KiB and an
  equivalent provider-backed tail check both caps, history paging and detail
  reads; requesting a seed, flushing pending checkpoints and restarting keeps
  the full recovery tail; the follow-up starts without the small cursor,
  accounts for repeated bytes and reconciles a generation change.
- Measure again and record before and after figures here: each seed and the
  first window is built with its figures, or closed with its figure.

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

## Needs verification

- The gain on a real remote connection needs two machines; a throttled
  browser against one `dev:test` profile is the agent-side proof.

## Related

- [interaction-timing.md](../../development/interaction-timing.md): the harness.
- [federation.md](../../architecture/federation.md): node scopes, where the seed slot lives.
- Flake case [10221](../../tests/flaky-tests/native-agents-and-transcripts/10221-environment-switch-first-agent-open-not-ready.md).

## Replaces

UI performance plan item 3005, retired with `plans/` on 2026-12-09
(`git show 57152c1e1:plans/ui-performance/3005-open-environment-agent-and-file-seeds.md`).
