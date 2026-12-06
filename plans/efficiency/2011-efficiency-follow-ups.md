---
id: 2011
title: "Follow-ups left by 2003, 2005 and 2008"
phase: 2
plan: "U-2 (remainder), L-1 (remainder), G-2 (remainder)"
status: done
depends_on: [2003, 2005, 2008]
blocked_by: ""
owner: "build pipeline (efficiency 2011)"
branch: "efficiency-follow-ups-85ab3b0a79b0-r1"
pr: "opened by this branch's pipeline"
updated: 2026-12-06
---

# 2011 · Follow-ups left by 2003, 2005 and 2008

- **Report:** [U. Renderer rendering and bundle](../../docs/reports/2026-12-05-efficiency.md#u-renderer-rendering-and-bundle) (U-2), [L. Background loops and external processes](../../docs/reports/2026-12-05-efficiency.md#l-background-loops-and-external-processes) (L-1), [G. Gateway and transport](../../docs/reports/2026-12-05-efficiency.md#g-gateway-and-transport) (G-2): the parts items 2003, 2005 and 2008 left open
- **Depends on:** [2003](2003-startup-bundle-and-cli-load.md), [2005](2005-pipeline-and-observer-reads.md), [2008](2008-gateway-and-terminal-per-frame-work.md) (each left the follow-up this item takes)
- **Blocks:** nothing
- **Parallel with:** everything except [2010](2010-shell-federation-selectors.md), which edits the Agent Info button this item split; see [Do not run these in parallel](0000-index.md#do-not-run-these-in-parallel)
- **Size:** M
- **Area:** `packages/protocol` logger, `apps/web` startup closure and title bar, backend reviewer polls, Electron main's leaf terminal router. Read [`docs/architecture/logging.md`](../../docs/architecture/logging.md), [`bridges/AGENTS.md`](../../bridges/AGENTS.md) and [`docs/architecture/remote-gateway.md`](../../docs/architecture/remote-gateway.md#leaf-terminals-from-the-desktop) first.

## Goal

Finish what the three items recorded as out of their scope: the two largest
avoidable parts of the renderer's first paint, the reviewer polls that still
read every side route, and the desktop's leaf terminal stream that still
reopened to change its filter. Record the flaky sidebar test the ticket names.

## Findings covered

| ID | What | Where | Evidence | Impact |
| --- | --- | --- | --- | --- |
| U-2 (remainder) | The log vocabulary (177 KB minified over 57 files) reaches first paint because `logger.ts` imports `LOG_VOCABULARY` whole, so every module that calls `createLogger` brings every area. `AgentInfoButton` and its panels (57 KB) load with the title bar. | `packages/protocol/src/logger.ts`; `apps/web/src/components/layout/AgentInfoButton.tsx`, `AgentInfoButton.panels.tsx` | measured by 2003 (its Notes) and again here | Medium: about 10 % of the closure |
| L-1 (remainder) | A reviewer's poll answers pending interactions, then reads the status unconditionally, so an unchanged session still costs every side route (4 requests for Claude, 3 for Codex). | `apps/backend/src/core/agent-branch-runner.ts` (`observe`); `review/service.ts` (step poll); `build-pipeline/review-fanout.ts` (consolidation, partly done by 2005) | measured (workload `p`, `claude-revisions-unchanged-sequential`) | Medium per reviewer: every active reviewer polls on the pass cadence |
| G-2 (remainder) | Electron main's leaf terminal router reopens its fallback stream to change its filter, so every terminal on it reads its snapshot again. | `apps/desktop/electron/terminal-output-router.ts` (`applyStream`) | traced by 2008 | Low: the stream carries output only while a leaf's terminal WebSocket cannot |
| (test) | `HierarchicalSidebar.test` "hidden homes keep project attention…" fails under some `--randomize` seeds. | `tests/unit/components/HierarchicalSidebar.test.tsx` | reproduced: 6 of 30 seeds | Test suite only |

## Work

- [x] Re-open each cited site on the current tree and record drift in Notes.
- [x] **Baseline, closure.** Build with a manifest at the branch's base and record the closure with `apps/web/scripts/startup-closure.ts`.
- [x] **Logger: per-area registry.** The logger reads areas from a registry (`log-areas.ts`). `logger-core.ts` is the logger without the vocabulary; `logger.ts` registers every area and re-exports it, so the backend, Electron, bridges, CLI and tests are unchanged.
- [x] **Renderer vocabulary.** `apps/web/src/lib/logger.ts` loads only the renderer's areas (`log-vocabulary/renderer.ts`) with a dynamic import and holds entries for areas not yet registered, bounded by count and encoded bytes. The request starts after the first committed application frame. Renderer code imports `@/lib/logger`.
- [x] **Remove the other static paths to the vocabulary** from first paint: `log-policy.ts` (move `logDetailAreas` to `log-detail-areas.ts`), essential event eligibility (use the renderer registry, while projection and labels use the shipped vocabulary), `backend-profile.ts` (register its own `contract` area).
- [x] **AgentInfoButton.** Show only the trigger at first paint; load the popover and its panels on hover, focus or the first click, with a stable busy trigger that a second click or Escape cancels, and a dismissible failure next to the trigger.
- [x] **Closure guard.** List the vocabulary, `logger.ts`, the popover and the panels as on-demand modules, and lower `STARTUP_BUDGET` to the new graph size.
- [x] **Baseline, reviewer polls.** Add reviewer cases to workload `p` that go through the new path where it exists and the earlier order at an older root; record both.
- [x] **Reviewer polls.** One helper, `observeUnattendedSession` (`build-pipeline/pass-observation.ts`), starts the status read beside the interaction snapshot and reads again, fresh, after answering anything. `AgentBranchRunner.observe` (every branch host), the Multi Review step poll and the consolidation pass use it; `resolveUnattendedInteractions` resolves to the number answered.
- [x] **Leaf terminal router.** Change the open fallback stream's filter with `set_terminal_stream_events` once the leaf has named the stream; keep the reopen for a leaf that names none and for a change that does not apply.
- [x] **Flaky test.** Find the cause, fix it, record the case with a claim.

## Tests

- [x] `logger-deferred.test.ts`: held entries are written in order once the vocabulary arrives; registered areas are never held; the hold is bounded and the drop reported; a failed load passes entries through; a filtered level holds nothing; throttled entries are counted; an unknown area after completion is reported as such.
- [x] `log-vocabulary.test.ts`: the renderer set has the same definitions as the full vocabulary and contains every `web.*` area plus the shared ones the renderer uses.
- [x] `startup-closure.test.ts`: first paint reaches none of the vocabulary, `logger.ts`, the popover or the panels, and stays within the lowered budget.
- [x] `AgentInfoButton.lazy.test.tsx`: covers cancelling a cold open by click or Escape during a turn, retaining focus across the load, a dismissible load failure, and instant open after preload. `AgentInfoButton.test.tsx` covers the lifecycle (nothing mounted before first use, kept after closing).
- [x] `pass-observation.test.ts`: the reviewer helper's order, the fresh read after answers, the full read for a provider that cannot join, and a dropped read without an unhandled rejection.
- [x] `state-revision.test.ts`: a reviewer poll over an unchanged session on a bridge with revisions makes one conditional request and no side-route read (Claude and Codex); a bridge without revisions keeps the full read; an approval raised between polls is denied within the 2 s window and the status is read after the answer; interaction-only reads still never hit the tab-facing state route.
- [x] `harness.test.ts`: workload `p`'s reviewer cases pinned.
- [x] `terminal-output-router.test.ts`: widen and narrow in place; one change in flight; stale, refused and failed changes reopen; an unanswered change is abandoned at its deadline; an older leaf (no id) reopens after the id window; a change soon after the open waits for the id; no `updateStream`, no in-place change; a terminal that returns to SSE during an update reconciles even if its filter already carried it.
- [x] `terminal-output-routing-gateway.test.ts`: against direct and relayed leaf gateways behind a proxy that refuses the terminal WebSocket, a second terminal joins the open fallback stream in place: one stream, one `set_terminal_stream_events`, no reconcile for the terminal already on it.
- [x] `relayed-events-electron.spec.ts`: a headed desktop scope reaches two real leaf PTYs through one fallback stream when the proxy refuses the WebSocket.
- [x] `lazy-startup-dialogs.spec.ts`: checks browser timing for the vocabulary request and exercises the cold Agent Info trigger and its local error.
- [x] The sidebar suite under 30 `--randomize` seeds.

## Invariants to keep

- No tab-facing route is polled from a background loop: a reviewer's interaction read joins only an observation already in flight ([AGENTS.md](../../AGENTS.md), Codex bridge).
- Approval timeouts are unchanged: the interaction gate's 100 ms budget and the pass cadence are untouched, and a poll that answered something reads the status after its answers.
- A bridge that has not reported revisions gets the read it always got.
- Terminal output is a hint over the leaf's snapshot: every path change that may have lost output still asks the renderer to reconcile, and a filter change the leaf did not confirm reopens the stream.
- A `set_terminal_stream_events` change is sent only with the credential that opened the stream.
- No log entry is silently lost while the renderer's vocabulary loads: it is held, or counted as dropped and reported.
- Logs stay content-free; the held queue holds only what the entry already carried.

## Decisions

1. **How the renderer avoids the vocabulary at first paint.**
   - A registry the logger reads, filled by `logger.ts` for every non-renderer process and by a dynamic import of the renderer's areas in the browser (recommended, implemented): the renderer keeps event validation and the same API; nothing outside the renderer changes. Con: entries logged before the chunk arrives have to be held.
   - Drop event validation in the renderer: the smallest change. Con: a mistyped event reaches the log as written, and the vocabulary stops being the review point for renderer lines.
   - Pass each area's spec to `createLogger` at the call site: no global registry. Con: touches every one of the 132 renderer callers and every other caller too.
2. **Entries logged while the vocabulary loads.**
   - Hold them, with their time, and write them in order once registered; bound the hold at 256 entries and 256 KiB and report what was dropped (recommended, implemented): nothing is lost silently and memory is bounded.
   - Write them at once without validation: no queue. Con: the one window in which a bad event could slip past the check is the startup window, where most new renderer lines are.
   - Drop them: simplest. Con: loses startup diagnostics.
3. **Which areas the renderer loads.**
   - An explicit list (`log-vocabulary/renderer.ts`) with a test that every `web.*` area is in it (recommended, implemented): a new renderer domain cannot be forgotten, and shared areas the renderer uses are named.
   - Derive the set from the `web.` prefix: no list. Con: misses `terminal`, `environment`, `contract` and `logging`, which the renderer also uses.
4. **How the Agent Info button defers its code.**
   - Lazy-load the whole popover behind a light trigger, preloaded on hover or focus, with a busy trigger on a first click (recommended, implemented): 44 KB leaves first paint and a normal open is instant. Con: a first click on a cold cache shows a short busy state.
   - Keep the popover eager and lazy-load only its panels: smaller change. Con: the stateful popover (most of the bytes) stays at first paint.
5. **Where the reviewer poll's read order lives.**
   - One helper beside `observePipelinePass`, with hosts reporting how many requests they answered (recommended, implemented): the eight hosts keep one line each, and the pipeline pass, reviewer polls and consolidation share one reasoning.
   - Change each host's poll separately: no shared signature change. Con: eight copies of the fresh-read rule to keep right.
6. **Where the desktop router's in-place change lives.**
   - In `TerminalOutputRouter`, mirroring the browser client's rules, with the command injected by `BackendHttpClient` (recommended, implemented): small, testable without a gateway, and older leaves keep the reopen.
   - Share one implementation with `apps/web/src/lib/native/node-transport.ts`: one copy of the rules. Con: the two hold different state (per-route paths and a socket in main, per-listener streams in the browser), so a shared module is a larger refactor than this item.
7. **The flaky sidebar test.**
   - Reset the remembered project tabs in the suite's `beforeEach` (recommended, implemented): the failure was one test's state reaching another; the product behaviour (a project returns to its last tab) is intended.
   - Clear remembered tabs in the product when a project is hidden: would also pass. Con: changes behaviour a user relies on to fix a test.

## Done when

- [x] First paint loads neither the vocabulary nor the Agent Info popover, and the closure guard's budget is the new graph size plus a small margin.
- [x] A reviewer poll over an unchanged session on a bridge that reports revisions makes one conditional read and no unconditional side-route read; a bridge without revisions keeps the full read.
- [x] The leaf terminal router changes its filter in place on a current leaf and reopens on an older one.
- [x] The flaky case is recorded, fixed and verified.

## Validation

Focused checks, as for a pre-review worker: `bun fmt --check` on the touched
files; `mise run guards`; the web, protocol, backend and desktop typechecks;
the owning tests through `mise run test:files`. Review preparation runs
`mise run test`; `mise run test:agent:electron` and `mise run test:browser`
are not needed (no Electron window, preload or IPC change, and the button's
browser flows are covered by its component tests).

## Needs live evidence or user approval

None.

## Notes

### Drift (re-opened 2026-12-06 at `587da8f8c`)

- **U-2.** As 2003 recorded: the vocabulary sat in the `domain-adapter-usage-ring`
  chunk (193,006 bytes) and reached first paint through three static paths, not
  one: `logger.ts` itself, `configStore` → `app-config-defaults` → `log-policy`
  (for `logDetailAreas`), and `logger` → `log-essential` →
  `log-essential-labels`. `backend-profile.ts`, which the gateway client
  imports, also imported `logger.ts`.
- **L-1.** As 2005 recorded: `AgentBranchRunner.observe` answered interactions
  and then read the status; so did Multi Review's step poll in
  `review/service.ts`, which 2005's note did not name. Consolidation already
  started its read beside the snapshot.
- **G-2.** As 2008 recorded: `applyStream` closed and reopened on every set change.

### Figures

Startup closure (`bunx vite build --manifest`, then
`bun scripts/startup-closure.ts <outDir>`, from `apps/web`):

| | Chunks | JavaScript bytes | Gzip bytes |
| --- | --- | --- | --- |
| Before (`587da8f8c`) | 125 | 3,066,306 | 962,865 |
| After | 128 | 2,775,865 | 880,127 |
| Change | +3 (on demand) | −290,441 (−9.5 %) | −82,738 (−8.6 %) |

- The renderer's areas load as their own chunk (47,563 bytes); the full
  vocabulary now loads only with Settings (the log-detail list needs every
  area). Neither is in the closure.
- The Agent Info popover chunk (44,051 bytes) is out of the closure;
  `renderer-entry` fell from 1,364,400 to 1,249,701 bytes.
- The closure guard's source graph: 1,031 modules and 8,625,584 source bytes
  before, 946 and 8,096,561 after. `STARTUP_BUDGET` went from
  `{ modules: 1_050, sourceBytes: 8_760_000 }` to
  `{ modules: 965, sourceBytes: 8_230_000 }`.

Workload `p` (`mise run efficiency:baseline -- --workloads p`, before with
`--root` at `587da8f8c`), 20 counted passes after warm-up:

| Case | Requests per poll, before | After | Side-route reads, before | After |
| --- | --- | --- | --- | --- |
| Claude reviewer, revisions, unchanged | 4 | 1 | 60 | 0 |
| Codex reviewer, revisions, unchanged | 3 | 1 | 40 | 0 |
| Claude reviewer, revisions, state moves | 4 | 4 | 60 | 60 |
| Claude reviewer, no revisions | 4 | 4 | 60 | 60 |
| Claude, earlier order (`sequential`, kept as reference) | 4 | 4 | 60 | 60 |

The conditional reads were 20 in both runs; the unconditional state read
stays only where the bridge reports no revisions.

Flaky sidebar test: 6 of 30 seeds failed before the fix (1, 2, 5, 11, 20,
21); 30 of 30 pass after. Case
[10122](../../docs/tests/flaky-tests/web-ui/10122-sidebar-remembered-project-tab-leaks-between-tests.md).

### Changes outside the cited files

- `tests/source-guards/baseline.json`: the `whole-portal-state` entry moved
  from `AgentInfoButton.tsx` to `AgentInfoPopover.tsx` with the
  `useFederation()` call it counts; item 2010 still removes it. Its
  citation in [2010](2010-shell-federation-selectors.md) now names the new file.
- `.oxlintrc.json` and `tests/source-guards/raw-console.ts`: the console
  exclusion follows the logger's console sink to `logger-core.ts`.
- References to the split button in `docs/architecture/recurring-work.md`,
  `docs/architecture/version-compatibility.md`, three to-dos and a backend
  comment now name `AgentInfoPopover.tsx`.

### Visual change

The only visual change is the busy state of the Agent Info trigger while
its code loads after a first click: the existing pressed ("open") trigger,
with `aria-busy`. It was rendered from the real component with the built
stylesheet; the live app shows it only for the length of one chunk fetch.

## Work log

- 2026-12-06: created and built from the "Efficiency 2011" ticket.
