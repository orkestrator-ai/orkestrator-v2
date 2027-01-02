# Build pipeline view

> **Names.** Rework runs after Verify finds the ticket unmet, under the Build
> step's model. Address Findings runs after review reports findings, under the "Address
> review findings" setting; Multi Review's step of that name is the same job.
>
> Stored and transmitted values use the same names (`rework`, `reworking`,
> `address-findings`, `addressing-findings`). Records older builds wrote with
> `fix` and `address` are rewritten once by a storage migration
> (`storage/workflow-vocabulary-upgrade.ts`), where "fix" meant Rework in a
> pipeline but Address Findings in a Multi Review. Package preparation is not
> Rework: it has its own `package-preparation` and `preparing-package` values
> (see [Stage table and the built-in template](#stage-table-and-the-built-in-template)).
> Public names (coordinator
> tools, CLI wire fields, graph templates) use the same words since task 3 of
> [4740](../todo/cross-cutting/4740-workflow-vocabulary-stage-two.md) (2026-11-18).

Status: Living. Checked against the branch that introduced the pipeline flow
graph (2026-10-26), the branch that made restarts rewind (2026-10-27), the
node-face and live-usage follow-up (2026-10-27), and the rewind follow-ups
(code rewind, Address from the round's report, package-only restart;
2026-10-28), the shared review routing (2026-10-29), read-only reviewers
with the Git guard (2026-10-29), per-stage instructions (2026-10-29),
reviewer lenses (2026-10-29), the CLI's `build launch` (2026-10-29), the
header's key information panel (2026-11-01), delivery policies (2026-11-02),
per-worker mailboxes (2026-11-03), the Notes step (2026-11-04), and stopping
one reviewer (2026-11-05).

The build pipeline tab shows the pipeline as a left-to-right flow graph across
the top and an inspector for the selected step below it, like the Multi Review
tab. The old PIPELINE stage list (`PipelineStageRail`) is gone.

## Terms

- **Build pipeline**: the durable workflow (build, review, fix, verify, PR,
  conflict resolution) this tab shows.
- **Pipeline environment**: an environment a build pipeline created and runs
  in. A ticket's Build button, the Features view, `start_build_pipeline`, the
  CLI's `build launch` and the New environment dialog's "Pipeline" option all
  make one. The sidebar marks it with the pipe icon (`PipeIcon.tsx`). It is
  never interactive: every stage prompt carries the unattended policy. One
  request may wait: in a pipeline a coordinator started, a step's plan waits up
  to an hour for that coordinator (`planWaiting`, shown as **Plan waiting**),
  who accepts it or sends it back
  ([coordinator.md](coordinator.md#reading-and-answering-a-workers-plan)).
- **Prompt environment**: an environment that runs one prompt, from the New
  Environment dialog's "Task" or "Interactive" option or a coordinator's
  `launch_environment` (Task unless it asks for Interactive). Review and the PR are started by hand or by a
  coordinator.
- **Interaction mode**: whether a prompt environment's agent may talk with the
  user (`interactionMode`, `@orkestrator/protocol/environment-interaction`).
  `task` (the dialog's "Task") runs the opening prompt without asking
  questions, then stops and waits. `interactive` (the dialog's "Interactive")
  may ask questions from the start. The backend adds a system-instructions
  frame to the first native prompt, including one sent manually after setup,
  and to prompts supplied to terminal launches. Native transcripts strip the
  frame. An opening provider slash command is refused with guidance to send a
  regular prompt first. Later commands receive their original arguments. During
  the opening native Task turn the backend declines input requests and uses the
  normal authorization policy. Codex displays async questions from that turn as
  ordinary text. Grok Terminal requires an explicit switch to Native to start
  with a prompt or attachments. The dialog explains that prompts typed later
  into a terminal follow that CLI's interaction settings.
  A Task environment's agent also never switches itself into plan mode, on the
  opening turn or a later one, whoever sent it; a person can still choose Plan
  in the tab. Starting a Task in plan mode is refused. In an environment without
  a mode, a pipeline's included, the same holds for every turn no person sent
  ([agent-engines.md](agent-engines.md#plan-mode-and-unattended-turns)).
  Environments created without a mode receive no frame.

The New environment dialog offers "Pipeline", "Task" and "Interactive" and
says under them which kind of environment each creates and whether it is
interactive. It opens on the choice the project last created an environment
with: after a successful create the dialog patches the project's
`lastBuildIntent` (`patch_repository_settings`), and the next opening starts
there unless a carried form (a machine switch or saved draft) names its own.
Pipeline is remembered only where the dialog can launch one; otherwise, and
for a project with nothing recorded, it opens on Task. A whole-record
repository settings save keeps the stored value, and the field is left out of
the public settings revision. Internal names still say "feature build" (`BuildIntent =
"feature" | "task" | "interactive"`, `createFeatureBuild`, the
`create_feature_build` command, `featureBuildRequestHash`, the
`feature-build.*` log events): they are persisted or part of the backend
contract, so they were not renamed.

## Sidebar activity and completion

The backend stores the pipeline activity source on each environment. The source
is working while any of that environment's pipelines has agents in flight.
A transcript stall warning normally clears the working ring. It stays visible
when the warned session is running and the supervisor is still waiting for its
background work or continuation. The stage keeps its transcript warning.
Completion and failure can raise unread attention when work ends. A cancel,
pause, stall, or deletion alone does not raise completion attention.
A pipeline that ends while its stored source is idle rings its end once, keyed
by its record. The source can be idle because the pipeline was stalled, or
because its working write never reached storage (the backend remembers which
environments it confirmed working). When the source did reach working, the
working-to-idle edge rings instead, so an end never rings twice.
On either path, a completion replaces the unread failures of the tabs that
pipeline ran and, once no pipeline of the environment is still failed, the one a
pipeline recorded
([unread-attention.md](unread-attention.md#when-a-success-replaces-a-failure)).

On a debounced pipeline change, the backend reads the changed record and
reconciles its previous and current environments. A changed record with agents
in flight establishes that its current environment is working. For other
affected environments, the backend reads their current pipeline records before
deciding activity. That read includes changes whose local event is still queued
and changes made by another backend. Observations and activity writes are
serialized, so a completion saved during a working write is processed afterward.
Startup, retry after failure, and the 30-second sweep reconcile all records.
An event that arrives before startup reconciliation succeeds runs the full pass.

To-do 8308 task 1 is done (retired 2026-11-18). In the
[100-environment SQLite fixture](../../apps/backend/src/core/build-pipeline/activity.test.ts),
one pipeline change fetched one record and read one environment, down from
100 environment reads. A change to working made no pipeline listing. A change
to complete listed only the affected environment's pipelines. The separate
recovery sweep still listed 100 pipeline records and read 100 environments.
The measurements count calls at the observer's storage boundary. The scoped
listing filters decoded records and copies the matching environment's records.
The single-record lookup reuses decoded records on a warm revision and reloads
the control store after another
connection changes its revision, as covered by the
[storage read accounting tests](../../apps/backend/src/core/storage/read-accounting.test.ts).

## Starting a build

Every launcher sends only what the user explicitly chose, and the backend fills
the rest in one place:

| Launcher | Command | What it sends |
| --- | --- | --- |
| Build buttons (Kanban, Features stories, Linear, GitHub) | `launch_ticket_build`. A Kanban or Linear build on another machine, or from a leaf's workspace, goes to the window's command node with that machine's `nodeId`; the command node admits it and the destination runs it ([admission](backend-operations.md#ticket-build-admission)) | Source identity and revision, comment selection and explicit launch choices |
| Kanban Create & Build | `create_complete_ticket` | Complete draft and local build choices. See [ticket recovery](backend-operations.md#complete-tickets-and-ticket-builds) for machine handoff |
| Legacy whole-plan clients | `start_feature_plan_build` (`features/plan-build.ts`) | The feature plan id |
| CLI `build launch`, coordinator | `build.launch`, `start_coordinator_build_pipeline` / `start_controller_build_pipeline` | Their request; a coordinator build must name a ticket in the project and is linked to it (`source: kanban`, [coordinator](coordinator.md#launch-defaults)) |

**Settings → Defaults → Default build model** selects the agent and its platform
model for new environments and the Build step, including coordinator launches.
Repository settings override app settings field by field. A launch can override
the selection for one run. Reviewers and later steps keep their own action
defaults. A platform that cannot run pipeline steps (Antigravity) can still be
chosen for new environments; the pane then names the agent the Build step falls
back to (`defaultBuildPipelineAgent`).

On upgrade, each app or repository's former **New environments** selection
sets that tier's agent and any model, reasoning level or speed it specified
(`migrateBuildDefault`). Disabled platforms are ignored and their entry is
discarded. A pre-tier repository `defaultModel` stays on the agent it was
paired with before the promotion, and an OpenCode selection keeps its provider
in a derived allowlist. The next config write drops the old entry, and the
flat repository `actionDefaults` key, so later edits to the build model take
effect. The same upgrade runs on a leaf node's inherited command-node settings
and in the Settings editors, so a value from an older node shows and saves as
the build default rather than being written back over an edit.

All launchers apply `buildPipelineInputWithDefaults`
(`coordinator/launch-defaults.ts`), which is documented at the top of
`build-pipeline/launch.ts`: an explicit step replaces the saved one, a step with
no agent keeps the saved selection, and the review step is always the first
reviewer. A saved row pins only a model its action or saved reviewer names
itself; a model inherited from the platform's own setting is left out, so the
stage resolves it when it starts and gets the same unoffered-default swap a new
session gets (a Codex default a ChatGPT login does not offer runs on the live
list's first model, for that stage only). A launcher may still resolve the same
defaults to display them (`@orkestrator/protocol/build-pipeline-defaults`);
panels that resolve rows against the catalogue fill the inherited model back in
before catalogue resolution (`buildPipelineLauncherDefaults`). The New
Environment feature launcher submits these concrete choices even with
Customize models off, so it relies on the renderer catalogue fallback, not
the stage-time unoffered-default swap. The Build dialog also submits concrete
choices. The ticket snapshot, source
link and naming prompt come from the mappers in
`@orkestrator/protocol/build-pipeline-tickets`.

`start_feature_plan_build` formats the stories, creates the ticket, claims the
plan, starts the pipeline and records the link, compensating on failure: a claim
is released only while no pipeline is linked, and a new ticket deleted only
while no pipeline record holds it. A plan claimed by a launch that stopped
midway reuses that claim's ticket. Reusing the Codex planning environment
keeps its worktree, while the Build step uses the default build model unless
the caller chooses another agent.

## Shared flow graph

Multi Review and the pipeline draw with the same components in
`apps/web/src/components/flow-graph/`:

| File | What it owns |
| --- | --- |
| `flow-graph-model.ts` | Node and edge state vocabulary (`FlowNodeState`, `FlowEdgeState`, `flowEdgeState`), `summarizeFlowEdges`, `defaultFlowSelection`, `latestActivityAt`, edge paths (`flowEdgePath`, `bypassEdgePath`), node heights (`flowNodeHasRuntimeRow`, `flowNodeHeight`), `FlowGraphGeometry`. |
| `FlowGraph.tsx` | Node faces (state colours, icon, title, runtime, detail or first error line, severity chips, validation chips, an extra row), error tooltips, hand-drawn SVG edges and ports, column labels, the stacked column below 960 px with its sticky zoom controls, keyboard navigation, fullscreen, the height divider. |
| `FlowViewport.tsx`, `flow-viewport.ts` | Zoom and pan maths and the viewport hook (Ctrl/⌘ + wheel, trackpad and touch pinch, drag to pan, opt-in Fit), the zoom controls and divider. |
| `FlowInspector.tsx` | The inspector frame: the tab panel the nodes control, and its header (icon, title, status pill, tokens, actions). |
| `stores/flowGraphViewStore.ts` | Renderer-only view state per workflow: zoom and pan (at most 50) and whether the graph is collapsed (at most 50). Never sent to the backend. |
| `stores/flowReaderStore.ts`, `FlowOverview.tsx` | Where the reader was in each overview (at most 50 views): the pinned step, each step's inspector tab (at most 32) and the overview's scroll offset, separately for the expanded and collapsed graph. Kept in session storage, so it survives a window reload; `FlowOverviewScroll` saves the offset once scrolling settles and puts it back once the content is tall enough. Renderer-only; a remembered step applies only while the run still has it. |

A workflow supplies the nodes in keyboard order, a layout function from width
to geometry, the edges, ports and the stacked stages. Multi Review keeps its
own five-column layout (`multiReviewFlowLayout`) and looks and behaves as
before. The shared zoom controls offer Fit when a graph passes `fitControl`. There is
no separate button: the zoom level toggles, fitting the graph when it reads
100% and resetting to 100% otherwise. Fit zooms out, never past 100% in and
never below 20%, until the whole wide graph shows in its viewport, or the
stacked column in the panel that scrolls it, and scrolls back to the start. The pipeline turns it
on, since its unrolled passes grow the line without bound. Multi Review leaves
it off: it removed Fit in #1199 and its browser suite asserts it stays gone.

A graph hidden by a pane switch keeps its size and its overview's scroll
offset. `useMeasuredWidth` and `useMeasuredHeight` keep their last value when
a hidden pane measures 0 (so zoom and pan are not reset on a switch), and
`useScrollOffsetAcrossHide` (`apps/web/src/hooks/`) puts back the offset of a
scroller that is, or holds, a container query container: Playwright WebKit
resets such a scroller to the top across `display: none`. The Multi Review
inspector's transcript tail and the Multi Review, pipeline and Graph Run
overviews use it; where the browser keeps the offset, the restore writes the
value already there. Whether desktop Safari and iOS Safari behave like
Playwright WebKit here has not been checked.

The same engine behaviour is reached without a hide when an ancestor of such
a scroller changes its `display`: WebKit rebuilds the boxes beneath it and
puts the scroller back at the top, firing an ordinary `scroll` with
`scrollHeight` unchanged. A width change alone does not do it, and a scroller
with no container query keeps its offset either way (an engine-only page,
Playwright WebKit build 2388, 2026-11-11). The Multi Review package step met
it when "Publish validation" switched its split from a flex column to a grid,
which lost a package reader's place at 1600 px (to-do 6960, retired
2026-11-11). The split now turns the column into a row instead
(`MultiReviewTab.tsx`), so `display` never changes. Lay out around a
container query scroller by changing `flex-direction`, grid tracks or sizes,
never `display`; `e2e/MultiReviewPackageLayout.spec.ts` covers the package
reader and passes in Playwright WebKit.

### The Multi Review graph

`MultiReviewFlowGraph.tsx` draws review package, reviewer panel,
consolidation and Fix left to right (`multiReviewFlowLayout`, edges from
`multiReviewFlowEdges`; a finished source takes its edge style from its
target), with `MultiReviewInspector.tsx` below:

- **Zoom.** 20% to 200% with −, the level (reset to 100%), + and Fullscreen;
  Ctrl/⌘ + wheel, a trackpad pinch, Safari's `gesture*` events and a
  two-finger touch pinch zoom around the pointer, while a plain wheel scrolls
  the page. The stacked layout (below 960 px) has the same controls in a
  sticky row with 44 px targets and keeps its own view (workflow id plus
  `stacked`). Real trackpad, Safari and phone gestures are checked by hand
  only; the browser suite uses synthetic events.
- **Failed nodes** show their error joined onto one line (`errorFace="joined"`),
  with the whole text as the accessible description and a tooltip that also
  opens on keyboard focus.
- **Transcript tails.** Every node has one. Reviewers read
  `getMultiReviewReviewerTranscript`; preparation, consolidation and Fix read
  `get_multi_review_step_transcript` (at most 100 messages and 256 KiB, a
  session-scoped `knownSourceToken`, `unchanged` answers). A tail reads on
  selection and on each workflow checkpoint, and polls only while its node is
  live, the window visible and the tab active. A session several steps share
  is read only for the step using it now (`multiReviewStepSessionAccess`).
- **Queue position.** A pending reviewer shows "queued · #3 of 7" or
  "starting" from `admissionState` and `queuePosition`
  (`review/fanout-admission.ts`). They are observations and can trail the
  scheduler by one admission; there is no expected start time.
- **Findings so far.** `mergeReviewerFindings` lists accepted reports' issues
  plus `report_finding` rows (`reviewer.provisionalFindings`), deduplicated by
  file, line and title, marked "provisional" while the reviewer runs and
  "unconfirmed (reviewer failed)" or "(reviewer stopped)" if it ended without a
  report. The accepted report replaces them, consolidation never reads them,
  and they are removed once the workflow is `interactive` or `completed`. A
  staged finding lives in memory until the next review pass records it, so one
  staged when the backend stops is lost.

Selection, zoom and pan are view state and never reach the workflow; no node
state comes from a transcript tail. The reviewer fields `admissionState`,
`queuePosition` and `provisionalFindings` exist only while a review runs, and
an older backend's or renderer's strict validator rejects a workflow that
carries them, so a downgrade affects only a workflow mid-review.

## The pipeline graph

`pipelineFlowModel` (`components/build-pipeline/pipeline-flow.ts`) projects the
pipeline record onto nodes and columns. Nothing about a node's state comes from
a transcript.

- **Line.** Ticket, Setup, then every session in the order it ran, then the PR.
  Package preparation and the validation run make a Prepare node; fan-out
  reviewers of one pass share a column, followed by Consolidation; Address Findings,
  Verify, Rework, PR and conflict resolution are one node each. A repeated pass
  is a new node to the right ("Review 2", "Verify 2", "Rework 2"), never a loop
  back, so the whole history is on the line. Sessions a restart superseded
  are one greyed "Previous attempt" node instead (see
  [Restarting a step](#restarting-a-step)); live numbering skips them.
- **Earlier validation.** The record's `validationRun` is only the current
  pass's. When a failed Verify starts the next round, or a review retry
  prepares a new package, the old run's summary moves to `validationHistory`
  (newest 20: per command its status, exit code, duration and waiting time, no output).
  Each summary sits on the Prepare node of the session that planned it (the
  newest session started before the run), or on a Prepare node of its own
  after a Build that wrote the plan; inside an expanded "Previous attempt"
  when that session was superseded. Its Tests view is read-only and has no
  command output.
- **Ahead.** Steps the pipeline will definitely reach are drawn faded
  (`placeholder`): Build, Prepare (fan-out or a configured preparation model),
  the reviewers or Review, Consolidation (fan-out), Verify, PR and PR status.
  Address Findings, Rework, conflict resolution and extra review passes appear
  when they start. During local resolution the next PR attempt is drawn ahead.
  A finished or cancelled pipeline has nothing ahead.
- **After review.** This and the next two items describe the order with full
  validation before review; the [default order](#a-build-that-tests-after-its-fixes)
  goes to Test where they say Verify. One rule routes both review paths (`stageAfterReview` in
  `build-pipeline/service-helpers.ts`): the accepted report, a single
  reviewer's or the panel's consolidated one, goes to Address Findings when it has
  issues or test coverage gaps, and straight to Verify when it has neither. So
  a clean pass is followed by Verify on the line, with no Address Findings node,
  unless the round's recorded validation failed and the pre-existing repair
  switch (below) is on: then a clean review goes to Address Findings too, so
  something tries to fix those failures (`recordedValidationFailed`). The
  fan-out opens the next stage before it drops `reviewFanout`, so a crash in
  between never leaves `reviewing` with nothing to drive it.
- **Address Findings → Verify.** Address Findings submits a typed `address-findings-result` and Verify reads
  it as an evidence frame, not the Address Findings session's last assistant text
  ([review preparation](review-preparation.md#the-address-findings--verify-handoff)). The
  accepted result is kept, bounded, on the Address Findings session (`addressFindingsResult`, marked
  by `addressFindingsReportKind`), and the Address Findings inspector shows it above the
  transcript as a collapsed "Address Findings report": complete or incomplete, files,
  checks (failed ones counted) and entries left out after a
  [refused report](review-preparation.md#a-refused-fix-report), then the summary, those
  entries, checks, files, notes and limitations (`PipelineAddressFindingsReport.tsx`). Its submission status reads as for
  the other typed stages. An Address Findings session from before the typed handoff has
  no report there either, and Verify is told none is available. A round with no Address Findings
  (a clean review) gives Verify no report.
- **Pre-existing failures.** With Settings → Review's "Address Findings also
  fixes pre-existing test failures on the base branch" switch on (the default
  since 2026-12-03), Address Findings also tries to repair recorded failures
  labelled `pre-existing`, each in its own commit, and Verify counts those
  repairs; one it cannot repair never blocks Verify. The Address Findings
  session records the choice it ran with (`addressFindingsPreExistingFailures`).
  See
  [Repairing pre-existing failures](review-preparation.md#repairing-pre-existing-failures).
- **Fan-out.** The live pass reads `reviewFanout.reviewers`: status, queue
  position ("queued · #3 of 7"), "starting", the error, issue counts. Reviewers
  with no session yet are nodes too. Once the pass is retired, each reviewer
  session keeps how it ended (`reviewerOutcome`), a bounded `error` (2,000
  characters) and per-severity `reviewIssueCounts`; older records without them
  fall back to the session status. Failed reviewers without a mirrored session row
  are retained in the consolidation session’s `sessionlessReviewers` summary
  (at most one entry per panel slot, bounded model and error text), so their
  model and diagnostic remain inspectable after the live pass is retired.
  Blank provider diagnostics use a nonblank fallback so failure snapshots
  remain valid. A retried reviewer replaces its failed
  attempt in the same slot, and the inspector says how many earlier attempts
  there were.
- **A reviewer that could not start.** A reviewer that fails before its first agent
  turn is accepted (a missing bridge or CLI, unavailable bridge auth) carries
  `startFailed` on its live record. The session ID alone does not prove startup: `agentStarted` records acceptance.
  A retired pass's `sessionlessReviewers` preserve `startFailed` explicitly;
  entries without it retain a generic failure label. Its node and inspector read "Could not start", and a
  notice above the graph names each such reviewer of the newest pass, with
  its agent and error (`ReviewerStartFailureNotice`). The Multi Review
  overview shows the same notice. The rest of the panel carries on, and each
  round tries the reviewer again ([to-do 1090](../todo/coordinator-and-multi-review/1090-cursor-reviewer-cannot-start-on-standalone-backend.md)).
- **Read-only review.** Reviewers and consolidation run in provider read-only
  mode, as Multi Review's do. A worktree that moves under them marks the review
  stale and stops nothing. Verify must leave HEAD and the Git-visible paths as it
  found them: the backend checks at submit time, so it can undo a change within
  its turn, and again when it uses the verdict, and a change fails the step
  ([review preparation](review-preparation.md#read-only-reviewers-and-the-git-guard)).
  A step whose starting Git state cannot be observed fails before any of its
  sessions starts.
- **Stops.** The current session carries a pause, failure or cancellation. A
  stage that failed or paused before its session existed gets a node of its
  own; a fan-out that failed without consolidating carries it on
  Consolidation.
- **Ticket.** Always first and complete, no elapsed time. Its third row shows
  the pipeline creation date in local time, explicitly labelled "Started" and
  included as a start time in its accessible name. Missing or invalid creation
  dates omit this row. The inspector shows the stored `taskSnapshot` (title,
  description, acceptance criteria, reference images, comments; Markdown
  rendered; empty sections omitted), never the bridge prompt. A pipeline without a snapshot shows a placeholder. When the
  board has already loaded the Kanban ticket and it now reads differently, a
  note says so; nothing is fetched for it.
- **PR status.** The environment's pull request (`prUrl`, `prState`) and the PR
  monitor's `checkSummary`, shown only once the pipeline has a PR session that
  did not hand off an unpublished conflict (`pipelineReachedPullRequestStage`; an older PR on a reused
  environment is not this pipeline's). The monitor owns polling and its bounds;
  the graph adds no read.
- **Delivery without a PR.** The line follows the decided policy, or before
  Verify passes the last one seen, so the steps ahead match what the ticket says
  now ([Delivery after Verify](#delivery-after-verify)). `push-no-pr` titles the
  PR node and its column "Push". `commit-only` draws no PR at all. Either way
  the last node reads "No PR" and says what happened ("Branch pushed, no PR
  opened", "Commits kept in the environment"); its inspector has the whole
  sentence (`pipelineDeliverySummary`).

Node colours and edge states follow Multi Review. Columns have a fixed width
(`pipelineFlowLayout`); a long pipeline scrolls sideways and a short one is
centred. The graph's own height starts at 240 px and its divider height is
remembered separately from Multi Review's.

### A build that tests after its fixes

The default order ([the Test step](test-step.md)) is Build, Review, Fix, Test,
Verify, PR. `pipeline-test-step.ts` holds its wording and
`pipelineFlowModel` its placement:

- The Prepare node is the **Test** step, drawn after Fix and before Verify, and
  among the steps ahead from the start. Nothing is drawn between Build and
  Review.
- Address Findings and Rework are both **Fix** and share one numbering ("Fix",
  "Fix 2"), in the header, the retry and restart controls and the ticket card
  too. The card reads "Fixing" and "Testing".
- Runs with no other step between them are one Test node: a run that was cut
  off and the one that finished what it left. Test also has a node when nothing
  had to run, and while the list is checked before the first run.
- Test is complete once its results let the build go on, and failed when they
  sent it back to Fix. One that ran no test is grey and reads "No tests ran"
  (`FlowNodeModel.neutral`): its state stays complete, so the edges still show
  that the work went on.
- Its face gives the test counts and the real commands, never an id such as
  `test-01`; before anything ran, how many tests were chosen.
- The newest Test node opens on the results
  ([what they say](test-step.md#what-the-results-say)) with the reason when no
  test ran (`TestResultsSummary.tsx`, `PipelineTestStep.tsx`). Below them are each
  entry with its count, who added it, why, its result, time and any repeat, then
  how the tests were chosen, against the size of the whole suite, and what was not
  covered. The run's commands and output follow.
- An earlier Test node leads with its own run's counts. A run recorded before
  counts were kept reads unknown.
- A build that paused or failed in this step opens on it (`stoppedAtTestStep`),
  unless the user has picked another node. In the stacked column, where the
  inspector is below every node, choosing Test also scrolls its results into view
  (`useShowInspector`); Multi Review does the same.
- Build and Fix show the report they handed over. Test offers "Restart tests"
  and no skip, and takes no message.
- Checks without a pass that let the build go on ([test gaps](test-step.md#test-gaps))
  come first in the list, under **Tests need a look**, each with its reason. The
  node's word, its status pill and the results are then amber. They offer no action.

### Node faces

Every node face, in both graphs, is built from rows (`data-flow-node-row`):

1. **Title** — the title, whole, and at most a small badge that gives way to
   it ("ahead", "queued · #1 of 3", "not started"). The title never shares its
   row with the clock or the token count, so it is never cut short by them.
2. **Detail** — `{agent} · {model} · {effort}`, or the subtitle that stands for
   it ("Local worktree", "No pull request yet"), or a failed node's error
   (its first non-blank line, with the whole error in the tooltip and,
   through a visually hidden element, the accessible description; Multi Review
   instead joins every line, `errorFace="joined"`). This is the only text that
   truncates: it ends in an ellipsis and keeps its whole text in a tooltip.
   Severity chips, and the state word of a node that is not running
   ("paused", "failed", "stopped"), sit at its end.
3. **Runtime** — `{elapsed} · {tokens}`, with the running state word
   ("running", "reviewing", "stalled"). Shown whenever the node runs, and kept
   after it ran when a runtime was recorded. The Ticket instead uses a dedicated
   **Start** row (`data-flow-node-row="start"`): `Started {local date/time}`,
   rendered as a `time` element, separate from elapsed runtime and tokens.

So a node that has not run (or a placeholder ahead) has two rows, and a
running node three. **Decision:** a finished node keeps its final duration and
tokens on row 3 rather than moving them onto row 2. That keeps the runtime in
one place, a node's height unchanged when it finishes (so nothing on the graph
moves as a stage completes), and the detail row free for the model and the
severity chips. The cost is a finished node 18 px taller than a two-row one.
Validation chips and the PR's checks are further rows under the face.

For legacy completed sequential stages without a recorded end, the graph uses
the earliest qualifying start in the nearest later column that has one,
retaining boundaries from all attempts even when retries replace visible nodes.
Parallel reviewer ends are never inferred from consolidation: a reviewer may
finish earlier than its peers. Failed/stopped nodes and final stages without a
later start keep their end unknown.

`flowNodeHeight` turns those rows into the height the wide layouts give a
node (64 px for two rows, 82 px with the runtime row, plus 28 px of chips or
20 px of checks; the Ticket's start row also adds 18 px). Both
`pipelineFlowLayout` and `multiReviewFlowLayout` centre a taller node on the
same line as its neighbours, so edges still meet every node at its vertical
centre. Node widths do not change. The stacked column lays nodes out by their
content, so it needs no heights, and Fit measures what was laid out.

A running node whose provider has not reported usage yet shows a dash in place
of the count ("2m 35s · —"); its accessible name and the inspector leave the
count out rather than calling it pending.

### Token usage

The graph reads each node's tokens from `PipelineSession.tokenCount` on the
pipeline record, never from a transcript. The backend writes it for every stage
session: fan-out reviewers mirror their reviewer record, and every other stage
(Build, Rework, review-package preparation, a single review, Consolidation,
Address Findings, Verify, PR, conflict resolution) is metered by
`recordPipelineSessionUsage` from the same provider status read that drives
the stage. The provider's cumulative `contextUsage.sessionTokens` is used
when the status read carries it (the Claude and Codex bridges update it while
a turn runs; others report it when their bridge does); a provider that meters from its transcript
(OpenCode) is metered from the transcript read the pass already made. The count
only grows, is saved on the transcript persist cadence while the turn runs and
with the final transcript when it ends, and a meter that fails never fails the
stage. The validation run of a Prepare node, the Ticket, Setup and the PR run
no agent and have no tokens.

## Per-stage instructions

Every step can carry the user's own instructions: `BuildStepConfig.instructions`,
at most 16 KiB of UTF-8 (`MAX_BUILD_STEP_INSTRUCTIONS_BYTES`). The guard,
renderer and stage mapping live in
`packages/protocol/src/build-pipeline-stage-instructions.ts`
(`@orkestrator/protocol/build-pipeline-stage-instructions`); `isBuildStepConfig`
rejects a longer text, so every launch input that carries steps (the launcher,
the New environment dialog's feature option, the coordinator, the public
`build.launch` action) is bounded by
the same check.

- **Prompt.** A stage with instructions gets one framed section after its own
  contract: "**Additional instructions from the user** for this stage…" and the
  text inside `<user-stage-instructions>` … `</user-stage-instructions>`
  (`withBuildStepInstructions`). The preamble says they refine the task and do
  not change the stage's result format, permissions or rules. A marker typed
  inside the text is escaped so it cannot close the frame. Only the
  session-wide unattended-input note follows it. A step without instructions
  gets a prompt identical to before, byte for byte.
- **Which step a stage reads.** Build, Review (single reviewer), Address Findings,
  Verify, PR and conflict resolution read their own step
  (`pipelineStepInstructions` with `stepKeyForSessionPhase`). Rework reads
  Build's, as it runs on Build's model. Each fan-out reviewer reads its own row
  in `reviewers` (`pipelineReviewerInstructions`), after the panel section, so
  the panel's shared prompt prefix stays byte-identical. The dedicated package
  preparation and the fan-out consolidation read `reviewPreparation`
  (`pipelineReviewPreparationInstructions`); without a preparation step they
  borrow the Address Findings model but not its instructions. On the
  single-reviewer path the build or fix turn prepares the package inline, under
  Build's instructions.
- **Record.** The backend stores them trimmed on `steps`, `reviewers` and
  `reviewPreparation` (`normalizeSteps`, `normalizeReviewers`); blank text is
  dropped. Every stage prompt is rebuilt from the record, so a restart, a
  rewind, a retried stage, a fresh review panel and a backend restart all read
  the same text. Resume, reminders and repairs continue a session that already
  has the opening prompt and do not repeat it. A pipeline environment from the
  New environment dialog's feature option that pins Address Findings but not Verify copies the Address Findings model to Verify, not its
  instructions.
- **Launcher.** Each step card in `BuildLaunchDialog.tsx` has a collapsed
  "*Step* instructions" field (`BuildStepInstructionsField.tsx`) with a byte
  counter. Over 16 KiB the field is marked invalid and Start build is disabled.
  The Build card notes that Rework uses them too. Instructions belong to one
  launch: the dialog starts empty every time it opens, and saved build defaults
  (action defaults) hold models only.
- **CLI.** `orkestrator build launch TICKET --instructions STAGE=TEXT` (or
  `--instructions-file STAGE=PATH`, `N=…` for reviewer row N) sends them
  through the public `build.launch` action, which layers them over the saved
  defaults as the coordinator does; `build get` reports each step's
  `instructionsBytes`, never the text
  ([public-cli.md](public-cli.md#build-pipelines)).

## Reviewer lenses

Each reviewer can have a focus, a lens (`BuildStepConfig.lens`, the shape and
bounds of `ReviewerModelSelection.lens`; see
[reviewer lenses](review-preparation.md#reviewer-lenses)). Only the review step
and the `reviewers` rows keep one: `normalizeSteps` drops a lens from every
other step and `normalizeReviewPreparation` from the preparation step.

- **Prompt.** A fan-out reviewer's prompt is the shared package prompt, its
  panel section, its "**Review focus**" section and then its own instructions
  frame, so the prefix before the panel section stays byte-identical across the
  panel. A single reviewer has no panel section; the review step's lens follows
  the review contract and precedes the step's instructions.
- **Record.** The stored row keeps the text the launcher copied. Each fan-out
  pass copies it onto the reviewer's record (`reviewFanout.reviewers[i].lens`),
  so a retried reviewer, a fresh pass after a restart or rewind, and a backend
  restart render the same focus. The consolidation evidence carries each
  reviewer's label as `focus`.
- **Defaults.** `buildPipelineConfiguredDefaults` gives each reviewer row the
  saved focus of its Multi Review position (`multiReview.reviewerLenses`), so
  the Build button, the New environment dialog's feature option, the coordinator
  and the CLI's `build launch` start build pipelines with the same focus as the
  Multi Review button;
  `build launch --reviewer … --focus N=TEXT` replaces it per row.
- **Launcher.** Each reviewer card in `BuildLaunchDialog.tsx` (and the single
  Review card) has a Focus select (`ReviewLensField.tsx`): no focus, a saved
  preset, or custom text. It opens on the position's saved focus; an
  incomplete custom focus disables Start build.

## Header and key information

The tab header names the ticket and, under it, the phase, the build agent,
"N of M steps" and the elapsed time (on their own line on a phone). On its
right is one row of equal icon buttons: the pipeline controls (retry, restart,
pause, resume, cancel), then **Key information**, then the graph's collapse
toggle. `PipelineFlowView` still computes the progress and the toggle and
renders them through portals into the header (`headerSlots`); a review pass
opened as its own tab has no pipeline header and keeps both inline above its
graph. There is no
banner pointing at the review report: a review's outcome is on its node, in
its inspector, and in the key information.

Key information is the running brief a reader opens instead of reading the
transcripts. It is `BuildPipeline.keyInformation`
(`@orkestrator/protocol/build-pipeline-key-information`), and the button opens
it as a panel floating over the tab (`PipelineKeyInformation.tsx`; Escape, the
close button or a click outside closes it). Its sections, each shown only once
written:

- **Summary**: what the software now does, how that affects someone using it
  and, when useful and supported, why it changed. Internal changes describe
  their concrete effect. A check or investigation leads with its finding.
  Build and Auto-pipeline use the same guidance for these short paragraphs.
  A brief written before this section existed has none and opens on its
  Problem or Objective.
- **Problem** or **Objective**: `framing` is `problem` by default, `objective`
  when the ticket adds or changes something that was not broken.
- **Context**, **Solution**, **What was done**.
- **Decisions**: each decision with every option, its pros and cons, the
  option chosen and why.
- **Not done or needs further work**, **Tests** (each with its result).
- **Review issues**: each round's issues, how each was handled, and its status.
- **Verification**: each round's verdict and checks. A check is `passed`,
  `failed` (with what failed) or `not-checked` (with why it was not run, for
  example it needs a live provider or a person); a not-checked check shows a
  dashed icon and a "Not checked" label, never the failure cross. The record
  keeps `passed: false` beside `status: "not-checked"` for readers that
  predate `status`, which show such a check as failed.
  When checks come from the verdict and exceed the brief's 30-row limit, the
  brief retains failed checks first, then passed checks, then unrun checks.
  If an unrun criterion has blank evidence, the brief says Verify did not
  record a reason.

`update_key_information` refuses an ill-formed call with what was wrong,
the fields it expects, and a valid JSON example of each field at fault. A
`verification` entry may name itself with `name` or `check` in both lists:
`tests` stores it as `name` and `checks` as `check`, and an entry that sends
both keeps its list's own. A section sent
as JSON text is accepted if it decodes to the expected shape. For broken JSON,
the refusal gives the character, line and column within that text and names the
object or array the caller should send.

The panel lists the written sections' headings in a column on its left, or in
a row above the brief when the panel is narrower than 32rem. The list sits
outside the brief's scrolling column, so it stays put while the brief
scrolls. Choosing a heading scrolls only that column (never the page under
the panel) to the section, smoothly unless the user prefers reduced motion,
and the heading of the section being read is marked current
(`aria-current="location"`). The key information tab's "On this page" list
uses the same behaviour (`key-information-section-nav.ts`). When Context and
Solution share a row in the wide tab, scrolling within that row keeps its
selected heading current. Entering the row from another section defaults to
its first heading, Context.

Summary, Problem or Objective, Context and Solution are laid out as paragraphs
and lists (`key-information-blocks.ts`) in both the panel and the tab: a blank
line starts a paragraph, and lines starting `- `, `* `, `• `, `1. ` or `1) `
become a bulleted or numbered list. The Build prompt and the tool's field
descriptions ask agents to write that way. Text recorded as one unbroken run,
as older briefs were, is regrouped into paragraphs of a few whole sentences
once it is 480 characters or longer, so it still does not read as one block;
text with any line break is shown as written.

Stage agents keep it through two agent tools, `get_key_information` and
`update_key_information` (`build-pipeline/key-information-tools.ts`). They are
listed only to a credential whose environment a build pipeline owns, on the
general agent server and on a stage turn's workflow-result server, so a stage
reaches them on whichever connection its turn runs. OpenCode's result turns
allow them by name ([agent-engines.md](agent-engines.md#opencode-result-connections)). The list
offers a caller only the fields it can use (`keyInformationOffer`), by the same
identity checks an update takes: the running Build's own worker gets them all,
the running Rework or Address Findings worker gets no `continueReview`,
`stopKind` or `stopReason`, and every other stage or tab gets no `summary`
either. Review gets neither tool, and nor does a result turn that is no stage of
the pipeline, such as a standalone Multi Review's (`callerMayUseStageTools`).
A shared connection outlives a stage, so it lists every field. A call is still checked
against all fields, so one sent anyway gets the reason below. Codex approves them
without asking, as it does the mail and artifact tools: they write only the
pipeline record. An update names the sections it replaces; `issues` and
`verification` replace the current round's entries only. The backend records
it as the running stage and round, under the pipeline lock, and refuses one
that waits more than 30 seconds behind a supervisor pass (never applying it
later). Once admitted under the lock, the tool awaits the persistence result;
the wait timeout cannot report a committed write as failed. The Build, Rework, Address Findings and Verify prompts end with stage-specific
guidance on what to record (`keyInformationInstruction`); Review and the PR
stages do not keep it.

Build writes the overall summary. Rework and Address Findings are asked to
revise it only when the outcome changes or the summary is missing,
inaccurate or just a progress report.
Other stages cannot overwrite it with a progress report. The backend
refuses a summary-only update from those stages and keeps the other fields
of a mixed update, including the round verdict in `verification.summary`.
The summary is also bound to the caller, not only to the phase: under the
pipeline lock, only the current Build, Rework or Address Findings session's
own worker (its mailbox tab) or its active dispatch (its workflow result key)
may write it (`summaryWriterSession`, the same identity check long checks
use). A delayed update from a stage the pipeline has moved past, an ordinary
tab in the same environment, or a shared connection without the signed
`capability` gets the same treatment as a reporting stage: summary-only is
refused, and the rest of a mixed update is applied. A finished, failed or
paused pipeline has no running writer, so its summary stays as recorded.

The backend also writes two sections itself, so they are never empty because
a stage skipped the tool: an accepted review records its round's issues as
open (a repeated review replaces them only while none has been worked on), and
a Verify verdict sets its round's `passed`, keeping Verify's own summary and
checks or deriving them from the criterion results. A restart that rewinds to
an earlier round drops what later rounds recorded and the verification of the
round it reruns. Restarting at or before Review, or explicitly retrying Review,
also discards that round's superseded issues; restarting Address Findings or a later
stage preserves the round's issues and resolutions. A restart clears only what
the restarted step and the steps after it write, so what earlier steps
recorded stays. The narrative sections (summary, problem or objective,
context, solution, what was done, decisions, not done), the tests and the
update history are cleared only when Build itself runs again, since Build is
the stage that writes them. Restarting Fix, Review, Address Findings, Verify,
PR or conflict resolution keeps them: those stages amend the brief in place,
and a restart does not rewind the code, so what they recorded still describes
the worktree the restarted step continues on. "Rewind code to here" is the
exception: it clears the narrative, tests and update history because they may
describe dropped commits, and discards the target round's issues and verification
because their resolutions and verdict may no longer apply
(`pruneKeyInformationAfterRewind`).
The update timestamp moves only when a restart removed something. Every field is bounded
(`KEY_INFORMATION_LIMITS`, about 200 KB at worst) and checked by
`isBuildPipeline`.

`updates[].sections` accepts only `KEY_INFORMATION_SECTIONS`, and a value a
release does not know fails its whole pipeline snapshot. A new section therefore
stays off that list until the support window's floor reads it: `summary` is
stored and shown but not named in update history, so an older renderer or a
downgraded backend ignores the field and keeps the pipeline.

### Build decides whether review runs

Not every build ends in a change worth reviewing: an investigation can show
the ticket needs no work, or the build can hit something only the user can
settle. The Build stage says which through the same `update_key_information`
call it writes its brief with: `continueReview` (`true` to go on), and, when
it is `false`, `stopKind` and a required `stopReason`
(`@orkestrator/protocol/build-pipeline-build-outcome`). Only a running Build
turn may pass them; any other stage, or a Build whose turn has ended, is
refused and nothing in that call is written. The report is kept on the Build
session (`PipelineSession.buildOutcome`); a later call replaces it. The caller
must authenticate as that worker's mailbox or the active dispatch's workflow
credential. Ordinary tabs and stale workflow
credentials cannot report outcomes. Stop details alongside `continueReview: true`
are refused.

A queued user message, worker-mail turn, live steer or Resume invalidates the
old outcome: further implementation must report a fresh stop before it can
skip review.

When the Build turn ends, the supervisor reads the report before package
preparation starts (`build-pipeline/build-stop.ts`), so no preparation,
validation, review, Address, Verify or PR session is opened:

- `no-work-needed` (the default kind) completes the pipeline. The ticket moves
  to review with a comment giving the reason, as a GitHub or Linear source's
  completion comment does, the build tab shows the reason in a muted status
  line (`BuildCompletionStatus`), and a coordinator's completion notice
  carries it.
- `blocked` pauses the pipeline from Build with the reason as its message.
  Resume gives the same Build session another turn; the stop is marked
  applied, so only a new report from that turn stops the pipeline again, and
  a turn that reports nothing goes on to review.

No report, or `continueReview: true`, continues exactly as before: a missing
report is never read as a stop.

## Inspector and actions

`PipelineFlowView` owns selection, which follows the running step (or the last
step reached) until the user clicks a node. A click selects; a double click
opens the step's provider session in a tab of its own (`requireExistingResumeSession`,
so a missing session never opens as an empty one). Nothing else marks that tab
as the pipeline's: a message typed into a running stage's tab goes to the
provider session under that provider's own resume rules. The inspector shows the
status, the actions, and for a session the full transcript with the same
renderer, virtualization and find (`PipelineSessionTranscript`). The message
box shows only on the session the pipeline is running. Only the active,
focused pane publishes its selected session to the shell and owns transcript
find shortcuts; activation republishes that pane’s independent selection. A Prepare node with a
validation run has a Tests view; the transcript stays mounted behind it. A
window reload keeps the pinned step, the tab each step shows and the overview's
scroll offset (`flowReaderStore`); with no pin the view follows the pipeline
again. Graph Run views keep the same reader state.

Review and Verify reports scroll independently to the right of the transcript
when the inspector has room for both. In a narrow inspector the report follows
the last message. A finished Verify shows the recorded verdict, its reason and
the acceptance criteria from the build snapshot, with status and evidence from
that session. The stage's Complete badge means the turn finished, even when
the verdict failed. An older pipeline's single verdict belongs only to its
newest Verify that has not been superseded, and only once that session's result
was accepted (or, for a record without that marker, once it finished idle and
the pipeline advanced past it or ended there): an errored or paused retry shows
no verdict rather than the previous round's. When a report is present it
replaces the transcript's structured verdict card. An accepted answer with no
saved report, including an older Verify the pipeline has moved past, still
shows its final verdict in the transcript; a saved verdict with no saved reason
takes the reason from that accepted answer. The reason omits the failed-criteria
list Rework received, even when a session's bounded copy cut through it. When
long checks overturn a passing answer, the reason names the checks that blocked
it and labels the agent's own rationale. The transcript's find also searches the
Verify report's heading, reason, criteria and evidence, beside or below.

The message box (`PipelineMessageComposer`) treats a message the way a native
agent tab does. Queued messages show as the same strips above the box
(`QueuedPromptStack`), each with Steer (while a turn that can be steered is
running), Edit and Remove; the pipeline has no reorder dialog, so there is no
View all. With the Auto-steer setting on, a plain message sent while such a turn
runs is queued and then steered out of the queue, the same path as the Steer
button (`steer_queued_build_pipeline_message`). Commands stay queued, because the
pipeline has no catalogue to classify them against. The transfer happens under
the pipeline lock: a message the agent refused, or that arrived after the turn
ended, stays queued in its place; one whose delivery cannot be confirmed leaves
the queue and returns to the box with a warning, because the queue would
otherwise deliver it a second time. Before contacting the provider, the backend
saves the message and stable request id in `pendingUserSteers`, outside the
dispatch queue. A crash or failed result save leaves that attempt retained for
inspection, never automatically retried. Confirmed delivery removes the attempt;
definite non-delivery restores the original queue order. A steer Claude accepted
but has not read keeps its entry, marked `waiting`, typed `/steer` included. The
supervisor asks about it on every pass (`build-pipeline/user-steers.ts`): read,
it is removed; never read, it returns to the front of the queue in the order
sent, before the stage can advance. A finished turn is held for at most five
passes for a steer nobody can account for, which then becomes a retained
attempt. Waiting steers count toward the queue limit. A pause settles them at
once; a cancel, a restart or a skipped stage retains their text. Retained attempts are
bounded by the queue count and message length limits; capacity refuses further
steering rather than evicting uncertain text. The composer shows retained text
(not a waiting steer) in expandable notices, including after reload, and keeps an occupied draft intact.
Sending clears the box in the frame of the press and shows the message in a
"Sending…" chip until the backend answers, so the next message can be typed at
once. A failed send puts its text ahead of anything typed meanwhile if the
combined draft fits the message limit. Otherwise it keeps the new draft in the
box and shows the failed text in an expandable notice. The notice can load the
failed text when the composer is free. Sending either draft requires another
explicit Send.
If typing races an Edit response, the withdrawn text appears in a retained notice.
Validation against a fixed snapshot disables sending and steering, while queued
messages can still be edited or removed. A typed `/steer` still goes straight to the
live turn (`steer_build_pipeline`).

A stage whose turn ended while background work it started is still live stays
`running`, because advancing would start the next stage against a worktree that
work may still change. `awaitingBackgroundWork` on the session says no model turn
is in progress: the footer reads "is waiting on background work" rather than "is
thinking", and Steer and Auto-steer are off. A queued message does not wait for
that work. The supervisor sends it as a new turn into the same process, and the
stage stays held if the work is still live when that turn ends. A pending review
retry still waits, because it replaces the session. If the bridge refuses the send
(it answers 409 to a prompt that changes a launch-only setting while background
work is live), the message returns to the queue, nothing about the stage changes,
and it is tried again a minute later; the stage is never failed for it.

### What the agent is doing

A stage's transcript shows what its agent is doing the way an interactive agent
tab does: the same background-task cards and the same status line. Both views
use the same code. `useClaudeBackgroundTaskDecorator` and `useBackgroundTaskRows`
(`apps/web/src/hooks/useAgentBackgroundTasks.ts`) join the task snapshot onto the
rows that launched each task, add a card for each task with no row, and list an
agent's child tasks under its card. After workflow publications are inserted,
`pinNativeAgentParts` (`apps/web/src/lib/chat/native-agent-pinning.ts`) places
running agents and tasks above the status line at the bottom of the transcript.
It places settled cards using the recorded settlement time and the provider
transcript as its timeline.
Without that pass a task launched early in a long turn kept its running card at
its launch row, far above the newest message, while the tab showed it at the
bottom. `AgentTurnStatusRow` draws the line under the
transcript: "Compacting conversation…", the thinking indicator with its token
estimate, or "is waiting on background work". The elapsed clock is shown while
a model turn is running.

A stage has no session projection, so the supervisor keeps that snapshot. Each
pass already reads the bridge's `/session/:id` for status; the observation now
also carries the body's background tasks and running-turn activity
(`ProviderSessionObservation.activity`), and the supervisor stores a bounded copy
on the stage's session as `activity`
(`packages/protocol/src/build-pipeline-session-activity.ts`). The copy lives in
the pipeline's control record, which is rewritten on every save, so it holds at
most 24 tasks in 64 KiB. The byte budget sheds details before dropping cards,
and favors live tasks when only some identities fit. A task starting or settling, or compaction starting or ending, is saved at
once; output movement waits for the transcript's five-second persist boundary.
A missing or malformed task record leaves the stored tasks alone. An empty
record clears them. When the model turn ends, the stage clears turn activity.
When the stage stops, it keeps reported task outcomes and drops tasks whose
outcomes are unknown. Finished stages can show these outcomes even without
transcript rows. Multi Review's consolidation session is kept the same way.

Not covered yet:

- A stage's task cards have no Stop control. Stopping a task needs a
  pipeline-scoped command; the tab's stop goes through its own session.
- The live output of a running foreground tool (the tab's tail under a running
  Bash call) is not shown; it is read through a tab-scoped route.
- A Multi Review reviewer's own session is not observed this way; only
  consolidation is.

Actions sit in each node's context menu and in the inspector: open the session
(Open rework session on a Rework node), open the review pass as a Multi Review tab,
retry a failed reviewer (`retry_build_pipeline_reviewer`), stop one reviewer
(`stop_build_pipeline_reviewer`), restart one reviewer
(`restart_build_pipeline_reviewer`), retry the failed
step (`retry_build_pipeline_stage`), restart from a step
(`restart_build_pipeline_step`), prepare the review package again
("Prepare package again", see [Restarting a step](#restarting-a-step)),
rewind the code to a step ("Rewind code to here…", see
[Rewinding the code](#rewinding-the-code)), skip the running step
(`skip_build_pipeline_step`), view the PR, and pause, resume or cancel the
pipeline. The header keeps its controls.

Skipping moves on without the step's result. Skipping validation stops the
checks and seals the review package with the results they had (a paused,
already-cancelled run included), and the Tests view's "Stop tests and
continue" does the same. Skipping an agent step stops its session and opens the
next one: Build or Rework goes to review preparation, a review or Address Findings to
Verify, and Verify to delivery. In the default order Build goes to Review, a
review or Fix to Test, and Test cannot be skipped. Review preparation and the PR steps cannot be
skipped; skipping Verify still follows the ticket's delivery policy. The skipped
node reads "Skipped".

"Stop reviewer" ends one queued, starting or running reviewer of the running
review and keeps the rest of the panel, where "Skip review" ends the review.
The reviewer reads "stopped", its session and transcript stay, and its result
slot closes, so a late submission is denied. As in Multi Review the abort is
best effort, because the usual reason to stop a reviewer is that it is not
responding. Consolidation runs from the others' reports; stopping the last
reviewer with no report fails the stage. A queued reviewer has no session, so it
leaves no node once the pass is retired.

A stop holds for the pass, across a pause, a resume, and a retry of another
reviewer or of consolidation (`stoppedReviewerIds` on the pipeline, cleared with
each new pass). Only Restart reviewer undoes it, or a stage retry of a panel with
no report left to consolidate.

"Restart reviewer" (`restart_build_pipeline_reviewer`) runs one reviewer again in
any state, as in Multi Review. In the running review its peers carry on and a
started consolidation is discarded. See
[Rerunning one reviewer after consolidation](#rerunning-one-reviewer-after-consolidation)
for a pass that has already consolidated.

### Rerunning one reviewer after consolidation

Once a pass has consolidated, one reviewer slot can still run again on its own
(to-do 8103 (retired)). "Restart reviewer" on any reviewer of the pass, or
"Retry reviewer" on a failed one while the consolidated pass is still live,
rewinds the round to the panel instead of rerunning it
(`build-pipeline/reviewer-rerun.ts`, through `restartLocatedStage` with
`rerunReviewer`):

- **The other slots are kept.** Their sessions are not superseded and their
  reports stay current. The panel is the live `reviewFanout` when the pass
  still holds its report, otherwise it is rebuilt from the reviewer sessions
  and the Consolidation's `sessionlessReviewers` summary (`panelFromSessions`),
  with the pass's own `workspaceBaseline`. The kept reports are what the
  re-consolidation reads, so no other reviewer runs again.
- **The rerun slot gets a new attempt.** Its record is queued under a fresh
  result slot and its next session is `…:attempt-<n>` in the same pass. The
  earlier session stays as that slot's earlier attempt, as after a live retry.
  A slot that never had a session (it failed to start) is named by its record
  id and the rewind is anchored on its pass's Consolidation. It reruns with the
  reasoning effort and Fast/Normal choice it launched with, which the
  Consolidation's `sessionlessReviewers` entry records (`reasoningEffort`,
  `fastMode`); an entry written before they were recorded falls back to the
  slot's configured selection. The key of an earlier attempt still names its
  slot.
- **Consolidation and everything after it are superseded.** One
  `PipelineRewind` supersedes the old Consolidation, Address Findings and every
  later step of the round; `structuredReview`, the verdict and the delivery
  decision are cleared as for any rewind, and the round's
  `roundReviewReports` copy goes stale. The pass consolidates again once the
  rerun settles, and Address Findings then runs on the new report.
- **A running later step refuses it.** While a step after the pass runs, the
  request is refused ("Pause the pipeline, then restart the reviewer"); a
  paused, failed or finished pipeline is rerun directly. The live pass itself
  is not a later step, even once it has consolidated. The rerun never stops a
  running step as a side effect of a reviewer button.
- **Only the current round.** A reviewer of an earlier round is refused,
  because a later round has changed the code; "Restart from here" reruns the
  whole pass.
- **The graph keeps the panel together.** The rerun slot stays in its pass's
  reviewer column beside the kept reports, the superseded steps are one
  "Previous attempt" node after it, and the re-consolidation follows as the
  same pass's Consolidation (a session naming the last pass's identity rejoins
  and reopens it in `pipelineFlowModel`, so pausing the rerun marks that
  panel's Consolidation paused rather than opening an empty second pass). A failed reviewer that never started still offers
  "Restart reviewer" from its Consolidation's summary.

Everything is backend state on the pipeline record, so a reload or a switch to
another environment rehydrates the same graph and the rerun carries on in the
background.

A worktree that moves during a review marks the review stale and stops nothing
([review preparation](review-preparation.md#read-only-reviewers-and-the-git-guard)):
a notice above the graph says so, from `reviewFanout.snapshotStale` and then the
session's `reviewWorktreeChanged`. A reviewer's node shows its focus, and its
inspector the findings it has reported so far through `report_finding`.

The review pass tab is a `multi-review` tab whose data names the pipeline and a
`pipelinePass`; it renders the same view narrowed to that pass. Layout restore
keeps it while the pipeline exists.

## Restarting a step

"Restart from here" (`restart_build_pipeline_step`) on any live step — Build,
Rework, Prepare or its validation, a reviewer (the whole review pass reruns),
consolidation (it alone reruns while its round's reports survive, otherwise the
whole pass), Review, Address Findings, Verify, PR or conflict resolution — rewinds
the pipeline to that step's own round and position and runs it again. The
backend (`restartLocatedStage` in `build-pipeline/service-lifecycle.ts`, rules
in `build-pipeline/rewind.ts`):

- **Rewinds the round.** `iteration` becomes the step's own, so the rounds
  after it are available again: restarting round 1's Verify after round 4
  failed runs Verify 1, then on failure Rework 2, Verify 2 and so on up to
  `maxIterations`.
- **Keeps the code.** The worktree and branch are not reset; the rerun and
  every later step work on the current code, later rounds' commits included.
  Rewinding the code itself is the separate, confirmed action described in
  [Rewinding the code](#rewinding-the-code).
- **Invalidates what came after.** Every live session at or after the point
  (same round and later step, or a later round) gets `supersededBy` (the
  `PipelineRewind.id`) and `supersededAt`. A rewind into an earlier round also
  invalidates the review package, validation run, structured review and verdict,
  because they describe later code; a step whose inputs are gone reruns from
  the earliest step of its round that rebuilds them (Review prepares the
  package again). Address Findings reruns alone on its round's own accepted report
  (`roundReviewReports`, below); only when that copy is gone does it rerun
  Review, or prepare the package first when that is gone too. Verify
  sessions keep their own verdict (`verificationResult`,
  `verificationFeedback`, bounded), so a restarted Rework gets the verdict that
  ended the round before it. Legacy records without that session's verdict use
  generic feedback when rewinding to an earlier Rework, never the last round's rationale.
- **Treats superseded sessions as history.** They are never the current
  session (`sessionForCurrentPhase`), never the source of a fix baseline (a
  same-round restart still carries the first attempt's baseline), an address
  handoff, a review report owner or a Multi Review evaluation; all their
  result slots are closed `superseded`, so a late tool submission is denied.
- **Records the rewind.** `rewinds` (at most 50) says when, from which phase
  and round, to which round and step, which session was named and how many
  sessions were superseded. An invalidated validation run is retained on that
  rewind and remains readable in its previous-attempt inspector (bounded by the
  same 50-rewind limit). A repeat of the same request (a double click, a
  retried command) is a no-op; restarting a superseded step is refused. Validation
  rewinds record their replacement run ID: repeats naming the original validation
  run, or the current-step control while its replacement is planned/running,
  keep that generation. Selecting the live validation node explicitly can restart it again.
  Validation-only history is placed at its rewind boundary, before replacement
  reviewers, and its inspector and context menu expose no restart actions.
- **Works from `failed` and `complete`.** The phase is set and the request
  persisted in one locked write, so the supervisor and recovery pick it up as
  for any active pipeline. Consuming the request moves a Kanban ticket back to
  In progress; a durable pending flag and retry deadline retry Kanban failures at
  most once every 30 seconds, including across backend reloads, without
  dispatching the restarted stage again or writing on each intervening tick. The next terminal outcome
  reconciles it again and its comments dedupe. When the pipeline already has a PR, the next PR session gets its URL
  and updates or reopens it. The PR stage fails if the provider finishes
  with the PR still closed. A pipeline whose PR has merged
  refuses restarts.

`restart_build_pipeline_current_step`, `retry_build_pipeline_stage` and
`retry_build_pipeline_review` keep their semantics; restarting the current step
supersedes only that step's session. Restarting a Build or Rework that also wrote
the package plan reruns the Build or Rework; the dedicated preparation session
restarts preparation alone. On the single-review path, where the Build or Rework
wrote the plan and there is no dedicated session, "Prepare package again" on
that Build or Rework node, or on the Prepare node holding its checks, sends the
stage ID `review-package:<sessionKey>`: the plan's turn stays live, everything
from package preparation on is superseded, and a dedicated preparation session
prepares the package from the turn's result. A repeat while that preparation
is still pending or running is a no-op; a session that wrote no plan is
refused.

**Per-round review reports.** `structuredReview` holds only the newest
accepted report, and the per-session `reviewReport` copies are discarded at the
next review attempt. So each accepted consolidated report (single review or
fan-out consolidation) is also kept in `roundReviewReports`, one entry per
round naming the session that filed it, at most
`MAX_PIPELINE_ROUND_REVIEW_REPORT_BYTES` (1 MiB) of serialized reports in
total: older rounds' copies give way first, and a report larger than the
budget is not copied. A copy counts only while its session is the newest live
review-phase session of its round, so a later retry of that round, a
retried reviewer that discarded the consolidation, or a rewind that superseded
the review makes it stale; stale copies are pruned on every rewind and every
new copy.

**Presentation.** Each rewind's superseded sessions are one greyed, dashed
"Previous attempt" node (kind `attempt`, column marked `superseded`) where the
restart rewound to, followed by the rerun to the right. Interleaved rewinds
collect all sessions with the same rewind ID into one group at its earliest
session position. The live line routes
over it (`route: "bypass"`; the stacked column draws the bypass beside it),
and the attempt branches off the step before it. Its inspector says when and
from where the restart rewound and lists the steps; "Show steps" expands it
into greyed nodes titled by round ("Rework · round 2", reviewers of one pass in
one column, including every retry), each selectable with its transcript readable and a "Superseded by
a restart" note, and no restart or retry. Expansion is renderer-only view
state (`flowGraphViewStore.expandedAttempts`, at most 50). Superseded nodes are
left out of the step count, review-pass numbering, stop placement and the
followed selection. The record fields are generic (any renderer can group
sessions by `supersededBy` and read `rewinds`).

### Rewinding the code

"Rewind code to here…" (`rewind_build_pipeline_code`, logic in
`build-pipeline/code-rewind.ts`) resets the branch to the commit a step started
from, then restarts the pipeline from that step exactly as "Restart from here"
does. Every stage session started by the supervisor records `headAtStart`
(Verify and a packaged single Review reuse their read-only guard baseline;
other stages probe once, best effort);
fan-out reviewers and consolidation do not, and a step without it has no
action.

1. **Preview.** Opening the action reads
   `preview_build_pipeline_code_rewind`: the target commit, the current HEAD,
   the commits `target..HEAD` drops (newest first, at most 50 with bounded
   subjects, plus the total), the upstream branch and how many of its commits
   `target..@{upstream}` the reset leaves behind, the pull request when the
   pipeline shipped one, and a `blocked` reason when it cannot run.
2. **Refusals.** It is blocked, and the confirmed request refused, while the
   pipeline runs a step or validation (pause it first), when the worktree has
   uncommitted changes (a hard reset would destroy them; the preview names up
   to 20 paths), when the target is gone or no longer an ancestor of HEAD, when
   the pull request has merged, and when the backend has no
   `environmentGit` (the option `index.ts` wires to the environment's command
   runner; it is deliberately not a backend command a renderer could call).
3. **Confirm.** The confirmation names the commits and carries the HEAD the
   preview read (`expectedHead`); a branch that moved since is refused. Inside
   the pipeline lock, before any state changes, the backend checks again,
   keeps the old tip at `refs/orkestrator/build-pipeline-rewinds/<pipeline>/<rewind>`
   (`git update-ref`), and runs `git reset --hard <target>`. A refused request
   leaves the record untouched. An admitted one journals the rewind's `code`
   (from, to, dropped commits, backup ref, upstream and its dropped count) with
   `pending` before Git changes, and nothing else runs on the pipeline until
   the reset finishes; a repeat of the same request is a no-op like any
   restart.
   In a container environment every Git command runs as
   `docker exec -w /workspace <container> git …`. When the container is
   paused, stopped or gone, the refusal says so (`EnvironmentUnavailableError`
   from `createPipelineEnvironmentGit`, which reads the container's state
   rather than passing on Docker's text). A reset already journaled is
   retried on every supervisor pass, logged once per reason, and each control
   in the meantime says the rewind has not finished; the reset completes, and
   the step starts, once the container answers again.
   Deleting the pipeline is the one control that does not wait: inside the
   pipeline lock it drops the record, with its unrun reset, without cancelling
   first (admission required an idle pipeline, so there is nothing to stop).
   That is the way out when the reset can never run, for example because the
   workspace was recreated or the branch moved by hand. Pause and cancel still
   wait for the reset.
4. **Pushed commits and the pull request.** When the upstream had commits the
   reset dropped, each PR or Push session until the first successful push is
   told to push with `git push --force-with-lease` (never plain `--force`, never
   pulling the remote commits back) and still updates, or reopens, the same
   pull request. The pull request then shows the rewound history.

The previous-attempt inspector says the code was reset, from and to which
commits and how many commits it dropped, and names the backup ref. The
pipeline never prunes the backup refs. A code rewind that ages out of the
50-rewind record also stops telling the PR or Push stage to force-push.

`retry_build_pipeline_reviewer` reruns one failed reviewer of the current pass,
keeps the rest of the panel, discards a started consolidation, and resumes a
review that failed or paused. The failed attempt's session stays as history
under its key; the retry gets `…:attempt-2`. The retry keeps the slot's agent,
model and effort, so a reviewer that failed on a bad model id fails again. Once
the pass has consolidated, the retry reruns the slot as
[Rerunning one reviewer after consolidation](#rerunning-one-reviewer-after-consolidation)
describes; "Restart from here" on a reviewer still reruns the whole panel.

## Delivery after Verify

`deliverVerifiedWork` (`build-pipeline/service-recovery.ts`) acts on the ticket's
policy when Verify passes or is skipped; the policies and who chooses them are
in [tickets.md](tickets.md#delivery). The decision is saved before creating a
delivery session, so a failed session creation and retry keep the same policy.
Resuming a paused Push session explicitly forbids opening or editing a PR.

- **`open-pr`** starts the PR stage, the only stage that opens a pull request:
  every other stage's prompt (`pullRequestStageOnlyRule` in
  `build-pipeline/prompts.ts`) forbids creating, retargeting, editing or
  merging one, because a bare `gh pr create` targets the repository's default
  branch, which may be production rather than the project's target. The PR stage
  records the project's PR base branch (else its default branch, else `main`)
  before dispatch. Retries, resumes, and conflict resolution use this same
  target. An explicit PR restart reads the current setting for the new
  attempt. An older in-flight turn with no recorded target needs a retry before
  it can record delivery. The PR stage creates with `gh pr create --base <target>`, retargets existing
  PRs with `gh pr edit --base <target>`, and reopens a closed PR only after
  GitHub confirms its base. The PR stage and resolver require a matching
  base before recording a PR, including one already merged. The supervisor
  keeps checking until GitHub lists the PR and reports whether the open PR
  conflicts. A merged PR needs no mergeability result. During these stages,
  monitor observations cannot update delivery metadata.

  The PR model checks the exact remote base without local merge drivers before
  pushing and again before each GitHub write. On conflict it stops without
  merging. The backend checks the workspace head against origin. It skips the
  merge check only when the workspace and origin both hold a commit whose
  publication is settled: the head GitHub reports for a matching open PR, or
  the commit this session already proved pushed. Otherwise it checks the
  fetched base using the graph publisher's driver-free merge check
  (`build-pipeline/branch-push.ts`), which accepts every base name a PR may
  target. Git's own error output from these checks goes to the backend log
  only; the stage fails with a fixed message, so nothing from stderr reaches a
  Linear or GitHub comment.

  The result is recorded on that PR session (`prPublication`) with the commit
  judged (`prPublishedHead`), origin's commit (`prRemoteHead`) and when it was
  first recorded (`prCheckedAt`); `build-pipeline/pr-publication.ts` holds the
  rules. A pushed proof is rechecked on every supervisor pass and stops
  counting once the workspace or origin moves. A merged PR counts only when
  its head is the workspace commit (GitHub keeps it after the branch is
  deleted); an older merged PR of a reused branch is ignored. GitHub's
  mergeability counts only for the PR head that is the judged commit, so a
  report about the previous push is waited out. Waiting for GitHub to list
  the PR or report mergeability is bounded at ten minutes after the push was
  proven; then the stage fails with a retry, because the PR session may have
  stopped before its GitHub write.

  Resolve conflicts uses its own configured model. It fetches the target by
  its exact ref and merges the fetched commit, never `origin/<target>`, which
  a single-branch clone or a narrowed refspec leaves stale. It commits locally
  with the repository's merge tooling and validation and hands back to a fresh
  PR session on the same target once Git has no merge, rebase, cherry-pick or
  revert in progress, no conflicted index entry, and no tracked change beyond
  the ones already uncommitted at the handoff (`prTrackedBaseline`, a digest).
  Untracked files never block it. The graph shows the next PR attempt ahead.
  If a conflict remains after three handoffs, the pipeline stops for
  intervention; retrying the stage counts handoffs afresh from the failed
  session, and a restart supersedes them. Restarting a resolver, or a PR
  session that follows a conflict handoff, supersedes only that session and
  what followed it.

  A code rewind's force-push authority is consumed by the first PR or Push
  session that reached origin, including one that pushed and then stopped on
  a conflict. When the force-push is still owed after an unpushed conflict,
  the next PR prompt pins the lease to the commit origin held at that
  conflict's check, so a push someone made since is refused.

  If GitHub reports a conflict on the published PR, Resolve conflicts pushes
  the resolution directly and the supervisor checks GitHub again. Neither
  resolver may change the PR itself or rebase the verified commits.

  The Build Pipeline graph's publisher checks the configured base and asks
  for manual retargeting if an existing PR points elsewhere. It routes an unpublished conflict to its resolver and
  repeats publication with the resolved workspace, up to three publication
  attempts. The mergeability check and GitHub write are separate operations. Either ref
  can still move after the last check, and the existing post-publication
  conflict stage remains available.
- **`push-no-pr`** starts the Push stage (`pr` session, `creating-pr` phase,
  the Pull request step's model and instructions) under
  `BRANCH_PUSH_SESSION_LABEL`, with `pushBranchPrompt`: commit what remains, push,
  open nothing. Retry, restart, pause, usage and the transcript use the PR stage machinery, and a
  code rewind's force-with-lease rule still applies. It is an agent turn rather
  than a backend push because Verify allows uncommitted leftovers and only a turn
  can judge which are part of the work. It cannot be skipped. When the turn ends,
  the backend asks origin (`branchPushState`, `git ls-remote`) whether the branch
  has HEAD; if not, the stage fails and can be retried, so the run cannot claim a
  push that did not happen. The labels read "Pushing branch", "Retry push stage"
  and "Restart push stage", and the board card "Pushing".
- **`commit-only`** starts nothing. The pipeline completes at once, recording
  how many uncommitted paths remain.

A run without a PR is a clean success: `phase` is `complete`, and the Kanban
ticket moves to Review as usual, with a comment saying what happened. Compared
with a run that opened a PR, it never reaches `detect_pr`, the conflict stage or
`pr_monitor_watch`, and writes no `prUrl` to the ticket or the environment.
Checks that a pull request belongs to this pipeline exclude push-only sessions and unpublished conflicts, so an older merged PR on a reused environment blocks neither a restart nor
a code rewind. A later PR stage still sees a PR previously published by this pipeline.
A coordinator that started the build reads the same sentence in its completion
notice.

If an earlier attempt of the run opened a PR and a restart then ends in
`push-no-pr`, the push updates that PR, which stays open, and the last node's
inspector links it. Nothing closes a pull request.

## Notes

Notes is the last step on the line, after the PR (or the "No PR" outcome). It
is not an agent stage: it has no session, costs nothing and cannot fail. The
node (`kind: "notes"`) is drawn ahead like the PR and is complete when the run
is, which makes it the last step reached: a finished run opens on Notes, where
the follow-ups are, unless the user has picked another node. Arriving there also
scrolls to it (`landOnSelection`), at any width and over a remembered pan: the
stacked column puts Notes at the top with its inspector below, and a tab hidden
when the run finished lands when it is shown. It happens once per arrival, so the
reader's own scrolling survives another pane taking over. On a failed run it
stays readable, its status says "So far", and selection stays on the step that
failed. Only a cancelled run that never shipped omits it.

Its inspector (`PipelineNotesView`) shows the whole key information document
(`KeyInformationDocument`, the same one the key information tab renders), led
by the **test results** the Test step recorded, with a button that opens that
step (`PipelineNotesLead`). They come from the record, never from what an agent
wrote, so the brief's own list of tests is then titled "Tests the agents noted"
and gives no total. Its [test gaps](test-step.md#test-gaps) follow under **Tests
need a look** (`TestGaps`), grouped by reason: five reasons with three names
each, then how many more the Test step lists. A build without a Test step has no such lead.

**Needs a look** comes next, ahead of the at-a-glance tiles and the summary.
It opens collapsed to its header and count; only the header toggles it, so the
items inside stay selectable, and each mount starts collapsed again. With
nothing flagged it is a one-line note instead, left out while a test gap is
shown above it. The list comes from `pipelineFollowUps`
(`@orkestrator/protocol/build-pipeline-notes`), a pure reading of the record:

- criteria the newest live Verify marked `not-checked`, with what was missing;
- the brief's `notDone` entries;
- review issues still `open` or `partially-resolved`;
- tests whose result is not `passed`, unless the Test step has
  [settled them](test-step.md#what-the-results-say).

A double click on the node (Enter, or its "Open notes in a tab" action) opens
the same reading on a full pane: the `key-information` tab with `view: "notes"`.
A pipeline has one such tab, separate from its key information tab, which keeps
showing the brief alone. Both keep only the pipeline id and read the record, so
they follow every update and survive a reload.

A finished run opens that tab and selects it. The backend does this when the
pipeline completes (`ensureBuildPipelineNotesTab` in
`apps/backend/src/core/storage/sessions.ts`, called from the recovery
module's `complete`): it adds the notes tab to the environment's authoritative
layout, in the pane holding the pipeline tab, else the active pane, and makes it
that pane's tab and the active pane. So a run that finished while no client was
watching it (the app closed, the window on another environment, or the run on
another node whose pipelines this window had not loaded yet) still lands on
its notes: a client hydrating the environment adopts the backend's selection.
An Electron window keeps its own selection, so it follows the notes tab once,
when it first sees `completionPublished` on the tab with a new
`completionRevision`, including a manual Notes
tab already open in that window
(`applyCompletionNotesArrival` in
`apps/web/src/lib/pane-layout-authoritative.ts`), the way it follows a newly
published setup terminal. Manual Notes openings have no completion marker and
leave other windows on their selected tab. A user who then picks another tab is
not pulled back.
The shared layout merge preserves the completion marker when the backend and
renderer concurrently add the same Notes tab. Full-layout saves also retain it
on an existing tab for the same environment and pipeline. Closing Notes removes
the marker with the tab, so a later manual reopening stays unmarked.
Successful completion is the only trigger, so a reload never reopens old notes.
A failed run keeps its failure inspector selected and does not automatically
open Notes; terminal ticket reconciliation still follows the durable failure save.

The renderer also reacts to a completion it observed
(`apps/web/src/lib/build-pipeline-completion-notes.ts`): a pipeline the store
held in an earlier phase arriving as `complete` opens or focuses the same tab
without waiting for the layout round trip. Both derive the tab id from
`keyInformationTabId` (`@orkestrator/protocol/pane-layout`), so they merge into
one tab. An open notes tab is focused rather than duplicated; a full layout
opens nothing and shows the existing tab-limit notice, leaving the Notes step
selected without evicting a tab. The observer acknowledges the handoff in a
bounded, window-local node-scope slot before opening Notes. A later backend
publication cannot override a newer selection, even if the user closed Notes
in the interval. A layout-first publication likewise suppresses the later
observer activation. The successful completion save records its own backend revision as
`completionRevision` on the pipeline and publishes that same identity on Notes.
Later terminal reconciliation leaves it unchanged; a restarted attempt gets a
larger revision when it completes. Both event orders acknowledge that identity,
including a `complete` to `complete` snapshot when a disconnected window missed
the intermediate phases. Layout merges and full saves retain the greatest
published completion revision on a retained tab. An unrelated pipeline update
cannot clear an acknowledgement. Legacy publications without a revision retain
the boolean fallback, cleared only by an observed transition out of completion
or an environment change.
Publishing the same or an older completion revision again is a backend no-op,
including after the user has selected another tab.

The PR stage passes the same list to `prPrompt`, which has the description
carry a `## Needs a look` section, so the person merging sees it. Each item is
copied word for word, kept even when the agent thinks it no longer applies
(a note goes after it instead), after an agent reworded a required item it
believed was out of date. Every prompt that writes a pull request description
(PR, the description step, the Create PR button and Multi Review's auto-PR)
carries `PR_CHECK_CLAIMS_RULE` (`packages/protocol/src/pr-prompt.ts`): a check
is listed as passed only when command output from the writing session shows
it passed. The test plan gives a reason for each listed check that session
did not run. Earlier results may appear under a separate evidence heading
with the stage and tested commit. The Create PR and Multi Review auto-PR
workflow checks the drafted body before passing it explicitly to PR creation.
Follow-up items go into
the prompt whole or not at all, with test evidence first: at most 30 items,
within 64 KiB of serialized JSON. Oversized items are skipped so shorter
items can still fit. When entries overflow, the PR stage writes the complete list to
a read-only, Git-excluded artifact and names its path in the prompt. This keeps
each log path and item intact. A graph's `pull-request-description` builder does
not receive the list yet.

## Worker mailboxes

Every session on the line is a worker with its own agent mailbox, addressed
`pipeline-worker:<sessionKey>` in the pipeline environment
([coordinator](coordinator.md#pipeline-worker-mailboxes) has the whole
contract). A node is one worker: each reviewer of a pass, Prepare's package
preparation, Consolidation, Address Findings, Verify, Rework, PR and conflict
resolution, in every round, and a "Previous attempt" node's sessions are
cancelled workers. The pipeline tab adds no tab, control or read for them: the
graph still reads only the record, and the workers list (`pipelineWorkers`,
`packages/protocol/src/pipeline-worker-mail.ts`) is derived from the same
record by the mail directory and by `get_build_pipeline`.

What the pipeline does for mail:

- Mail queued for the running session becomes that session's next turn when
  its turn ends, before the supervisor advances the stage, through the same
  pending prompt attempt a queued user message uses. The attempt's request id
  is kept on the session (`mailDeliveries`, newest 20).
- A coordinator's `deliverNow` is steered into the running turn under the
  pipeline lock, as the tab's own steer is; a steered build or fix drops its
  preparation result the same way.
- A fan-out reviewer and the consolidation take their queued mail as a
  follow-up turn before their result is accepted, with a fresh result key.
  Mail during fixed-snapshot validation cancels and archives that validation
  run before the writable mail turn; preparation and validation then certify
  the new state.
- Every turn carries its worker's own mail identity: the workflow-result
  server on a tool-mode turn, otherwise a credential scoped to the worker's
  mailbox, or on OpenCode a signed `mailCapability` in the turn's system
  instruction (`BuildPipelineContext.workerMailTurn`).
- A worker's own transcript is its session's committed transcript, which the
  coordinator reads with `get_tab_transcript` and the worker's address.

## Stage table and the built-in template

`BUILD_PIPELINE_STAGES` (`apps/backend/src/core/build-pipeline/stages.ts`)
lists the stages in the order a run meets them, each with its place in the
rounds, its workspace boundary (`write`, `read-only`, `guarded`, `system`)
and the result it submits. The supervisor takes session labels, phases,
result kinds and the read-only and guarded boundaries from it. The built-in
Build Pipeline graph template (`@orkestrator/protocol/graphs/builtins`,
plan item 108) describes the same stages, and
`graph/builtin-templates.test.ts` pins the two together with the routing
rules (`stageAfterReview`, `verificationPassed`,
`pullRequestNeedsConflictResolution`), the default and maximum iterations,
the reviewer cap and the saved step defaults. Change a stage, a rule or a
bound and that test fails until the template says the same.

Package preparation has phases of its own. Its session is
`package-preparation` (labelled "Package Preparation Session"), and the
pipeline is `preparing-package` (in the default order that phase is only ever
the [Test step](#a-build-that-tests-after-its-fixes)) while that session and the validation run it
plans are in progress, in the first round as in later ones; the header shows
"Preparing review package". The label is display text only: code tells
preparation apart by the phase. Retry, restart, resume and recovery of the
phase open a fresh preparation session (`startReviewPackagePreparation`);
restarting it records a `review-package` request, and it cannot be skipped. A
single-review Build or Rework turn that prepares the package inline keeps its
own phase. Builds before storage version 12 stored preparation as a `rework`
session while the pipeline was `reworking`;
`storage/package-preparation-phase-upgrade.ts` moved those records once.

## Constraints

- The graph reads the pipeline record (plus the environment's PR monitor state
  for the PR status node). Selection, zoom, pan and collapse never reach the record.
- Transcripts are read as before: the shown stage's body through
  `get_build_pipeline` with `prioritySessionKey`, once per revision and only
  while the tab is active and the stage is shown, within the existing patch
  budget. The graph adds no polling; the live clock ticks only while a node
  runs and the tab is active.
- The renderer's point reads (`hydrateBuildPipeline`) name the detail
  fingerprint they hold (`knownDetailFingerprint`, `""` for none). The detail
  is the record's heavy, slow-changing fields, listed in
  `@orkestrator/protocol/build-pipeline-detail` (task snapshot, structured
  review, validation run, checked test list, round review reports, key
  information, per-session review reports and fix results, and so on); measured on 2026-11-14 they were
  75–85% of six completed records of 122–212 KB, which were rewritten 2,700 to
  6,700 times each. The backend fingerprints the detail when it saves a record
  (and on first read of one another process wrote) and, when the caller's
  fingerprint still matches, answers the record without it (`detailOmitted`).
  The renderer merges its held copy back, so its store keeps the complete
  record; any change to a detail field changes the fingerprint, so it arrives
  whole on the next read. An older backend ignores the argument and sends the
  whole record. Coordinator tools, node forwarding, scoped snapshots, list
  summaries and action responses do not send the argument and keep the whole
  record.
- A control read (one that asks for no transcript) also names the control
  fingerprint it holds (`knownControlFingerprint`, `""` for none): a
  fingerprint of the renderer record without its detail and without its live
  fields, listed in `@orkestrator/protocol/build-pipeline-live` (the
  revision, the stall warning, and each session's usage, activity and
  transcript cursor). A running stage checkpoints its transcript every 5 s,
  and a checkpoint moves only live fields, so while the fingerprint matches
  the answer is those fields alone (`controlOmitted`, `live`), which the
  renderer lays over the record it holds. It names the fingerprint only while
  its store holds the revision the fingerprint was learned at; a record
  installed any other way (a list row, a resync) and a live answer that does
  not fit the held record both lead to a full control read. Any other change
  changes the fingerprint and arrives whole. Measured with
  `apps/backend/scripts/control-read-bytes.ts` (network-bytes 2001), an idle
  client's reads for one running stage fall from 315 KB to 9 KB a minute.
  `get_multi_review_workflow` takes the same argument, with the reviewers'
  and sessions' progress fields as its live fields
  (`@orkestrator/protocol/multi-review-live`). An older backend ignores the
  argument; a transcript read does not send it.
- New record fields are additive and optional; the pipeline guard accepts
  records without them. Records written before rewinds existed load as before
  and are superseded by their first restart like any other. Sessions written
  before `headAtStart` existed offer no code rewind; records without
  `roundReviewReports` rerun Review when an earlier round's Address Findings restarts.
  Review sessions without a `validationHeadAtStart` and panel passes without
  `reviewFanout.workspaceBaseline` predate the read-only guard and are not
  certified against one.

The graph's live qualification (to-do 0315, retired 2026-11-10) and the live
rewind, PR retry and phone checks (to-do 0405, retired 2026-11-10) are on the
manual-test checklist (to-do 7568).

## Completed interactive Build attempts (internal foundation)

The backend-only `startFromCompletedBuild` entry point can admit an already
finished Build attempt in a running existing environment. It records the
original provider session, a bounded copy of its transcript, its prompt tab
identity (`adoptedFromTabId`), the committed baseline for code rewind, and a
Build-authored key-information patch. The first display round is 1 (stored
iteration 0).

Admission precedes supervisor work. Normal source linkage and environment
configuration still run, then the supervisor skips workspace setup and Build
and enters the usual Review preparation path. It sends no turn to the original
session. Restarting Build uses the ordinary ticket-based session path and
retains the superseded original attempt and transcript.

The manual Auto-pipeline launch below supplies this admission data after the
user reviews its draft.

### Manual Auto-pipeline promotion

The toolbar's **To pipeline** button acts on the active tab, when that is an
open interactive native agent tab in a prompt environment. A running turn
disables it with an explanation. The button re-reads eligibility
(`auto_pipeline_sources`) every two seconds while the window is visible; that
read uses only storage, the persisted dispatch flags and the backend's observed
turn activity, and never starts or contacts a bridge. Drafting itself asks the
provider for the tab's status and refuses a busy or unreachable tab. Existing
pipeline environments and coordinator or pipeline review launchers do not offer
promotion.

The tab's own agent writes the draft. The button sends the tab an ordinary
message (`autoPipelineDraftPrompt`, `packages/protocol/src/auto-pipeline.ts`)
asking it to call `convert_to_pipeline`, an Orkestrator MCP tool listed on the
general server to every interactive tab of a prompt environment that belongs to
no pipeline (`agent-tools-auto-pipeline.ts`). Asking for a pipeline in plain
chat takes the same path. The agent works from its own record of the session
(which its provider has already compacted) and from `git status`, `git diff`
and `git log`, so no transcript or diff is copied into a prompt and nothing
about drafting depends on how long the session ran. The tool's input is the
ticket and the Build handoff together.

The tool only records a draft. It never creates a ticket or starts a pipeline:
confirming is the user's click. The backend, not the agent, reads the checkout's
fingerprint and the tab's newest dispatched request when the tool is called, and
refuses a changed checkout or a newer message in the tab at confirmation. A
second call replaces an unconfirmed draft. Asking again when neither has changed
returns the existing draft without another message. Cancelling a request stops
the drafting turn, and only that turn: the stop is request-scoped
(`NativeAgentService.stopRequest`) and leaves the tab alone once a newer turn
the user started has replaced it or the drafting turn has ended. A cancel that
arrives before the tab accepted the drafting message only stops preparation and
never stops the tab. A turn that ends without the tool being called fails the
request with that reason; the wait itself ends after 30 minutes. A draft the
agent submits after a failed or timed-out wait still reaches the tab.

The user edits the title, description and ordered acceptance criteria before
confirming. Generated Build notes and the pending paths are shown read-only.
Cancel creates no ticket or pipeline; a failed draft offers retry and plain
Multi Review. Drafts and confirmation receipts are backend-owned SQLite records.

Confirmation rechecks the source tab and checkout, creates an in-progress ticket,
commits pending work with normal Git hooks, and admits a completed Build on the
existing environment. The normal pipeline tab becomes active. The graph's first
Build attempt retains the original transcript, cut at confirmation to what
adoption accepts (the first message and the newest that fit within 5,000
messages and 4 MiB, with long strings shortened; `auto-pipeline-transcript.ts`),
and immutable generated notes;
its inspector also shows the reviewed acceptance criteria. The usual Review,
Address, Verify, delivery, conflict resolution and Notes lifecycle follows.
Restarting Build creates an ordinary ticket-based session and retains the
original as the first attempt. Pipeline records and ticket linkage provide the
same sidebar, coordinator and PR ownership as any other pipeline.

The created ticket has no delivery choice of its own, so it follows the default
("Open a PR, don't merge"). Changing the ticket's **When verified** choice before
Verify passes applies to this run, as for any ticket build. After adoption the
run starts at package preparation: with one reviewer a Package Preparation
Session plans validation, the backend runs it, a read-only Review Session reads
the sealed package, and Verify decides delivery.

`mise run test:agent:auto-pipeline` qualifies this whole path in a real browser
against a disposable profile whose only agent is Pi on a loopback fake model
([agent-testing.md](../development/agent-testing.md#auto-pipeline-flow-fake-model)):
drafting, title and criterion edits, confirmation, the promotion commit, the
adopted Build, commit-only delivery finishing while another environment is
shown, and the finished graph after a reload.
