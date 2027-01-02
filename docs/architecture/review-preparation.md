# Multi-review preparation

Status: Living — multi-review pipeline; a command waits up to 12 hours for the machine.

Reviews run validation this way only in projects that chose full validation
before every review. By default a build pipeline or Multi Review reviews first
and runs the tests its change needs after the fixes
([the Test step](test-step.md), with its [Multi Review](test-step.md#multi-review)
section). There, preparation commits, starts the test list and seals the
package without running anything. What this page says about validation before
review, the repair of its failures, Verify and the automatic pull request after
a clean review describes the other order. The package, the panel, consolidation
and the controls are the same in both.

Manual multi-review and pipeline review preparation use the same three stages:

1. An agent commits the relevant safe changes and discovers a validation plan.
   A refused plan names each wrong entry and why (`reviewValidationPlanIssues`),
   for example `$.commands[2].dependsOn[0]`.
2. An environment-owned worker executes that plan and captures evidence.
3. The backend seals one package, then gives every reviewer its reference.

The agent is no longer responsible for waiting on commands, ingesting their
output, calculating exit codes, or assembling the evidence package. Pipeline
implementation and fix prompts request focused development checks; the following
preparation stage owns the final full validation pass. Workers a coordinator
sends to Multi Review are held to the same split
([coordinator](coordinator.md)).

Later pipeline stages read that evidence rather than repeating it, and no stage
runs extra tests to decide whether a failure is the branch's doing. Sealing
classifies each failing test from evidence that already exists
([failure triage](#failure-triage)). Address Findings runs targeted checks for the files
it edits and fixes the recorded failures that relate to the ticket or the
branch; for one it believes unrelated it cites the triage, and it never runs a
check against the target branch. With the pre-existing repair switch on (the
default) it also tries to repair failures the merge base already has
([below](#repairing-pre-existing-failures)). Multi Review's Address Findings follows the
same rules against its branch
([below](#multi-reviews-address-findings-repairs-failed-validation-too)). It ends by submitting a typed fix result
([below](#the-address-findings--verify-handoff)). Verify is a quick acceptance review of
the diff, read alongside the recorded package and that result. It runs no
suite, typecheck, lint or build, never builds or tests the target branch, and
creates no worktrees. It judges each failing test rather than each command: a
`related` failure blocks unless the diff shows a repair, an `unrelated` one
never blocks unless an acceptance criterion names it, and an `undetermined` one
blocks only when its diagnostics tie it to the change. A blocking failure sends
the round to Rework. Verify uses narrow checks for missing test evidence or
for criteria it cannot judge from the diff and recorded evidence. A criterion
that needs a slow run (a corpus
or parity comparison, a full suite) is handed to the pipeline as a
[long check](pipeline-long-checks.md) instead, which holds Verify until the
run's result reaches it. A check the ticket itself names stays in scope
(`VERIFICATION_TICKET_CHECKS_RULE`): Verify settles it from recorded validation
that shows its result, runs it, or marks its criterion not checked with the
reason. If the check has no criterion ID, Verify reports its status and
evidence in the verdict rationale, with a reason if it did not run. It never
calls one out of scope, never passes one on another agent's claim, and never
reruns a failing one under a different tool or interpreter. Verify runs the
test files that own the changed code before passing a criterion that depends
on them when no completed recorded check covers those files. This applies
when the package is missing, has no results, or has only incomplete or
unrelated results.

## The Address Findings → Verify handoff

Address Findings is a typed stage like Review and Verify. Its turn opens an `address-findings-result`
workflow result slot, the same kind Multi Review's Address Findings step submits
(`build-pipeline/context.ts` `workflowResultKind`), over the tool transport
(`submit_address_findings_result`) or, where the rollout keeps it off, the provider-enforced
schema. The prompt (`addressFindingsValidationInstruction`) says what goes where:
`summary`, `filesChanged`, `commandsRun` with each check's result, the repairs
and their commits in `notes`, and every finding left unaddressed and every
excused failure, with its triage evidence or demonstrated environmental cause,
in `limitations`. The contract's own rule holds: `complete` is true only when
no check still fails and `limitations` is empty.

- **Missing or malformed.** A turn that ends without an accepted result gets
  the stage's one reminder and then fails the stage, as Review and Verify do
  (`awaitStructuredResult`, `remindMissingStageResult`). A structured-output
  result the contract rejects fails the stage with the contract's error. The
  tool rejects it at submit time instead, so the model corrects it in its turn.
- **Refused while it says it is complete.** See
  [A refused Fix report](#a-refused-fix-report).
- **Accepted.** `finishAddress` (`build-pipeline/service-recovery.ts`) copies
  the result onto the Address Findings session as `addressFindingsResult`, bounded by
  `PIPELINE_ADDRESS_FINDINGS_RESULT_LIMITS` (`packages/protocol/src/build-pipeline-address-findings-report.ts`:
  4,000-character summary, 48 files, 20 checks with failed checks kept first,
  10 notes, 10 limitations, cut entries counted in `omitted`), opens Verify and
  consumes the slot. An incomplete result (`complete: false`) still goes to
  Verify, which judges the round.
- **Verify reads it** (`verificationAddressFindingsReport` in
  `build-pipeline/address-findings-report.ts`) as an untrusted JSON evidence frame
  (`<address-findings-result-json>`, framed by `ADDRESS_FINDINGS_RESULT_FRAME_INSTRUCTION`
  from `review-evidence-frames.ts`), as another agent's claim to check against
  the diff. Only this round's live Address Findings session after its latest review
  counts. A round whose clean review went straight to Verify, or whose Address Findings
  was skipped or never had a result accepted, has no report and Verify says so.
- **The validated commit stays in history.** Verify credits a repair only when
  it comes after the commit validation ran on, and validation is not rerun. The
  Address Findings prompt (`validationHistoryRule`) therefore forbids rebasing,
  amending, squashing or resetting the validated commits and has Address Findings merge
  the target branch when a repair needs upstream commits. Before Verify, the
  stage asks `get_environment_commit_ancestry` whether that commit is an
  ancestor of the captured HEAD and states the answer in the prompt
  (`validationAncestry` in `build-pipeline/stage-prompts.ts`). When Git cannot
  answer, the section is left out and the verifier checks the ancestry itself.
  A graph's Verify node captures no HEAD, so it always checks it itself.
- **Older sessions.** `addressFindingsReportKind: "address-findings-result"` on the session is the
  recorded marker of a typed Address Findings turn. An Address Findings session without it was
  started before the typed handoff. Its transcript is never read as a report:
  when its turn ends it fails the stage with an error naming the reason (a retry
  runs Address Findings again with a result slot), and a Verify already started
  after it is told no Address Findings report is available.
- **Downgrade.** The storage migration that renamed the stored workflow names
  (to-do 4740) is a downgrade fence: an older backend refuses the database
  rather than reading these sessions.

The pipeline inspector shows an Address Findings session's report above its transcript
(`PipelineAddressFindingsReport.tsx`).

## A refused Fix report

A report that says `complete: true` beside a failed command or a limitation is
refused. That rule covers every Fix report: Address Findings and the Build and
Fix hand-overs of a pipeline, Multi Review's Address Findings and its
preparation hand-over, and a graph's `address-findings-result` ports. Only the
last result of each command counts, so a check that failed and then passed does
not block. Agents used to answer the refusal by sending the report again
without the entry, and the user never learned what failed. Two things prevent
that (`packages/protocol/src/fix-report-entries.ts`):

- **The refusal says what to do.** It names up to 8 blocking commands and
  limitations, each at its own path and cut at 160 characters, and counts the
  rest. It lists the honest ways on: run the check again and report the new
  result, set `complete` to false, or move a remark that blocks nothing to
  `notes` word for word. It says not to remove an entry. It never holds a
  command's output. Secrets are redacted, also those with no shape of their own
  that a flag, variable, header or request body gives away
  (`redactShellSecrets`).
- **A dropped entry stays visible.** The result slot remembers the blocking
  entries of every refused report (`refusedEntries` in
  `workflows/result-service.ts`), also when only `validate_workflow_result`
  refused it, which is why that tool is not read-only for a Fix report. They
  survive a backend restart and move to the slot that replaces it in the same
  session: a reminder, a message or a resume after a pause. A slot is retired
  and its entries handed on in one transaction, and a slot that is replaced
  before it was prepared passes them on too. When the accepted report neither
  lists nor explains an entry, the service adds it to that report's `notes`,
  first, with `KEPT_ENTRY_NOTE_PREFIX` in front. Nothing is refused or held
  back for it, so the build goes on without the user.

Entries are told apart by a digest of their whole text, never by the shortened
text that is shown: a command as its exact line, a limitation without regard to
case, spacing and closing punctuation. An entry is accounted for when:

- `commandsRun` lists the same command line with any result;
- the limitation stands in `limitations` or `notes` as a remark of its own, or
  a note opens with all of it (three words or more) and goes on after a break;
- a note or limitation quotes either in backticks or quotation marks, in full
  or as the refusal shortened it, and says something about it.

Text that merely contains a limitation explains nothing, and neither does a
quote that fits two entries. A reworded limitation therefore shows as left out.
The text the user sees only says that the accepted report does not say what
became of it. In a later refused report, a check that passed or carries an
excuse its contract accepts is settled; a pipeline accepts no excuse.

A slot remembers 256 entries and then only that there were more. The notes name
the first 24, several to a note (one per line), and count the rest. The agent's
own text makes room for them: past 512 notes its last ones are joined, and in a
graph's artifact, whose size is limited, its longest texts are shortened and
say so. Only a graph report at that limit made of nothing but file names,
command lines and short texts is stored without the entries.

An agent's note or limitation that starts like one of Orkestrator's is reworded
to name the agent when the report is accepted (`disownKeptEntryNotes`), so only
Orkestrator's notes are read as such.

The pipeline inspector and Multi Review's Address Findings step show these
entries under **Left out of the accepted report** (`KeptReportEntries.tsx`).
Preparation keeps no report, so its entries go into the package's limitations
and show on the Review package step. Verify is told what such a note is
(`KEPT_ENTRY_NOTE_RULE`), and a coordinator's message about a completed Multi
Review lists those that fit after the outcome and counts the rest.

The entries are notes, not a field of their own, so the report's format is
unchanged: an older version shows them among the notes, and a graph's artifact
type still fits. A turn on the provider's structured output has no slot. Multi
Review and graph steps then keep the entries in a closed row of the same store
under a key of their own (`rememberRefusedReport`), so a repair turn is compared
with the refused report also after a backend restart. A graph step remembers
every Fix report of a refused answer, since the repair turn sends all its
outputs again. A pipeline stage on that transport fails with the refusal
instead.

## Multi Review's Address Findings repairs failed validation too

Multi Review's Address Findings fixes the round's failed validation as well as
the reviewers' findings, under the pipeline's rules. Every way it starts gets
the same instruction (`multiReviewAddressFindingsValidationInstruction` in
`build-pipeline/prompts.ts`): the reused consolidation session, a fresh
session, the replacement for a lost session, a custom Address Findings
(`review/address-findings-dispatch.ts`), the unattended step
(`review/service.ts`), and the graph engine's automatic Address Findings node.
It is built from the pipeline's own pieces:

- **The evidence.** `recordedValidationSection` names the review package and its
  `validation`, `validationReport` and `failureTriage`, with
  `VALIDATION_REPORT_GUIDE` and `FAILURE_TRIAGE_GUIDE`. Before dispatching a
  writable repair turn, the backend verifies the sealed package and its hashed
  artifacts and supplies the failed or incomplete commands from those verified
  bytes. A legacy inline package includes bounded excerpts of failing output.
- **The repair rule.** Fix every recorded failure that relates to this branch's
  changes and rerun that exact command, even when it is the full suite,
  typecheck, lint or build. Passing recorded commands are not rerun.
- **The stopped-early exception.** Some commands run their checks in order and
  stop at the first failure, so the later checks have never run. For one of
  these, Address Findings reruns the check that failed and runs only the
  unreached checks that cover the branch's changes
  (`STOPPED_EARLY_RERUN_RULE`, in the pipeline and in Multi Review). It lists
  the rest in a `Not run:` note, which does not make the result incomplete, and
  in the pipeline's key information under `notDone`. The note starts with the
  total count and groups the checks when there are more than a few, because the
  stored copy of a note is cut at 600 characters. A failure in one of those
  checks can therefore surface later, in CI or another round. The alternative,
  rerunning the whole command, made one session spend three hours running
  about 140 browser checks for a repair that was already committed. A command
  that ran everything and then failed, or that timed out, is still rerun in
  full. So is one whose quick first stage (guards, format, lint, typecheck,
  build or setup) failed before the checks behind it started: `mise run test`
  starts no test group when its guards fail, so without the rerun the suite
  would never run for the branch: Verify runs the owning tests at most.
- **The excuse rule.** A failure unrelated to the branch may be left as
  pre-existing, flaky or environmental only on the triage's `unrelated`
  verdict or a demonstrated environmental cause, never by changing unrelated
  code or tests. Nothing is run against the Multi Review's base branch.

Multi Review has no ticket, so "related" means related to this branch's
changes and the instruction names no acceptance criteria. No verifier follows,
so two pipeline parts are left out: the validated-commit history rule and the
Address Findings result contract. The session instead names each check, each
repaired failure with its commit, and each excused failure with its evidence in
its final summary. Structured Multi Review results keep a nonzero rerun marked
failed in `commandsRun`. The result can complete when every remaining failure
on that command has an `excusedFailures` entry naming the failure, reason and
evidence, and there are no unresolved failures or limitations. The built-in
graph template uses `address-findings-result@2` for this contract.
A review persisted without a package has no recorded validation to repair.
On the default engine, a failed or incomplete recorded check can start
automatic Address Findings even when the consolidated report is empty.
The clean-review shortcut to Auto-PR requires both an empty report and no
recorded validation to triage.

## Repairing pre-existing failures

Verify excuses a failure confirmed on the merge base. The validation report
reads `passed-except-pre-existing` when the other execution evidence supports
that outcome ([below](#the-validation-report)). The step that
fixes issues still tries to repair it. Settings → Review has a switch,
**Address Findings also fixes pre-existing test failures on the base branch**
(global `addressFindingsRepairsPreExisting`,
`packages/protocol/src/address-findings-pre-existing.ts`). It is **on by
default** since 2026-12-03, when the user asked on the validation ticket for
the fixing step to try pre-existing failures too; only an explicit `false`
turns it off. The switch is disabled when the command node does not advertise
support. It is a review preference, so a command node hands it to the
machines it controls (`INHERITED_GLOBAL_SETTING_KEYS`) and it can be reset to
the default.

- **Off.** Every Address Findings prompt and Verify prompt is what it was
  before the switch existed: the repair rule fixes failures related to
  the ticket or branch and the excuse rule lets the rest be left with evidence.
  `build-pipeline/prompts-pre-existing.test.ts` pins those texts by digest.
- **On.** After the unchanged repair and excuse rules, the prompt adds a
  pre-existing rule (`preExistingFailureRepairRule` in
  `build-pipeline/prompts.ts`): repair each recorded failure the validation
  report labels `pre-existing` (in a package without `validationReport`, a
  triage reason of `failed-on-merge-base`, `failed-on-target-ci` or
  `failed-on-same-base`) by fixing its cause, never by weakening,
  skipping or deleting the test; commit each such repair on its own, apart from
  the branch's own fixes; rerun only the repaired check; and list each repair
  separately (a `Pre-existing repair:` note in the pipeline's Address Findings
  result, or its own entry in Multi Review's summary). One that cannot be
  repaired within a reasonable change is left with its evidence. Repair the
  root cause of a flaky test when the ticket explicitly requires it or the
  failure is related to the branch. For incidental flakes, follow the
  repository's flaky-test register instructions or leave the failure with its
  evidence. `unrelated` and `undetermined` failures keep today's handling. The
  rule is given only with recorded validation, where those labels exist.
- **A clean review still reaches Address Findings.** In the Build pipeline a
  review with no findings used to go straight to Verify, which passes a
  pre-existing failure without anything trying to fix it. With the switch on,
  a clean review whose round recorded a failed or incomplete check goes to
  Address Findings instead (`stageAfterReview` with
  `recordedValidationFailed`, `build-pipeline/service-helpers.ts`); it also
  repairs any failure the branch caused there rather than in a later Rework
  round. With the switch off a clean review routes as before. Multi Review
  already sends a clean review with failed validation to Address Findings
  ([above](#multi-reviews-address-findings-repairs-failed-validation-too)).
- **Verify.** When this round's Address Findings ran with the switch on, the
  pipeline's Verify adds `VERIFICATION_PRE_EXISTING_REPAIR_RULE`: a
  pre-existing failure repaired by a commit after the validated headRef, still
  present at HEAD, counts as repaired; one Address Findings left follows the
  usual excuse rule; a "repair" that weakens or skips the test does not count.

**When it is read, and where it is recorded.** Each Address Findings run takes
the value in force when it starts, so a change made while a review is running
applies to the next Address Findings, and the choice is kept with the run so
its prompt can be reproduced:

| Run | Read when | Recorded on |
| --- | --- | --- |
| Build pipeline | its Address Findings session opens (`build-pipeline/stage-prompts.ts`) | the session, `addressFindingsPreExistingFailures` (`excuse` or `repair`); Verify of the same round reads it there |
| Multi Review | Address Findings is queued (manual, automatic, custom or restarted) or an unattended Address Findings request is created (`review/service.ts`) | backend workflow metadata for the Address request; every dispatch, retry and session replacement (`review/address-findings-dispatch.ts`) reads the recorded value, never the live setting |
| Graph Address node (`address-findings`, `pipeline-address-findings`) | the activation is first dispatched (`graph/node-agent.ts`) | the activation, `addressFindingsPreExistingFailures` |

Multi Review keeps the renderer snapshot in its existing shape for both
policies. The backend stores metadata only for `repair`. Graph activations
also record the field only for `repair`, so their default shape is preserved.
A graph's Verify node does not know the Address node's choice and keeps
today's rule.

**The value a client sees.** A config that never changed the switch has no
field. `get_config` reports the effective value (`redactGlobalConfig`,
`commands/validation.ts`), so a client shows what its backend does without
knowing that backend's default: an older backend still reads absent as off.
The settings form stores `true` or `false` once the user changes it, never
an unset, for the same reason. An older client's `patch_global_config` unset
for this setting writes an explicit `false` on current backends. The
`reset_global_settings` command removes the override and restores the backend's
default.

**The trade-off.** Repairing pre-existing failures makes pull requests larger
and mixes unrelated fixes into a change, even in their own commits; and builds
running in parallel on the same base can each repair the same failing test and
then conflict. The switch was off by default from 2026-11-26 for that reason;
on 2026-12-03 the user chose to have the fixing step try pre-existing failures
by default, accepting the trade-off.

## Fresh discovery for arbitrary repositories

There is deliberately no cross-round command-plan or result cache. Each round
examines the current instructions, tree, changes, CI, manifests, task definitions,
scripts, and toolchain. The prompt assumes no language or package manager and
does not use a fixed list of configuration filenames as a freshness heuristic.
An explicit preparation retry also discovers a new plan.

The plan identifies the exact committed HEAD, commands, relative working
directories, prerequisites, exclusive resources, weights, timeouts, scopes and
coverage limitations. Each command's `scope` is `changed` when it runs only the
tests the change adds or edits (or the tests that own the files it changes) and
`general` otherwise; discovery lists a `changed` command first and never lets it
replace a required suite. General-suite coverage and duplicate-command suppression
cannot suppress a changed-scope result. Plans from before scopes existed read as `general`.
The worker records executed cases in `testsRun` when the runner reports them.
It reads the focused and changed runners' own totals, or subtracts Bun's
skipped and todo cases from its closing total. A `changed` command fails
when its output shows it ran no tests or shows missing named files in a
literal Bun invocation. Named files are checked within each invocation, so
a later repeat cannot cover a missing file. Use the repository's focused
runner for per-file executed counts, including with quiet output. Commands
with no recognizable test evidence keep their exit-code status.
The discovery schema and built-in graph ports use `validation-plan@2`, which requires `scope`; graph type `validation-plan@1` keeps the
earlier shape (`REVIEW_VALIDATION_PLAN_V1_SCHEMA`), because a versioned graph
type never gains a required field. Runtime validation bounds the plan to 32 commands and 24,000 UTF-8
bytes. Dependencies must refer to earlier commands, so cycles are rejected.
Missing prerequisites are limitations, not implicit permission to install tools.

The worker uses Orkestrator's Bun runtime and Bash, including inside Docker; the
reviewed repository needs neither a JavaScript manifest nor application code to
host the worker. Project commands still need their own declared tools installed.

The backend sends the control program and request over standard input, using
`docker exec -i` in containers. Only a start includes the worker source. The
control process launches the detached worker through the same launcher, with
the request on its standard input as a private file in the run's artifact
directory (unlinked once the child holds it) rather than a pipe, so a child
that stops reading can never block the control. At both steps the small Bun
launcher checks the 1 MiB limit and the parent's SHA-256 digest before running
the program. This keeps the scripts and plan out of
Linux's per-argument size limit and leaves the plan limits above in force.
A request that fails those checks is reported as an invalid launch request; an
error the verified program raises (for example a missing workspace) gets the
control's own failure message instead.

After claiming a run, the control process waits up to ten seconds for the
detached worker's first snapshot. If the worker exits before writing one, no
command ran, so the control records the run as failed ("Validation worker could
not start") and every later status or start returns that failure. A worker
still starting when the wait ends is left alone and is never launched twice;
the heartbeat check reports it if it never starts. Startup probes read the
state file through the same guarded reader as status (no links, regular files
of at most 1 MiB, this run and plan), and only the exact claim this control
wrote is replaced by the failure. Cancellation returns a run that has already
settled, including a confirmed launch failure, unchanged: its stale-heartbeat
recovery applies only to planned and running runs. It needs proof that the worker
is gone: no process has its id, or the one that has it is not the worker the
state file identifies (`identity`: its start time, in UTC, and on Linux the
boot). A process that has ended but was not collected by its parent counts as gone.
A state file from before that field counts a process with the id as the
worker, unless that process started after the file's last heartbeat. A worker whose
process is there but that writes nothing for 10 seconds after a cancellation or a
command's Stop is ended, with everything it started, under the rules of
[A test runner that hangs or is gone](test-step.md#a-test-runner-that-hangs-or-is-gone).
`validation-worker.docker-live.test.ts` (slow tier, opt-in with
`ORKESTRATOR_TEST_DOCKER_IMAGE`) drives these steps through the real
`docker exec -i`. The Container live qualification workflow runs it against
its freshly built image on both architectures, weekly, on demand and on pull
requests that change the worker, the validation service or the suite.

Discovery also plans provisioning: build artifacts a suite reads, a missing
local environment file created from its committed example and throwaway
services started by repository-owned tasks run as earlier commands the suites
depend on, and a missing secret or credential becomes a limitation. In a local
environment the worker hands every command the environment's own Docker
Compose project name and reserved host port block, so services started for
validation never reach another workspace's
([environment isolation](environment-isolation.md)). A dependency install is
planned only where the repository itself runs one, as its own command rather
than chained in front of tests: a changed lockfile can belong to a packaging
template that does not install in place, and a chained failure would be reported
as failed tests.

## Execution and parallelism

### OpenCode submission-tool ownership

OpenCode's workflow-result MCP connection is warmed up before dispatch, but
temporary permissions are granted only immediately before the prompt. The
provider verifies a `connected` MCP status (HTTP success alone is insufficient),
persists the owning request in session metadata, and reads the permission grant
back before dispatching. Each turn exposes only its selected submission tool
and the validation/status helpers; ordinary turns deny the workflow tools.

Status readers, including a review tab inspecting a session through a separate
provider, never restore permissions. Backend workflow owners settle by request
ID under the same per-session lock as dispatch. Cleanup requires a terminal
assistant response belonging to that request, not an idle status alone: an
accepted asynchronous prompt may not have appeared yet. A stale cleanup cannot
revoke a newer turn, and provider recreation recovers ownership from metadata.
Explicit abort also retires the owned grant. No renderer or live event is
required for completion or cleanup.

The opt-in OpenCode compatibility suite exercises the real server against a
local mock model and authenticated result store, including an idle observer
between grant and prompt, successful submission, and provider recreation.

### Validation commands

Commands with satisfied prerequisites can overlap. `changed`-scope commands are
admitted first, so the change's own result exists even when an unrelated suite
later stalls or the host runs out of capacity; the rest keep plan order. The automatic concurrency
budget is four: weight-one commands can run together, while internally parallel
or memory-heavy commands use weight two. Overlapping resource names serialize;
`*` reserves the runner exclusively. Selecting Run on a queued command
overrides these limits and host capacity and resource checks for that command.
Prerequisites still apply. Discovery must explicitly assess parallel
safety rather than infer it from a command's name.

A failed prerequisite skips its dependants, direct and indirect, with an explicit
reason. The run fails with "Validation dependencies could not be scheduled" only
when nothing is running and a whole scheduling pass settles no command. Independent
checks continue, preserving useful evidence from a failing suite. Command
timeouts range from one second to two hours as discovery plans them; a project's
[`timeLimits`](test-step.md#project-rules) allow up to 12 hours in a Test step. Cancellation, timeout, and output
overflow terminate the command's process group. A worker-death watchdog also
terminates its command groups. Intentionally detached commands are unsupported.

Each non-cooperative command receives `ORKESTRATOR_VALIDATION_DEADLINE_MS`, the
epoch millisecond at which its timeout kills it; a cooperative command's budget
is execution time, so it gets none. The browser suites
(`tests/playwright-review-validation.ts`) use it: under review validation they
stream one line per finished test (Playwright's `list` reporter) and set
Playwright's `globalTimeout` to stop before that deadline, reserving up to a minute, so a run cut
short ends with Playwright's own report of the tests it interrupted rather than
silence. The worker records that end as a timeout
([how it tells](test-step.md#a-command-that-is-too-long)).

A repository can mark a slow suite as on demand in
`.orkestrator-test-scheduler.json` (`commandProfiles[<command>].onDemand`,
parsed by `testSchedulingPolicy`): `when` lists path globs (`*` within a
segment, `**` across segments) and `instead` optionally names a cheaper command.
When the change (`git diff origin/<target>...HEAD`) touches none of the `when`
paths, the worker runs `instead` in the planned command's place, or skips it.
The plan and the result keep the planned command line, and the result's
limitation says what ran instead and why. A skipped suite covers nothing. When
the worker cannot read the changed paths, or the backend could not name the
target branch, every command runs as planned. This repository marks `test:full`
(replaced by `test`), `test:slow`, `test:all` and the real-stack
`test:agent:*:isolated` suites, with the trigger paths the testing guide gives for each
([Choosing validation for a change](../development/testing-guide.md#choosing-validation-for-a-change)).

Each workspace has one validation lock, preventing separate review jobs from
interfering. Waiting for another job, or for room on the machine, is bounded by
`ORKESTRATOR_TEST_QUEUE_TIMEOUT_MS` (default 12 hours). Once one command has
waited that long, the others of the run share one more minute
(`review/capacity-budget.ts`): after it they only take what is free when they
ask, and a cooperative runner whose groups all wait is stopped. How long
waits are kept short is in
[When the machine is full](test-step.md#when-the-machine-is-full). Backend or UI
restarts reconnect to the existing run rather than launching duplicate commands.
An uncertain/stale worker is reported as an error and requires explicit recovery;
it is never treated as evidence that a command did not run. The error says when it
last gave a sign of life and whether its process is still there. Only a
[Test step](test-step.md#a-test-runner-that-hangs-or-is-gone) recovers by itself: it
cancels the run, which ends a worker that hangs, asks
again while that settles nothing, and goes on once it is confirmed that nothing
of it still runs.

A worker can be cut off at any point, so no lock it leaves holds the workspace for
good (`review/workspace-lock.ts`). The lock appears together with its owner's run
id, and a waiting run takes it over when the owner's worker is certainly gone, when
the owner's run ended more than 3 seconds ago, or when the lock has had no
readable owner or state for 30 seconds. An owner that wrote nothing for 2 minutes
although its process is there is ended first, by the rules above. Any other owner
that may still live keeps it.

A run is settled once. The control that saw its worker fail to start and one that
cancels can act at the same moment, so each looks at `state.json` and replaces it
under a lock of its own run (`state-lock`, `review/state-lock.ts`), and keeps what
the other settled first. The system frees that lock when its holder ends. The worker
does not take it: the `fenced` mark keeps out one whose run was given up.

## Evidence and sealing

The worker streams stdout and stderr directly into private files under
`.orkestrator/review-artifacts/<run-id>/`. Captures are bounded to 32 MiB per
stream and 256 MiB per run. Exceeding a bound fails that check and records that
the evidence is incomplete. Raw output does not return in control responses or
enter the preparation agent's context.

Durable result metadata records actual exit status, duration, byte counts,
artifact paths, and SHA-256 digests. Files become read-only when closed. Clean
Git status and HEAD are checked before and after execution; a changed snapshot
cannot be certified. Package generation checks the expected HEAD again and
verifies captured artifact hashes.

The sealed manifest contains the plan and validation metadata alongside the
existing diff and review context. Reviewers share its immutable package
reference. Integrity verification checks both the manifest and hashed logs.
Reviewer prompts request summaries first, targeted reads of failure evidence,
and no duplicate full validation pass. Large successful logs are not injected
into reviewer prompts. Read-only files and hashes detect accidental changes;
they are not a security sandbox against a malicious project command.

The backend also seals the reviewed diff beside the package (`diffArtifact`,
`review/diff-artifact.ts`). A diff above 512 KiB is additionally sealed as
parts targeting 256 KiB, preferring file and hunk boundaries (`diffChunks`: at most 64,
each with its 1-based `index`, digest-named path, byte count, SHA-256 and the
changed paths it holds; their bytes concatenate to the whole diff). Reviewer
N of a panel of M reads parts N, N + M, N + 2M and so on in full and the other
parts' file lists for context. A single oversized file can span several parts,
and an oversized hunk can be continued in the next part. Bespoke panels with
enough usable reports consolidate and record any uncovered part numbers in the
report. Multi Review Retry restores stopped slots that own uncovered parts.
Graph consolidation requires full part coverage. Its file permit checks the
package and every referenced part before dispatch. A lone reviewer reads every part in turn
(`PACKAGED_REVIEW_WORKING_RULES`). A 2.9 MB diff had otherwise left reviewers
spot-checking it with searches. Integrity verification checks every part as
it checks the diff, and a part that cannot be written leaves the package with
the whole diff and a limitation. An older backend ignores `diffChunks`.

The package reference records the exact paths of the diff and its parts
(`diffPaths`), checked against the package before each dispatch. The reviewer's
prompt lists them with the package's own path, because a reviewer that looked
for them with a file pattern could have its whole command refused. A reference
written before the field existed points to the package's `diffArtifact.path`.

Reviewer locations are pinned to the reviewed commit: the packaged reviewer
prompt names `headRef`, and every `line` a reviewer reports is the line at that
commit (`git show <headRef>:<path>`, or the new side of the diff), never one
read from a worktree that may have moved since; one it cannot place there is
`null` with a `symbol`. Address Findings is told the same and finds a moved
location by file and symbol.

### Per-test results

Clicking a row of the validation table expands it to that command's tests:
file, then each `describe` group, then the test, with failed, passed and
skipped counts and durations. Groups holding a failure open by default, and a
failing command opens on its failures. Each failing test links to command
output and displays an error snippet when one is available. The tree shows
matched verdicts, including flaky tests that
passed a retry. The status cell shows the totals.

The worker publishes command status at exit and collects the list in a
time-bounded subprocess (`review/validation-test-collector.ts`). It writes
`validation-NN.tests.json` atomically and publishes totals in the result's
`testSummary`. Its sources, best first:

1. **JUnit XML.** Each command gets an empty, private
   `ORKESTRATOR_TEST_REPORT_DIR`. The worker reads every report written there,
   or, when no private reports exist, the default JUnit files that differ
   from a bounded metadata snapshot taken at launch: Maven's `target/surefire-reports` and `failsafe-reports`,
   Gradle's `build/test-results`, `test-results/`, `reports/`, and JUnit-named
   files at the command's working directory. Bun, Playwright, pytest, Jest,
   Vitest, Go (through `gotestsum`), Maven, Gradle and .NET loggers all write
   this format. A report whose recorded working directory lies outside the
   workspace is of a throwaway project a test made, and is skipped.
2. **The test lines the command printed.** Bun, Playwright's `list` reporter,
   Vitest, Jest's verbose output, pytest `-v`, `go test -v` and `-json`, cargo
   test and cargo-nextest are recognized. A runner that prints only failures
   lists only failures.
3. **The failure triage** in the review package, when neither found tests.

This repository's runners print only failures, so they write JUnit when the
variable is set (`scripts/test-report-dir.ts`). That covers `mise run test`
(each root group and each package suite through `bun-test-tier.ts`) and
`test:files`, which copies the report it already writes. The browser suites
add Playwright's `junit` reporter (`tests/playwright-review-validation.ts`).
A command that names its own report flags needs nothing more than writing into
`$ORKESTRATOR_TEST_REPORT_DIR`. Preparation does not add reporter flags
itself: a `$` in a planned command would stop the changed-scope count check
from recognizing it.

Collection reads up to 200 reports of at most 32 MiB each (64 MiB total).
It counts all readable JUnit cases and saves up to 20,000 rows in 16 MiB.
Failures take priority, and the tree reports omitted rows and partial counts.
Each of at most 1,000 failure snippets holds up to 4,000 characters. The
`get_review_validation_tests` command reads the saved list and joins verdicts
from the workflow's sealed package after checking its digest. Asked with
`lookFor`, as the Test step does, it also says what each failing test lacks on
the machine ([test-step.md](test-step.md#a-test-this-machine-cannot-run)). Concurrent
commands that share a working directory can pick up each other's reports
in the default locations. Each command has its own
`ORKESTRATOR_TEST_REPORT_DIR`.

## Failure triage

A failed aggregate command (`mise run test`, `playwright test`) says nothing
about which of its tests failed or why. Read as one blocking failure, a test
already failing on the target branch sent a pipeline round its loop: Rework could
not repair it, spent the round proving it fails on the target branch,
validation ran the same suites again, and Verify failed again until the
iteration cap. Package generation (`generateReviewPackage`) therefore writes
`failureTriage` into the sealed package
(`packages/protocol/src/validation-failure-triage.ts`): every failing test the
failed and incomplete commands' output names, classified from evidence that
already exists, plus one bounded rerun on the merge base (below). The
classification itself runs no test, and on the real failing artifacts of a
production pipeline it took about half a second (two seconds with the CI read).

The classifier (`validation-failure-classifier.ts`) runs inside the environment,
local worktree or container, through `bun -e`, and is shipped as the source of
one self-contained function. It reads:

- **The recorded output.** Bun (`(fail)` lines, the stack frame naming the
  test file, since a parallel run interleaves file headers, and each package's
  `N fail` total), Playwright (the closing `failed`/`flaky` lists), Vitest,
  Jest and pytest. A command whose output does not account for its failure (a
  type or lint error, a crash, a timeout, a total its listed tests do not
  match) is `unattributed` and is judged from its diagnostics as before. The Test
  step seals its runs with `seal_change_test_run`, which names the format, lint, type
  and guard checks among them, and for those the triage also says
  [why they failed](test-step.md#why-a-check-failed).
  `outsideTests` says that Bun or Playwright reported an error outside any test.
- **The branch diff and the test's static import graph** (`Bun.Transpiler` and
  `Bun.resolveSync`, which follow tsconfig paths and workspace packages; every
  bunfig `preload` counts as each Bun test's own import). A test that is
  changed, imports a changed file closely (see below), or whose test or helper
  files name a changed path or a changed directory is `related`. Helpers are the files the test
  reaches through its own imports that live under a `tests`, `testing`,
  `fixtures`, `mocks` or `e2e` directory, are test files, or carry a test,
  spec, fixture, mock, stub or fake part in their name (`*-test-support.ts`);
  a preload is not one test's own helper. Any other module in the import graph
  counts only when its code names a changed file's full path, as a module that
  reads that file at run time does; a directory or a bare file name there does
  not. **A root file whose name many files carry** (`AGENTS.md`,
  `package.json`) has no longer path than its name, so naming it proves
  nothing. It counts only where the code reads it from the root: by a relative
  path that leads there, joined onto the root folder, or by its bare name in a
  call that reads files. A name that comes from a list counts where that same
  variable is joined onto the root and read. A path that starts in the working
  directory (`process.cwd()`, a bare name, `path.resolve("x")`) is judged by the
  folder the test ran in, which is read from the file name the runner printed; when
  nothing shows it, the path proves nothing. A mere mention leaves the test `undetermined`, never
  `unrelated`. Comments never count: each file is read without them (Bun's
  transpiler). A directory match reports that directory as `changedPath`.
  Before this rule, a doc comment naming `apps/web` in a protocol module that
  most backend tests load made a web-only branch's backend failures `related`.
  **Import distance.** A changed file makes a test `related` by import alone
  (`imports-changed-file`) only within `MAX_RELATED_IMPORT_HOPS` (2) import
  edges of the test's own code: the test file and the helpers it reaches
  through other helpers. A file one of them imports is one hop away, one
  module further is two, and a bunfig preload is itself one hop away. A
  changed file the graph reaches only further away leaves the test
  `undetermined` with `reaches-changed-file-indirectly`, never `unrelated`:
  the verifier still sees it. Both reasons report the distance as
  `changedPathHops` beside `changedPath`. The walk is breadth-first by
  distance, so the closest changed file is the one reported. A backend
  test's graph holds over a thousand files, so before this limit a change to
  one widely shared module made most of the repository's failures `related`
  and blocked Verify until the verifier argued each away. Replayed against
  this checkout (to-do 6920, 2026-11-09), the ten owners flake case 6862
  recorded as `related` through
  `native-agent/projection-encoding.ts` (at 3 and 8 hops) are now
  `undetermined`, as are case 6600's seven owners had their branch changed
  `web-annotations.ts` (3 and 4 hops); with `storage/service.ts` changed, the one
  owner that imports it directly stays `related` and six become
  `undetermined`. The limit does not help with a module that most production
  modules import directly, such as `packages/protocol/src/logger.ts`: every
  test reaches it within two hops, so a change there still makes nearly every
  failure `related`. A fan-in rule (how many test files reach the changed
  file) would cover that case, at the cost of building the reverse graph of
  every test per triage.
  A change to configuration every
  test loads (manifests, lockfiles, tsconfig, bunfig, mise, test setup) leaves
  an untouched test `undetermined`, as does an unresolvable local import.
  Playwright and pytest failures are `undetermined` unless other evidence below
  decides them: an end-to-end spec drives the whole application.
- **The runner's retry verdict.** A Playwright test that passed on retry is
  `unrelated`.
- **The repository's flake registry.** An open row in
  `docs/tests/flaky-tests/**/0000-index.md` naming the test adds the reason
  `known-flaky` and never changes the verdict: a registry row cannot excuse a
  real regression in code the branch changed, so a known flake in untouched
  code reaches the verifier as whatever its other evidence makes it.
  Repositories without that layout skip this source.
- **The target branch's CI on the merge-base**, read with `gh` only while a
  failure is still `related` or `undetermined`: the merge-base commit's check
  runs, then the tail of each failed GitHub Actions job's log, parsed the same
  way. A test that failed there is `unrelated` (`failed-on-target-ci`). An
  unreadable or missing CI result is a limitation, never an error.

The backend (`validation-failure-triage-service.ts`) then adds the one source
only it holds: another pipeline in the project on the same merge-base that
recorded the same failure without its own change being `related` to it
(`failed-on-same-base`, `failuresSharedOnBase`), and then reruns failing
tests on the merge base itself (`validation-merge-base-rerun.ts`):

- **Which failures.** A candidate is an unchanged Bun test file with a known
  path and no target-CI or same-base failure evidence. The rerun checks that
  each file is tracked on the baseline and has supported Bun setup, then takes
  up to eight eligible files, prioritizing related and undetermined failures.
- **Snapshot and setup.** The review package pins the target and head commits
  before collecting its diff. Triage computes the merge base from those same
  commits and verifies the detached checkout's HEAD before testing. Dependencies
  install from the applicable frozen Bun lockfile with lifecycle scripts
  disabled. Tests run from their owning package, with its Bun configuration
  and supported explicit preloads. Supported build prerequisites run first.
  Local reruns use the backend's managed Bun and their own reserved port block
  and Compose project.
- **Evidence.** A completed single-file run must name the test explicitly and
  account for its results. Diagnostics match by a fingerprint of the error and
  what it received (`validation-bun-diagnostics.ts`), also when the error holds
  another one inside it, and whatever line of the file it is on. A failure with matching diagnostics adds
  `failed-on-merge-base` and the report labels it `pre-existing`. An explicit
  pass adds `passed-on-merge-base` as context and is excluded from shared
  pre-existing evidence unless independent evidence confirms a base failure.
  Skips, different failure diagnostics, load errors and partial output do
  not change the original verdict.
- **Bounds and cleanup.** Baseline work waits up to thirty seconds for a host
  validation reservation. Its steps share a five-minute budget, with up to
  three minutes per install or build and ninety seconds per test file.
  A supervisor in the execution environment enforces each deadline, including
  inside Docker. Cleanup checks that the specific worktree registration and
  directory are gone. It leaves the checkout in place when process termination
  is uncertain. Limits and setup failures carry bounded diagnostic categories
  in the report. A step that ended while something it started still runs has two
  seconds for that to end before it is stopped and its exit code discarded: on a
  busy machine, one look at its processes is no proof that it left one behind.

Package references and
archived validation summaries carry a compact `failureSummary` (64-bit digests
of each test's key, never titles) for that lookup and for the loop breaker.

The triage is evidence for the round, never a gate on sealing: if the
classifier cannot run, the package is sealed without it and a limitation says
so. Its input travels as one `bash -lc` argument inside containers, so the
changed-file list is cut to fit (`MAX_TRIAGE_PAYLOAD_BASE64_BYTES`) and a cut
list stops any failure being called unrelated on import evidence alone.

### The validation report

Package generation also writes `validationReport`
(`packages/protocol/src/validation-report.ts`), derived from the package's own
`validation`, `validationPlan` and `failureTriage` and never from a new run. It
is what every reader starts with:

- `outcome`: the round judged for this change. `passed` when at least one check ran,
  every check that ran passed, and any planned changed-scope checks have
  passing evidence; `passed-except-pre-existing` when checks failed but every
  failing execution is accounted for by its own listed tests, all planned
  changed-scope checks passed or were covered by a passing changed-scope check, every failure's triage verdict is `unrelated` and each is labelled
  `pre-existing` (or `flaky` beside one), so validation passed for this change
  and the failures are the merge base's; `failed` otherwise, including a
  failure no listed test explains or failures counted but not listed. Prompts
  tell readers not to report a `passed-except-pre-existing` change as failing
  validation or unverified. Absent when no checks ran and on older reports.
- `changedTests`: the result of each `changed`-scope command, apart from every
  other suite, so a failing unrelated suite cannot hide whether the change's
  own tests passed. Each entry carries `testsRun` when the command printed a
  count. When it is empty, `changedTestsNote` says why (no plan, no
  `changed` command, or validation that does not line up with the plan).
- `failures`: every failing test the triage listed, with one label:
  `caused-by-change` (verdict `related`), `pre-existing` (it also failed on the
  merge base: `failed-on-merge-base`, `failed-on-target-ci` or
  `failed-on-same-base`), `flaky`
  (passed on retry), `unrelated` or `undetermined`. Merge-base evidence decides
  the label first, as it decides the triage verdict. `onMergeBase` says what
  the merge-base rerun showed for that test (`failed` or `passed`), when it ran.
- `unexplainedCommands`: commands that did not pass without a listed test
  accounting for it, to be judged from their output.

Reviewer, Address Findings and Verify prompts point at it before the triage
(`VALIDATION_REPORT_GUIDE`, `PACKAGED_REVIEW_WORKING_RULES`), and the
validation table tags `changed` rows and prints their result on its own line.

### The loop breaker

`validationStallReason` (`build-pipeline/validation-stall.ts`) runs when Verify
fails, before the next round starts. When no acceptance criterion failed, every
failing test is listed and no command is unattributed, and either every failure
is `unrelated` or the round failed exactly the same tests as the previous one,
the pipeline pauses (`pauseCause: "supervisor"`) instead of dispatching Rework. The
round is queued as a `restartRequest`, so Resume runs it as it would have run;
the pause message also offers steering the fix or cancelling. A failed
criterion is always work for Rework, and the iteration cap still fails the
pipeline as before.

## Read-only reviewers and the Git guard

Reviewers read the sealed package, never write. Multi Review and the Build
Pipeline run them the same way: when a package exists, every reviewer session
is created and prompted in provider plan mode with `readOnly: true` (the
fan-out host's `reviewerMode: "plan"`; for a single pipeline reviewer,
`startStage` and every redispatch of its session, including repairs, reminders
and user messages). OpenCode reviewers also get the constrained reviewer shell.
Codex skips its implementation-plan instructions and plan approval marker on
explicitly read-only turns, and Cursor marks a read-only session's rows
`planReview: false`, so neither offers a plan to approve in any tab. A
pipeline review opened in a native tab also omits the mode picker, Shift+Tab
mode cycling, plan approval and Address all, including for earlier
transcripts. A message typed into that tab is sent read-only in plan mode too:
native dispatch checks the tab's `build-pipeline-session:` key against the
pipeline record (same environment, session key and provider session, and a
packaged review) before adding the boundary
(`native-agent/pipeline-review-turn.ts`). The pipeline dispatches fixes
separately.
Consolidation is a report-only turn and is read-only too. How strongly
read-only is enforced depends on the provider: Claude (with its OS sandbox)
and Codex enforce it, OpenCode and Cursor configure it, Grok treats it as
advice.

A worktree that moves while reviewers read marks the review stale, in both, and
stops nothing: reviewers read the immutable package, so their reports still
describe what they read, and they can be wrong about the code as it is now. A
Build Pipeline panel records it on `reviewFanout.snapshotStale` and then on the
Consolidation session as `reviewWorktreeChanged`; a single review on its session.
A Multi Review records `reviewWorktreeChanged` when its reviewers finish, comparing
the worktree with the package's head and the paths it left uncommitted. Both tabs
show a notice. A worktree that cannot be read says nothing. A package that fails
integrity verification (`reviewSnapshotStale` on a Multi Review with a package) is
a different fault and still fails the stage: the evidence itself changed.

Verify keeps a read-only Git guard on every provider
(`workspace-read-only-guard.ts`, applied by `build-pipeline/read-only-guard.ts`):

- **Before dispatch** the backend records HEAD and the Git-visible uncommitted
  paths through `get_environment_uncommitted_paths`, the same probe for local
  worktrees and containers. A state it cannot observe fails the stage before any
  session exists. Review and panel passes take the same baseline, for the stale
  mark.
- **At submit time** an acceptance check on `verification-result` refuses a result
  with a correctable `worktree_changed` error that names the moved HEAD or the
  paths, so the agent can put the tree back and submit again within its turn. A
  refusal spends no correction budget.
- **When the result is consumed** the pipeline compares again, and a change fails
  the stage with the paths or HEAD in the error. Nothing is reset; the worktree is
  the evidence.

Graph runs' reviewer nodes keep their own guard (`graph/agent-guards.ts`), which
this does not change. Scope is Git's: ignored files, `.git` internals, paths
outside the worktree and edits to a path that was already uncommitted are
invisible. Review sessions and panel passes recorded before the guard existed
carry no baseline and are never marked.

**Compatibility.** `reviewWorktreeChanged` on a Multi Review is written only when
the worktree moved. Its guard refuses unknown keys, so an older client cannot read
that one review until the next preparation clears it; every other review is
unaffected. The pipeline's fields are additive to a record whose guard ignores them.

## The same controls in both

Multi Review and the Build Pipeline keep a panel the same way:

| Situation | Behaviour |
| --- | --- |
| Pause, then resume | Only what the pause interrupted runs again: its reviewers, and consolidation continues in its own session. A Multi Review cannot pause while reviewers run |
| Restart consolidation | Consolidation alone, on the reports it has |
| Retry a failed review | With a report in hand, only failed and interrupted reviewers run again, and stops hold. With none, stopped reviewers run again too |
| Restart one reviewer | In any state, optionally on another model in a Multi Review; its peers carry on |
| Stop one reviewer | Consolidation runs without it; a late result from its turn is denied |
| Skip | Pipeline: any agent step. Multi Review: the reviewers still working (`skip_multi_review_step` with `review`), or Address Findings, which returns to `ready` with no pull request |
| Rewind code to a step | Pipeline: any step that recorded its head. Multi Review: preparation (the pinned head) and Address Findings (the package's head) |

Differences that remain, by design: Preparation and consolidation of a Multi Review
cannot be skipped, because everything after them reads what they produce. A Multi
Review's pull request step cannot force-push, so a rewind over commits the upstream
already has is refused there rather than journaled as on a pipeline.

## Launching from a client

The renderer's Multi Review button, the CLI's `review launch` and a command
node's coordinator all run the same backend path (`launchMultiReviewButton` in
`commands/registry-controller-workflows.ts`, registered as `launch_multi_review`
and `launch_controller_multi_review`). It fills omitted rows, the target branch
and the review instruction from saved settings, reuses an active review, and
writes the root tab into the environment's pane layout, so a client that goes
away mid-launch cannot leave a review without a tab. A client learns about the
tab from the `pane-layout` resource change, as it does for any backend-created
tab, and may focus it from the returned `ui.tabId`.

The environment's node, not the window, decides the models. A plain click or
⌘M sends only the request id and the environment, and the node resolves every
row (`multiReviewButtonStart` → `multiReviewDefaultRows`) from its saved
settings and its own model catalogue, through the protocol's shared launch
resolver. The configure dialog opens on the same answer, read from
`get_multi_review_launch_defaults` each time it opens; its rows are not
editable until that answer arrives, and it will not start while the read is
failing. A window's copy of another machine's catalogue starts on the bundled
Codex list and is refreshed only when something loads it, so letting the
window resolve rows once launched a model the node's login refused. The
pickers still list the window's copy, which a launcher now reloads from the
node's cache each time it opens. A failed launch or defaults read, an unknown
command included, is shown as an error; the window never resolves the rows
itself.

## Lifecycle and visibility

The header's restart control selects the work currently in progress. During a
build or fix it restarts the implementation turn, during validation it restarts
the test run, and during a dedicated package-preparation turn it rediscovers the
validation plan. A cancelled validation run or pending review retry also routes
to preparation. The older backend command `retry_build_pipeline_review` remains
available to existing command clients: it explicitly discards the current review
package and report and starts a fresh review attempt, even when the pipeline is
paused or failed. The renderer does not call that command, and the public
`orkestrator` CLI does not expose it.

Authoritative worker state lives in an atomically replaced, size-bounded state
file with a heartbeat. Workflow snapshots project that state to both review UIs.
Switching tabs/environments or unmounting a component does not cancel validation.
Explicit cancellation, pipeline pause, and environment stop/delete drain active
workers. A persistent cancellation marker prevents delayed launch requests from
starting a cancelled run.

The UI shows per-command status and duration, limitations, and separate discovery
and snapshot, validation, and packaging timings. Progress remains recoverable
after reload. Legacy in-flight preparation results and older packages without
log hashes remain readable during upgrades.

A Multi Review saved by an older version can be paused in its structured Address
Findings (then called Fix), a step nothing starts any more. Resume goes on with it
in the same session (`resumeStep`). The new request is saved together with the
`addressing-findings` phase, because `isMultiReviewWorkflow` refuses that phase
without one and a refused record is hidden from every control, Cancel included. When
the session is proven gone, the review returns to `ready` instead: its `error` says
why, the findings stay, and Address Findings opens a new session with the whole
report. If that cannot start either, Retry returns to the report: a failed review
that has one is never consolidated again just because its session is gone. Tests:
`review/legacy-fix-resume.test.ts`.

## Auto-fix and auto-PR

This section describes the order that validates before review. In the default
order the same settings lead through the Test step, and every automatic pull
request waits for it ([when it runs](test-step.md#when-it-runs)).

`autoAddressFindings` and `autoPr` are fixed on the workflow at launch. The
launch dialog opens its two checkboxes on the saved app-level settings
(`multiReview.autoFix` and `multiReview.autoPr`). Coordinator launches
(`launch_multi_review`, whose fields are `autoAddressFindings` and `autoPr`)
take the same saved values unless the call sets them, and a
requested `autoPr: true` turns an omitted Auto-address findings on
(`multiReviewAutomation` in `coordinator/launch-defaults.ts`). Both paths then
run the same `MultiReviewService` code:

| Step | Durable record | Recovery after restart |
| --- | --- | --- |
| Consolidation with findings or validation to triage and `autoAddressFindings` | report saved with `phase: interactive`, `addressPromptPending` (`queueDefaultAddressFindings`) | The supervisor delivers the pending handoff under its reserved request id. Failed attempts persist and fail the review after three |
| Consolidation with nothing to fix and `autoPr` | report saved with `phase: ready` and `autoPrLaunch: { basis: clean-review, state: pending }` in one save (`queueCleanReviewAutoPr`); no Address Findings | The supervisor launches the PR as below while the review is still `ready` on that clean report |
| Address Findings runs in its ordinary interactive tab | `addressFindingsSession` observed `running` | Observation resumes from the provider session |
| Address Findings turn finished on its own, `autoPr` | `addressFindingsSession.status: idle` and `autoPrLaunch: pending` in one save (`queueAutoPr`) | The supervisor retries the launch under `multi-review-pr:<id>`, which the native-agent layer deduplicates |
| PR session | `autoPrLaunch: launched` with its tab, or `failed` after three attempts | A launched PR is never repeated |

The PR queues after a complete structured result, an interactive handoff that
finished on its own as the conversation's last turn, or a consolidated report
with no issues or coverage gaps and no recorded failed or incomplete validation.
The clean route applies to any launch with `autoPr` enabled. Its intent is
marked `basis: clean-review` and is
delivered only while the review is still `ready` on that report; starting a
Fix first drops it, and a review that moved on records `skipped`. An Address Findings run that fails, is stopped, is superseded or cannot be confirmed
records `skipped` with its reason, or nothing when the session failed. The
review stops there. A custom Address Findings never starts a PR, and a new Address Findings drops an
undelivered PR intent so the PR cannot race it. Every PR intent records the
Address Findings attempt that authorized it (`autoPrLaunch.addressFindingsIdentity`). Status notices and
`get_multi_review` therefore never present an earlier PR as the outcome of a
later Address Findings; that the Address Findings step's changes need a manual PR update. `autoPr` without `autoAddressFindings`
means a PR after an Address Findings run the user (or `address_multi_review`) starts. The PR
session pushes the branch and opens the pull request; nothing merges.

The Multi Review graph template for this order (`multiReviewValidateFirstTemplate`,
`@orkestrator/protocol/graphs/builtins`) describes these rules; the built-in the
designer shows describes the default order: `multiReviewAutoFixDue`,
`queueCleanReviewAutoPr`, `queueAutoPr` and `fixResultCompletes` in
`review/auto-pr.ts` decide the route, and `review/steps.ts` holds
each step's result kind and turn (`MULTI_REVIEW_STEP_TURNS`,
`MULTI_REVIEW_INTERACTIVE_FIX`). `graph/builtin-templates.test.ts` pins the
template to them. The template cannot express an Address Findings run the user starts by hand
after an `autoPr`-only launch; that stays an engine behaviour.

## The engine setting (item 301)

Multi Review can run on the graph runtime instead of its own engine (plan
Phase 3, D5). The app setting `multiReviewEngine` (Settings → Review →
Multi Review runtime; `"bespoke"` or `"graph"`, absent is bespoke) picks the
engine of each new review; `ORKESTRATOR_MULTI_REVIEW_ENGINE=graph|bespoke`
overrides it for testing. The default stays `bespoke` until the graph runtime
has soaked and the user decides to flip it; the bespoke service is not
retired. A running review keeps the engine it started on.

Every launch surface (the dialog, `launch_multi_review`, an operator's
`start_multi_review`, the CLI's `review launch`) still calls
`MultiReviewService.start`, so all of them follow the setting. On `graph` the
service records `engine: "graph"` and `graphRun.runId`
(`multi-review-<workflow id>`), and its first pass launches a graph run of a
Multi Review template inlined as a copy. In the default order that is the
built-in up to the consolidated report, and the service runs Address Findings,
the Test step and the pull request itself, as on the bespoke engine. In the
order that validates before review it is the whole of that order's template
(`review/graph-template.ts`): `engine` dropped, `targetBranch` and
`reviewInstruction` added as parameters, and the target branch written onto the
package and pull request system nodes. Roles are bound from the review's own
input: the preparer is `reviewModel` (else `addressFindingsModel`), the
reviewer panel is the reviewers in order with their lenses, the consolidator is
`consolidationModel` (else the preparer), the addresser is `addressFindingsModel`,
and the pull request describer takes the saved `pr` default. The template's
`autoAddressFindings` parameter and `autoPr` are the run's
parameters. The review instruction is the run's optional
`reviewInstruction` input (`markdown@1`, up to 128 KiB encoded); a longer one
refuses the start while the graph engine is selected, and never switches
engines.

The record stays the read model. Each supervision pass reads the run by id and,
when its revision moved, projects it onto the record under the controller lease
(`review/graph-projection.ts`): the `plan` activation becomes
`preparationSession`, `package` the sealed `reviewPackage`, each `review`
branch `panel.N` reviewer N (status, session, report attributed by the backend,
`report_progress` issues as provisional findings), `consolidate` the
`reviewSession`, `consolidatedReport` and `consolidationOverlap`, `address-findings` the
`addressFindingsSession` and `addressFindingsResult`, and `describe-pr`/`pr` the `autoPrLaunch`. The
consolidated report's graph source ids (`review/panel.2/issue-3`,
`review/panel.2/coverage-gap-1`) are translated to `reviewer-2/issue-3` by the
position of the report they name, so provenance and overlap are computed by the
same functions as for a bespoke review. The run's saves wake the review, so the
record follows within a pass. Once the run ends the record is marked
`graphRun.settled` and is an ordinary settled review from then on.

What differs on the graph engine in the order that validates before review (in
the default order only the refused controls apply; once the run settles, those
of Address Findings and the Test step work, and those of the steps the run owned
stay refused):

- The automatic Address Findings is an unattended graph agent node that submits a fix
  result (it may `ask_human`), not the interactive Address Findings tab: the review shows
  `addressing-findings`, then `completed`, or `failed` when the result is incomplete, as a
  structured bespoke Address Findings does. The pull request is the `open-pull-request`
  system node after a `describe-pr` agent; only a complete Address Findings result or a clean
  report reaches them, the same rule as above.
- Step controls (restart, stop, pause, resume, nudge, retry) are refused on a
  graph-engine review, live or settled, and the review tabs do not offer them;
  they belong to the graph run view, which the tab links to ("Open graph
  run"). One exception: when the run ended because the environment did not say how
  the tests are doing ([limit](test-step.md#when-the-environment-does-not-answer)),
  the review is `paused`, and Resume restarts the `package` node, which goes on with
  the same test run. Cancel stops those tests.
  The manual Address Findings (`address`, custom Address Findings) waits until the run settles,
  then runs as the ordinary interactive handoff, and its completion can still
  queue the automatic PR. The status texts (`get_multi_review`, status wakes,
  the tab's PR step) say the graph run's pull request step opened the pull
  request, not a PR session.
- Validation progress (`validationRun`) is not projected, except in the pause just
  described, which needs the run to ask about or stop: the graph's
  `package` system node runs and seals the plan in one activation, and its
  progress shows in the graph run view.
- Between two saves of the run, the record shows what the bespoke engine
  would at that point: a consolidation with findings under auto-fix reads
  `addressing-findings` (never a transient `ready`), and an authorized pull request reads
  `pending` from the save that authorizes it, so no status wake reports an end
  the bespoke engine never shows.

Parity evidence for each Phase 3 checklist item, with the test names, is
recorded in the retired graphs plan item 301
(`git show 2b876486b:plans/graphs/301-multi-review-on-graph-runtime.md`).

## Performance boundary and verification

Without reusing earlier results, preparation cannot finish before its required
commands finish. This design removes agent round trips and log processing from
execution, avoids the pipeline's duplicate final pass, and overlaps safe work.
Its target is discovery plus the command dependency critical path plus small
sealing overhead. Discovery latency still depends on the selected agent and
repository; no fixed speedup is assumed.

Real-process worker tests cover overlapping commands, resource exclusion,
dependency failures, idempotent launch/reconnect, cancellation, timeout, output
bounds, snapshot changes, and same-size artifact replacement. Controller tests
cover manual and pipeline handoff and controller replacement. Service tests
exercise the backend command path, sealing, integrity, and environment cleanup.
The browser gateway suite includes a real-worker test that switches environments,
lets validation finish, reloads, and reads the same completed snapshot.

## Fan-out supervision

One runner, `ReviewFanoutRunner` (`apps/backend/src/core/review/fanout.ts`),
drives the reviewers of standalone Multi Review and of Build Pipeline review
stages. Its control plane (admission, observation, persistence, evidence
verification and consolidation input) must stay bounded, and independent of
retained review history, as a panel grows to the 32-reviewer maximum. These
rules hold for every change to it. Open scale and cost work is in
[0027](../todo/coordinator-and-multi-review/0027-multi-review-scale-and-cost.md).

- **The ten invariants.** Every change must keep all of these.
  1. The backend owns workflow state. Closing a tab, switching environment or
     unmounting React never pauses or cancels a review.
  2. Provider events are wake hints. Status, transcript, interactions and
     results are recovered from snapshots.
  3. Per reviewer: persist `dispatching`, make the send the next
     reviewer-local fallible operation, then persist `sent`. Never retry an
     ambiguous send under a new request ID.
  4. Controller fencing is authoritative. A controller that lost its lease
     cannot commit reviewer or workflow state.
  5. Cancellation, provider disconnect, approval timeout, malformed structured
     output and generation death fail closed.
  6. A package snapshot or integrity failure is workflow-fatal. A reviewer's
     provider failure is isolated to that reviewer.
  7. Every queue, transcript response, report, consolidation payload, metric
     label and log has an explicit byte and count bound.
  8. Metrics and logs carry no prompt, transcript, report, command, file,
     artifact, credential, token or attachment content.
  9. Standalone Multi Review and Build Pipeline stages use the one runner and
     behave the same.
  10. Default two-reviewer quality must not regress to gain speed.
- **Load-bearing guarantees.** Validation runs once and reviewers share its
  sealed artifacts instead of rerunning suites. The package pins one evidence
  state for every reviewer. Provider instances are shared per environment and
  platform. Preparation and consolidation reuse one session where the model
  allows. The reviewer tab polls its transcript only while it is active.
  Optimisations work around these, never replace them.
- **Safety commits versus observational checkpoints.** A transition that
  changes what may safely happen after a crash commits immediately, fenced:
  controller acquisition, release and cancellation ownership; reviewer session
  identity; request IDs and dispatch journal states; accepted results and
  terminal errors; phase transitions and consolidation or fix dispatch;
  snapshot identity, stale evidence and integrity failures; and user commands
  whose acknowledgement promises durable state. Token deltas, progress
  digests, `stalledSince` and non-authorising status refreshes are staged and
  flushed once per pass, and before any safety commit, shutdown or lease
  handoff. A failed observational flush is logged, never turned into a retry.
  A lost fence still propagates.
- **Lease and state stay together.** Do not split the controller lease from
  workflow state unless both commit in one transaction. A per-row
  `updateStoreRow` keeps the atomic fence-and-state commit.
- **Fence reads take no lease.** A fence check is only true at the instant it
  reads, and a lease held for it would be released before the caller acts, so
  it never protected the provider I/O that follows. Invariant 4 rests on the
  commit: the only commit path (`saveNow` → `saveMultiReviewWorkflow`) re-checks
  the fence and the expected revision inside its transaction. A SQLite read
  sees only committed state, and a takeover needs an expired lease, which the
  check already rejects, so a read racing a takeover answers as a serialized
  one would. Writers must stay serialized: a save carries the stored lease
  forward, so an unserialized claim racing it could lose a renewal.
- **Evidence verification is a safety boundary, not a cache.** It must still
  catch a changed package or artifact, a worktree or snapshot mismatch,
  evidence regenerated under a new validation run, a restart that lost trust
  state, paths swapped through links or mounts, and consolidation against
  different evidence from the reviewers'. Never cache a verification on path,
  mtime or size, and never persist a "verified" flag: files can change while
  the backend is down. Permits are scoped to workflow, phase, generation and
  controller token. They are dropped on failure, release, retry, reviewer
  restart and step restart. A watcher may invalidate early, but a missing
  watcher event is never proof of immutability.
- **At-most-once dispatch under concurrency.** Concurrency is across reviewers
  only. Nothing fallible runs on a reviewer between committing `dispatching`
  and its single send. A timeout, disconnect or unknown response parks the
  same request ID for explicit reconciliation. Never hold the commit queue or
  a storage lock across provider I/O. Cancellation beats queued admission.
- **Error scopes.**

  | Event | Scope | Result |
  | --- | --- | --- |
  | Package or snapshot verification failure | Workflow or stage | Stop admission, abandon live work, fail the owner |
  | Retryable provider create or prepare error | Reviewer | Stay pending or retrying; peers continue |
  | Ambiguous prompt send | Reviewer | Park the same request ID; peers continue |
  | Transient status or transcript read error, including an unreachable bridge | Reviewer observation | Keep prior state; reconnect and retry when due; fail after the idle-poll bound |
  | Turn cut short by a provider restart (`interruption: "restart"`) | Reviewer or step | Accept a result already submitted; otherwise continue once in the same session; fail on a second restart. Codex and Claude report one |
  | Structured result still invalid after repair | Reviewer | Fail that reviewer; keep the other reports |
  | Valid report with `reviewScope.outcome: "blocked"` | Reviewer | Fail that reviewer with its reason; keep the other reports ([below](#a-reviewer-that-could-not-review)) |
  | Controller fence lost | Whole runner | Reject commits, stop new I/O; the new owner reconciles |
  | User cancellation | Whole owner | Drop queued work; decline or abort live sessions safely |

### A reviewer that could not review

A reviewer that cannot look at the change (no command runs, the package
cannot be read, a tool keeps failing) can still return a schema-valid
report with no findings. Read as a clean review, that report counted as a
full opinion and the graph showed the reviewer Complete with no issues
(2026-11-12, a Codex reviewer whose sandbox could not start in a container).
The report therefore says whether the review happened:

- **The field.** `reviewScope.outcome` is `reviewed` or `blocked`, and
  `reviewScope.blockedReason` holds the reviewer's own reason when blocked
  (`null` otherwise). The provider schema requires both. The domain parse
  reads a report without them as reviewed, so stored reports and a reviewer
  whose prompt predates the fields still parse, and the structural check of a
  submitted report fills the pair in the same way
  (`backfillLegacyReviewOutcome`) instead of spending a repair turn on it. A
  blocked report needs a non-blank reason; a reviewed one must not carry one.
- **A failed reviewer.** `structuredReviewBlockedFailure` turns a blocked
  report into the error `The reviewer could not review the change: <reason>`.
  The agent-branch runner's `resultFailure` hook commits the branch `failed`
  with it instead of `completed`, after consuming the result slot as for any
  accepted result, so no report is kept and the failed-reviewer path applies:
  consolidation goes on without it, a panel with no usable report fails, and
  the reviewer can be restarted. It is the one hook for the bespoke fan-out
  (standalone Multi Review and Build Pipeline panels) and the graph engine,
  where a `review-report@1` output fails its step before any artifact is
  written. A single-reviewer Build Pipeline review stage fails the stage with
  the same message, committing the failed stage and the result's
  consumption marker in one write before the slot is consumed, so a restart
  in between still finds the failure and its reason.
- **A consolidator that could not review.** The consolidation turn answers
  with the same report, so it can say `blocked` too. Every engine treats that
  as a failed consolidation, never a clean report: standalone Multi Review
  fails the review (no consolidated report, so no ready phase and no auto-PR)
  and its retry consolidates again on a fresh session; a Build Pipeline panel
  fails its review stage instead of going on to Verify; and the graph engine
  fails the consolidate step through the same `resultFailure` check.
- **Shown as such.** `reviewerBlockedReason` reads the reason back from the
  error, which is all a graph run keeps of a failed step. The Multi Review and
  Build Pipeline graphs label the reviewer "Could not review" and show the
  reason on its node, not "Complete" or a bare "Failed".

### Disputed checks

Reviewers sometimes record conflicting outcomes for the same command.
Consolidation compares each reviewer's latest outcome for the same check.
It resolves unambiguous bare and cwd-qualified spellings against the sealed
plan and preserves whitespace inside shell arguments. Reviewer text supplies evidence only. A consolidation slot refuses
a disputed outcome claim before accepting a report, on both the graph and
bespoke paths, and the consolidation prompt tells the consolidator to leave
disputed checks out and not to run them.

The backend then re-runs them
([`review/disputed-checks.ts`](../../apps/backend/src/core/review/disputed-checks.ts)).
Only a command of the sealed validation plan is re-run: the plan the package
was sealed from, discovered at the package's commit. A disputed command
matches a planned one in its sealed form (`cd '<cwd>' && <command>`) or, when
exactly one planned command has that text, as the bare command. Up to four
matched checks run together in one run of the environment's validation worker,
with their transitive prerequisites and a 30-minute cap per command. On-demand
selection uses the package's comparison commit. The worker refuses a different
HEAD, and any observed workspace drift, missing prerequisite, or scheduler
substitution leaves the planned check unverified.

- **Where it runs.** Standalone Multi Review and the Build Pipeline panel
  re-run when they accept the consolidated report, and retry on their next pass
  while the run is still going. A graph consolidation also yields between
  observations while the worker runs. Its plan is the package artifact's
  `validation-plan` input. An explicit stop cancels the environment-owned run.
- **Restart-safe.** The run id is derived from the consolidation attempt and
  sealed plan, so each observation and backend restart joins the run already
  claimed in the environment instead of starting another.
- **What is recorded.** A re-run that produced a result goes into
  `reviewScope.commandsRun` with the observed result, the commit, the exit code
  and the output paths in its summary. Every other disputed check goes into
  `reviewScope.commandsNotRun` with the reason it was not re-run (not a planned
  command, no plan, a plan from another commit, over the cap, cancelled, timed
  out or no runner). A limitation counts both, and the checks the report budget
  could not hold. A check that could not be re-run is never recorded as passed.
- **Read back.** A report the backend already recorded (an accepted graph
  artifact projected onto the Multi Review record) keeps the backend's re-run
  entries, which start with a fixed summary prefix; a model cannot submit that
  prefix because every disputed `commandsRun` claim is refused at submission.

## Fan-out budgets and benchmark

After sealing, `ReviewFanoutRunner`
([`review/fanout.ts`](../../apps/backend/src/core/review/fanout.ts)) hands the
package to every reviewer, for standalone Multi Review and Build Pipeline review
stages alike. The cost of that control plane (admission, observation,
persistence, evidence verification, consolidation input) is bounded
independently of panel size, up to the 32-reviewer maximum:

| Dimension | Budget | Owner |
| --- | --- | --- |
| Concurrent session setups | 4 (`DEFAULT_REVIEW_ADMISSION_CONCURRENCY`) | `review/fanout-scheduler.ts` |
| Concurrent observations | 8 (`DEFAULT_REVIEW_OBSERVATION_CONCURRENCY`) | `review/fanout-scheduler.ts` |
| Concurrent work per provider | 4 (`DEFAULT_REVIEW_PROVIDER_CONCURRENCY`) | `review/fanout-scheduler.ts` |
| Any configured cap | Clamped to 16 (`MAX_REVIEW_FANOUT_CONCURRENCY`) | `review/fanout-scheduler.ts` |
| Evidence verifications | 2 per evidence generation: before admission and before consolidation. Each hashes the package and every validation artifact it references (at most 32 MiB per stream); `evidence.verify` reports both as `bytes` and the artifact count as `count` | `review/evidence-permits.ts`, `review/validation-artifacts.ts` |
| Provider transcript reads | At most one progress read per live reviewer per 60 s; none on other passes | `review/progress.ts`, `review/fanout-transcript.ts` |
| Observational writes | At most one workflow write per pass, for any panel size | `ReviewFanoutRunner.stageObservation` |
| Controller fence checks | One committed row read each, with no lease, whatever the panel size or retained review history; four per running reviewer per pass, plus one (and one per pending request) on providers that report interactions | `ReviewsRepository.validateMultiReviewController` |
| Multi Review store work per running pass | No whole-store read; two lease acquisitions (the controller claim and the observational flush) at any panel size | `storage/reviews.ts` |
| Running-reviewer observation | Next pass 3 s after the previous one finishes, plus up to 1 s stable per-workflow jitter; admission, dispatch and consolidation work runs at 1 s | `review/service.ts` |
| Accepted report | 1 MiB, 100 issues, 16 KiB per prose field | `packages/protocol/src/structured-review/budgets.ts` |
| Consolidation input | 640 KiB with every source ID kept; overflow fails before dispatch | `review/consolidation-evidence.ts` |
| Reviewer-tab transcript snapshot | 500 messages and 2 MiB; unchanged polls carry no messages | `review/reviewer-transcript.ts` |
| Flow graph step-session tail (preparation, consolidation, Address Findings) | 100 messages and 256 KiB; unchanged polls carry no messages; polled only while the step is live and visible | `review/step-transcript.ts` |
| Provisional findings (`report_finding`) | 50 per reviewer, 16 KiB each, so together under one report's budget; staged in memory and written with the pass's observations | `review/provisional-findings.ts` |
| Admission queue position | No write of its own: rides on the pass's safety commits and observational flush | `review/fanout-admission.ts` |

Why these values:

- **640 KiB consolidation input** is roughly 160k tokens at four bytes per
  token, leaving room for instructions and output inside a 200k-token context.
  A synthetic 32-reviewer panel with six issues per report uses about 82% of it.
- **1 MiB per report, 16 KiB per prose field, 100 issues** sit far above a
  typical report (about 18 KiB with six issues), so they reject only runaway
  output. They apply only to answers accepted in the fan-out, never to stored
  reports or other review features; violations go through the bounded repair
  path.
- **Caps of 4/8/4/16.** Four overlapping setups remove most of the serial cost
  for the common two- to eight-reviewer panels without a 32-process burst.
  Admission therefore takes ceil(reviewers / 4) setup waves, and one slow
  reviewer does not delay its peers.
- **3 s running cadence.** Reviews take minutes; 3 s keeps the tab fresh while
  cutting provider status traffic by at least two thirds compared with 1 s.
- **Fence checks read one row.** A running reviewer is fenced four or five
  times a pass, so a fence check must not grow with the panel or with retained
  history. When each check instead took the store's lease and parsed every
  retained workflow (2026-10-15, after the SQLite move), a 32-reviewer running
  pass made 128 checks, 130 lease acquisitions and 132 whole-store parses, and
  50 retained finished 8-reviewer workflows (about 8 MiB) made a running pass
  about 25 times slower.

[`review/efficiency.bench.test.ts`](../../apps/backend/src/core/review/efficiency.bench.test.ts)
measures this with fake providers, a temporary store and synthetic reports
(`review/efficiency-fixtures.ts`) for 1, 2, 4, 8, 16 and 32 reviewers,
an 8-reviewer panel over 50 retained finished workflows, a two-provider panel
and one slow reviewer. It counts only through the fake provider, the command
invoker and storage and database spies, so the same file can run against an
older build of the SQLite store. Its numbers are control-plane work, not model
latency, tokens or cost. The default run asserts two verifications per
generation, transcript reads bounded by reviewer count, at most one save per
running pass, no whole-store read and at most two Multi Review lease
acquisitions per running pass (unchanged by retained history),
`min(reviewers, 4)` concurrent setups, and that a slow setup does not
serialise the panel: the other three reviewers are dispatched while it is still
being created, checked by ordering rather than elapsed time. Separate storage
probes count the actual SQLite rows and serialized bytes fetched with zero and
50 retained workflows. They check a cold reader and a reader invalidated by
another backend, so a keyed API cannot hide a whole-store cache load. To record
the result table:

```bash
MULTI_REVIEW_BENCH_OUT=/tmp/multi-review-bench.json \
  mise run test:logged -- --name multi-review-bench -- \
  bun test --cwd apps/backend --preload ../../tests/setup-node.ts \
  ./src/core/review/efficiency.bench.test.ts --parallel=1
```

Add `MULTI_REVIEW_BENCH_REPORT_ONLY=1` to measure an older build without the
assertions.

That benchmark fakes verification, so it counts verifications but not what
one costs. The opt-in
[`review/large-evidence.bench.test.ts`](../../apps/backend/src/core/review/large-evidence.bench.test.ts)
writes validation artifacts totalling `ORKESTRATOR_MULTI_REVIEW_LARGE_EVIDENCE_MIB`
MiB into a temporary local worktree (32 MiB per artifact), verifies them twice
with real streamed SHA-256 as one evidence generation does, checks that one
changed byte fails, and bounds peak RSS growth. It is skipped without the
variable:

```bash
ORKESTRATOR_MULTI_REVIEW_LARGE_EVIDENCE_MIB=512 \
MULTI_REVIEW_LARGE_EVIDENCE_OUT=/tmp/large-evidence.json \
  mise exec -- bun test --cwd apps/backend \
  ./src/core/review/large-evidence.bench.test.ts
```

On an Apple M5 Pro (internal SSD, Bun 1.4.4, 2026-10-25) 512 MiB in 16
artifacts verified in about 0.25 s per pass (about 2 GB/s), 0.5 s per
generation, with peak RSS growing by under 20 MiB; Bun 1.4.2 runs of 512 MiB
and 1 GiB took 0.36 to 1.2 s per pass. A GiB of evidence costs about two
seconds per generation on local disk, against reviews that take minutes. Container artifacts are hashed inside the container
(`stat`, then `sha256sum`) and were not measured. The remaining budgets are asserted by focused tests:
`review/fanout-efficiency.test.ts` (transcript reads, writes per pass,
admission, isolation), `review/service-efficiency.test.ts` and
`review/reviewer-transcript.test.ts` (reviewer-tab snapshots),
`storage/multi-review.test.ts`
(fence checks read one row without the lease),
`structured-review/budgets.test.ts` (reports) and
`review/consolidation-evidence.test.ts` (consolidation input). Open
scale and cost work is in
[0027-multi-review-scale-and-cost.md](../todo/coordinator-and-multi-review/0027-multi-review-scale-and-cost.md).

## Dispatch recovery

Each reviewer's prompt goes out at most once per request id: `prepared` →
durable `dispatching` → `send` → `sent`, with the send the next fallible step
after the durable write. Two rules keep a recovered record honest
(`review/fanout.ts`):

- **`dispatching` is written only by the reviewer's own commit.** Every save
  serializes the whole panel, so the runner applies `dispatching` inside that
  reviewer's turn in the serialized commit queue (and reverts it if the write
  fails). A peer's earlier save can no longer make durable a request whose own
  commit, and so whose send, then never happened.
- **A recovered `dispatching` request is promoted only on proof.** The next
  owner asks the provider's dispatch journal (`dispatchStatus`). `dispatched`,
  or a result for this exact request id (the tool-transport slot, or a
  structured result naming the request), moves it to `sent`. `lost` (the
  provider restored the id without an outcome and refuses it for good) fails
  the reviewer at once. `absent` (the provider proves the id never reached
  it) moves it back to `prepared`, and the next pass re-runs admission and
  sends it again under the same id; a result for the exact request outranks
  that answer, and a late delivery of the first send is the provider's
  duplicate. Anything else parks it, and the idle-poll bound fails it closed.
  It is never re-sent under a new id (to-do 0223, retired 2026-11-14;
  `git show dc90609bf:docs/todo/coordinator-and-multi-review/0223-provider-non-delivery-proof.md`
  records each bridge's completeness marker and the live restart checks).

A restart notice names the request it cut short (`interruptedRequestId`, see
[agent engines](agent-engines.md)), so a continuation the provider has
journaled but not yet started is not failed as a second restart. The Multi Review
preparation, consolidation and Address Findings steps and Build Pipeline consolidation park
an unconfirmed `dispatching` request, and re-send an `absent` one, the same way;
they have one writer per request, so the first rule does not arise there.
All these paths use `provider-dispatch-recovery.ts`: a saved result for the
exact request takes precedence over `absent`, `lost`, and `unknown`. A failed
result read supplies no proof, and a structured result naming another request
cannot settle the dispatch.

Build Pipeline's stage prompts follow the same rule. A new
`pendingPromptAttempt` carries `dispatchVersion: 1` and gets `dispatchingAt`
durably just before its send (cleared again when the send is refused before
the prompt was written). Only a versioned attempt without that timestamp is
known to be prepared and may send immediately. Legacy pending attempts without
the version may have reached the provider, even without `dispatchingAt`, so
require the same reconciliation as marked attempts. Both settle as sent on
`dispatched`, `pending`, or an exact-request result; without a result, `lost`
fails the stage, `absent` permits a same-id resend, and anything else waits
within the reconnect deadline before failing closed ("dispatch acceptance
could not be confirmed"). Legacy attempts use their original `startedAt`
for that deadline. An older backend ignores these fields and re-sends, as before.

`review/fanout-interleaving.test.ts` checks both rules over seeded
interleavings of commits, provider calls, cancellation, fence loss and backend
restarts. Its "a provider that proves an id never arrived" suites run the
restart and chaos flavours against a provider that answers `absent`, lets a
crash leave a send on the wire to land later, and must deduplicate it. Without a crash, a durable `dispatching` request that no send was
ever attempted for fails the seed, and the fake provider starts half of all
continuations late, so the status read still shows the restart they continue.

## Test coverage mode

`reviewTestCoverage` sets how strongly a review asks for tests: `strict` (the
default) or `lenient`. The modes, their UI text and the lenient coverage steps
live in
[`review-test-coverage.ts`](../../packages/protocol/src/review-test-coverage.ts)
(`@orkestrator/protocol/review-test-coverage`). Wording only the backend renders
stays out of the renderer's startup graph: the consolidation rule is in
`review/multi-review-prompts.ts` and the lenient focus in `review-lens-prompt.ts`.

- **Setting.** The app setting (config.json `global.reviewTestCoverage`,
  Settings → Review) applies unless the project has its own
  (`repositories[id].reviewTestCoverage`, project settings → Review & tests). An absent
  project value is Use app default. `resolveReviewTestCoverageMode` is the one
  place that combines them. A stored value that is neither mode is dropped when
  the config loads, for the app and for each project, so it reads as unset. The
  app setting is handed to leaves like the other inherited preferences; a
  project's own value belongs to its machine and is copied when the project is
  copied to another machine.
- **Strict** renders every prompt exactly as before the setting existed.
  `test-coverage-prompts.test.ts` pins digests of those prompts. When you change
  the shared review contract on purpose, update the digests there.
- **Lenient** replaces points 3 and 4 of the coverage steps
  (`buildReviewAnalysisSections`): a missing test is reported only with a
  realistic mistake it would catch and why the type checker, linter and existing
  tests would miss it. Added tests that cannot fail or repeat another are
  reported too. A sixth point applies the same standard to `testing` issues and
  says that bugs and security problems keep theirs. The consolidation prompt
  gets the same rule, so merging does not bring gaps back.
- **Focus.** In lenient, the shipped "Tests and coverage" focus is replaced by
  `LENIENT_TESTS_AND_COVERAGE_INSTRUCTION` when the prompt is rendered. It is
  matched by its exact text, so an edited preset, a custom focus and the review
  instruction always reach the reviewer as the user wrote them.
- **Taken once.** A review keeps the mode it started with. Multi Review records
  it on the workflow and the graph runtime on `run.launch`; both write it only
  for `lenient`, because older readers refuse unknown fields there. A graph run
  keeps one mode for all its reviews. A Build Pipeline records
  `reviewTestCoverage: { iteration, mode }` when a round's review starts, and
  the mode on each review session. Retries, resumes and a restarted
  consolidation keep it. A later round, **Review again** and a restarted review
  stage take the setting in force then.
- **Other machines.** Work started for a project on another machine carries that
  project's mode: `reviewTestCoverage` on `launch_ticket_build`,
  `execute_ticket_build`, `start_controller_build_pipeline` and
  `launch_controller_multi_review`. A pipeline keeps it for all its rounds
  (`launchReviewTestCoverage`). The argument is not critical, so a node that
  predates it drops it and reviews in strict mode.
- **Report.** Multi Review and Build Pipeline reports show "Test coverage:
  Strict" or "Lenient" from the record; a record without a mode is strict. The
  single Review writes its own Markdown report, so `review.start` records the
  mode on its tab (`TabInfo.reviewTestCoverage`) and the tab shows "Test
  coverage: Strict" or "Lenient" above the composer. The first recorded mode
  stays through a retried launch, a later settings change and a layout save by
  an older renderer. A review tab opened before the field existed shows no mode.
  Lenient also asks for a "Test coverage mode: Lenient" line in Review Scope;
  strict has no line because its prompt must not change.

## Reviewer lenses

A reviewer in a panel can have a focus, a lens: `lens?: { label, instruction }`
on `ReviewerModelSelection`
([`review-fanout.ts`](../../packages/protocol/src/review-fanout.ts)). The
guard and presets live in
[`review-lens.ts`](../../packages/protocol/src/review-lens.ts)
(`@orkestrator/protocol/review-lens`), and the prompt section in
[`review-lens-prompt.ts`](../../packages/protocol/src/review-lens-prompt.ts),
which only the backend imports.

- **Bounds.** The label is one line of at most 64 characters
  (`REVIEW_LENS_LABEL_MAX_CHARS`, counted in code points); the instruction is
  at most 4 KiB of UTF-8 (`REVIEW_LENS_INSTRUCTION_MAX_BYTES`). Both must be
  non-blank. `isReviewerModelSelection` and `isReviewerRecord` check a lens
  when one is present. Only reviewer rows take one: the preparation,
  consolidation and fix selections use `isReviewStepModelSelection`
  (`isMultiReviewModelSelection`), which refuses it.
- **Prompt.** The lens is the reviewer's own text, so it goes after the panel
  position (`reviewerPanelTail` in `review/multi-review-prompts.ts`): the packaged and
  live-worktree Multi Review prompts and the Build Pipeline fan-out prompt end
  with the panel section and then a framed "**Review focus**" section with the
  label and instruction inside `<reviewer-focus>` … `</reviewer-focus>`
  (`reviewLensSection`, framed like the per-stage instructions, markers in the
  text escaped). The preamble asks for depth in the area without narrowing the
  review: critical issues outside the focus must still be reported, and the
  result format, permissions and rules are unchanged. A Build Pipeline
  reviewer's own instructions follow the lens. Everything before the panel
  section is byte-identical across a panel whatever lenses it uses, and a
  reviewer without a lens gets the prompt it got before lenses. Per
  [0025](../todo/coordinator-and-multi-review/0025-multi-review-panel-value.md#qualification),
  Claude caches only up to a message boundary, so the shared prefix is kept
  for providers that cache inside one message and for future multi-block
  prompts; the lens does not change what Claude can cache today. A
  single-reviewer Build Pipeline review renders the review step's lens after
  its contract and before the step's instructions.
- **Consolidation.** Each reviewer entry in the compact evidence carries its
  lens label as `focus` (`buildConsolidationEvidence`); the instruction is not
  sent. A label is at most 64 characters, so it is required content and never
  removed by the budget reductions. When any reviewer has a focus, the prompt
  adds one paragraph: coverage differs by design, and a finding is never
  dropped or downgraded for lying outside a reviewer's focus. A panel without
  lenses gets the same consolidation prompt as before. Overlap counts and
  provenance read source IDs and are unchanged.
- **Record and restart.** A launch copies the text onto the reviewer record
  (Multi Review trims it in `start`; the Build Pipeline stores it on
  `reviewers` / `steps.review` and copies it onto each fan-out record). A
  restarted or retried reviewer, a fresh pipeline pass, a rewind and a backend
  restart all render the stored text. Editing or deleting the preset it came
  from changes nothing that already started.
- **Presets.** The app setting `reviewLensPresets` (config.json `global`) is a
  list of at most 20 `{ id, label, instruction }` (`REVIEW_LENS_PRESETS_MAX`)
  with the lens bounds and distinct ids. Absent means the five shipped presets
  (`SHIPPED_REVIEW_LENS_PRESETS`: `security`, `performance`,
  `tests-and-coverage`, `api-and-compatibility`, `maintainability`), so an
  improvement to their text reaches anyone who never edited them; a stored
  list, even an empty one, is the user's own. `updateGlobalConfig` refuses an
  invalid list; a hand-edited file keeps its valid presets when read. A command
  node passes the setting to its leaves with the other inherited preferences.
  Settings → Review edits it beside the Multi Review defaults
  (`ReviewLensPresetsEditor.tsx`): edit, delete, reorder, add, and restore the
  shipped five (they return first, with their text; the user's own presets are
  kept). The public CLI's `settings` commands cover project and environment
  settings only, so this app setting has no CLI flag.
- **Launchers.** Each reviewer row in `MultiReviewLaunchDialog.tsx` and each
  reviewer card in `BuildLaunchDialog.tsx` has a Focus select
  (`ReviewLensField.tsx`): no focus, a preset, or custom text (label and
  instruction). Choosing a preset copies its text; Custom starts from the
  chosen preset's text. An incomplete custom focus blocks the launch. Rows on
  one model with different lenses are not reported as duplicates.
- **Saved defaults.** `MultiReviewAgentSettings.reviewerLenses` keeps a lens
  (or null) per reviewer position from Reviewer 1, additional reviewers
  included, edited on each row of the Multi Review defaults. The Multi Review
  button, the Build launcher's reviewer rows and coordinator launches that omit
  their rows start from them.
- **Callers.** The coordinator's `launch_multi_review` and
  `start_build_pipeline` accept `lens` on reviewer rows and report it as
  `{ label, instructionBytes }`. The public `review.launch` action accepts it on
  `reviewers`, and `orkestrator review launch` sets it with `--focus N=TEXT` or
  `--focus-file N=PATH` ([public CLI](public-cli.md)).
- **Compatibility.** Records without lenses read as before. A Build Pipeline
  backend that predates lenses ignores the field. The Multi Review launch
  guards were already strict about keys, so an older backend refuses a launch
  whose reviewer row carries a lens instead of ignoring it; rows without a
  focus send no `lens` key and launch as before. An older backend cannot read a
  record written with a lens.

## Panel value measurements

Three content-free measurements show what each reviewer adds and whether the
shared prompt prefix is cached. None of them holds finding text, paths or
reviewer IDs.

- **Overlap counts.** When a consolidation is accepted,
  `consolidationOverlap`
  ([`review/fanout-provenance.ts`](../../apps/backend/src/core/review/fanout-provenance.ts))
  turns the `reviewSourceIds` the model cited into a `ReviewPanelOverlapV1`
  (`packages/protocol/src/review-fanout.ts`). It has to run then: the stored
  report keeps model labels, not source IDs. Multi Review stores it as
  `consolidationOverlap` beside `consolidatedReport` and clears both together.
  A Build Pipeline stores it as `reviewOverlap` on its Consolidation session,
  because the fan-out record is dropped once the next stage (Address, or
  Verify for a clean report) starts, and keeps it
  when report copies are discarded. Per run it counts the reviewers, the
  source findings, the source findings that were cited (the rest were
  dropped), the consolidated findings, and those only one reviewer
  substantiated. Per configured position it adds `novelFindings`: findings no
  earlier position substantiated. Summed over the first k positions, that is
  what a k-reviewer panel would have found. Position still carries no
  priority. The validator checks structure only, so a miscounted record
  cannot make its workflow unreadable.
- **Cache reads.** Reviewer records keep `cacheReadTokens` beside
  `tokenCount`, and Build Pipeline reviewer sessions mirror it once the
  reviewer settles. Claude, Codex and OpenCode report a session total. Pi,
  Cursor and Grok report their latest turn, so the record keeps the largest
  value seen. (Grok's is the ACP bridge's merge of the up to three carriers
  Grok announces per turn, summed over a turn's continued attempts:
  `recordTurnUsage` in `bridges/acp-bridge/src/acp-session.ts`.)
  Each reviewer's tool loop rereads its own context from the cache on every
  model call, so cache reads are mostly that context, not the prefix shared
  across the panel. Compare reviewers 2..N against reviewer 1 on the same
  agent and model, as a share of `tokenCount`.
  Measured through the Claude CLI (2026-10-23), a separate session reads a
  prompt from cache only when it is byte-identical up to a message boundary
  and runs in the same working directory. A prompt that shares only its
  opening instructions got no cache hit. The reviewers of one review do share
  a working directory: they run on the review environment's bridge for their
  platform (`MultiReviewService.providerInstance`; the Build Pipeline fan-out's
  `provider(pipeline, agent)`), every bridge runs its sessions in that one
  process-wide workspace (for example `claudeWorkspaceCwd` in the Claude
  bridge), and no reviewer session is given a directory of its own. See
  [0025](../todo/coordinator-and-multi-review/0025-multi-review-panel-value.md#qualification).
- **Evaluation corpus.**
  [`review/evaluation-corpus.ts`](../../apps/backend/src/core/review/evaluation-corpus.ts)
  holds nine synthetic panels with a reference consolidation for each:
  severity disagreement, a contradiction, a late unique finding, two distinct
  problems at one location, a clean panel, failed and invalid reviewers,
  coverage gaps, Unicode and list limit boundaries, and evidence-frame
  injection.
  [`review/evaluation.ts`](../../apps/backend/src/core/review/evaluation.ts)
  scores an answer by recall, false merges, splits, unexpected findings,
  dropped sources, severity, location, provenance validity and verdict. It
  also rebuilds the pre-#833 full-report evidence (`d680ccdb`) inside the
  current prompt, so the evidence is the only thing that differs between the
  two. CI covers these in `review/evaluation.test.ts`.

[`scripts/multi-review-evaluation.ts`](../../scripts/multi-review-evaluation.ts)
runs the live comparison. `prompts` writes each case's full and compact prompt
and reference answer under `output/multi-review-evaluation/`, and prints their
sizes. `score <case> <answer.json>` scores one model answer. `panel
<record.json>...` reads exported Multi Review workflows or Build Pipelines
(from `get_multi_review_workflow` or the pipeline record) and prints each
panel's overlap and cache-read shares. A Multi Review stored before
`consolidationOverlap` existed is summarised from its report's model labels
(`overlapFromModelLabels`), but only when every reviewer label is distinct.
`live` sends selected cases to a CLI already signed in on the host, with no
tools and the report schema enforced: `--provider claude` (the default,
`claude -p --json-schema`) or `--provider codex` (`codex exec --output-schema`,
ephemeral, read-only, with the session-title runner's tool-free feature
profile; drivers in `scripts/multi-review-evaluation-drivers.ts`). It saves
the answers under `output/multi-review-evaluation/live/<provider>/` and prints
scores and token usage. Keep
model answers and exported records out of the repository and CI logs.

On the corpus, the compact evidence is 81–93% of the full evidence for two to
five reviewers. One usable report has nothing to share, so its compact
evidence is about 10% larger. For two small reports the whole compact prompt
is about 2% larger, because the paragraph explaining `shared` outweighs what
it saves. The savings grow with panel size and shared scope.

## Adopting completed interactive work

A completed prompt Build can be recorded through the pipeline service's internal
adoption entry point. Its supplied key-information patch becomes the Build's
round-1 brief, so the existing handoff and Notes readers share it. The original
session is already settled: review preparation uses a separate normal pipeline
session and never requests another turn in the original tab. Without an immutable
review package, the normal preparation stage still runs before Review.

The caller must supply a committed baseline and validate the chosen native tab's
ownership and idleness before admission. The manual Auto-pipeline commands now
perform these checks before drafting and again before confirmation.


### Auto-pipeline Build handoff

Manual Auto-pipeline drafting returns the ticket and Build key-information patch
from the source tab's own agent through its `convert_to_pipeline` tool
([build-pipeline-view.md](build-pipeline-view.md#manual-auto-pipeline-promotion)). The patch records
observed work and files, decisions, checks with their results, and unfinished
work. Confirmation keeps the generated handoff authoritative while accepting the
user's edited ticket and criteria. It enters the completed-Build admission path
on the existing environment. Review preparation, Verify and Notes then consume
the normal ticket and key-information brief; they do not reconstruct the Build
from a new model turn. Later brief updates do not overwrite the original Build
attempt's inspector notes.

Confirmation reserves the existing environment's exclusive mutation fence before
resolving its worktree path or revalidating the draft. It holds that reservation
through staging, commit, ticket publication and completed-Build admission. New
agent submissions, file writes, terminal starts, checkout moves and other pipeline
admissions are refused while it is held. Already active agents and workflows
must finish before promotion; an idle source tab alone is insufficient.
Promotion closes the environment's terminal shells itself, inside the
reservation and after the draft revalidates, and waits for each process tree to
exit (`terminateSessionsForEnvironment`, as moving an environment does). That
includes the setup terminal, which ends in an interactive shell with no tab the
user could close. A shell that survives refuses the promotion. Both failure and
success release the reservation, and a retry of a completed admission may
repair publication while its pipeline runs.

The draft is reviewed in an `auto-pipeline` environment tab (one per source
tab), not a modal: Draft, Details, Acceptance criteria and Confirm are steps of
that tab. Drafting and promotion run in the backend and are not cancelled when
the tab unmounts; only Cancel drafting stops a draft. The tab reads
`get_auto_pipeline_state` whenever it is shown (drafting, failed, ready with
the user's saved edits and any confirmation refusal, promoting, promoted), and
`save_auto_pipeline_edits` keeps unconfirmed ticket edits with the draft
record. Drafting failures, confirmation refusals and in-progress promotions are
process-local; after a restart the tab shows the persisted draft.

- **Drafting refusals reach the tab.** A request refused before any session
  exists (the drafting cap) is recorded as the tab's failure like any other.
  A refusal the backend could not record (a lost connection, a rejected
  request) is shown by the tab, and by the launcher as a toast. The launcher
  opens or focuses the tab first and starts drafting only when it opened, so a
  draft never runs without a tab to show or cancel it.
- **Promotion is tracked per draft.** "Promoting" is reported only for the
  draft being confirmed; a newer draft of the same tab stays editable. Once any
  draft of a tab has started a pipeline, the tab reports that promotion.
- **A part-way failed promotion locks the ticket.** Promotion stores the
  confirmed ticket (`reviewed`) before committing and admitting. If a later
  step fails, the state's `reviewed` field carries that ticket; the tab shows it
  read-only and offers confirming it again or drafting again, because the
  backend refuses edits to it.
- **A started pipeline replaces the tab.** When the tab reads `promoted`, it
  selects the pipeline's `claude-build` tab (which the backend adds to the
  layout while starting the pipeline) and closes itself
  (`auto-pipeline-handoff.ts`). The handoff waits, bounded, for the build tab
  to reach the window's layout, outlives the tab's unmount, and moves focus
  only while the Auto-pipeline tab is still selected in the focused pane; a
  tab or pane the user chose meanwhile keeps focus. A confirmation that finishes
  after unmount starts the handoff from its state read, without waiting for a
  return to the environment. If the build tab never arrives the tab
  stays open with its "Auto-pipeline started" notice.
- **Unsaved edits are never dropped.** A failed save keeps the newest edits
  pending, warns that they are unsaved, retries (a bounded number of times, or
  on demand) and saves them again when the tab unmounts. Edits whose save still
  fails stay in the renderer by draft id, so a remounted tab shows and saves
  them. Saves run one at a time so an older save never lands after a newer one.
