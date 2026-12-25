# The Test step: running only the tests a change needs

Status: Living — the default order of build pipelines and Multi Review since December 2026.

A build pipeline runs **Build, Review, Fix, Test, Verify, PR**. Build and Fix
hand over a list of the tests the change needs. Orkestrator checks the list,
adds what is missing and runs it once, after the fixes. No agent runs a suite.
The checks a ticket names are read by Orkestrator itself and always run, and
nothing [required](#required-checks) can be missing or failing when the pull
request opens, unless the user [accepts it by name](#accepting-a-check).

Multi Review runs **Review, Fix, Test, PR** with the same list, checking and
runner. What differs there is under [Multi Review](#multi-review).

The older order, with the project's full validation before every review, is
described in [review preparation](review-preparation.md). A project chooses
between the two for both.

## Choosing the order

`pipelineTestOrder` in the project's repository settings, under Project
settings, Review & tests, Build pipeline and Multi Review tests:

| Value | Build pipeline | Multi Review |
| --- | --- | --- |
| `after-fixes` (default) | Build, Review, Fix, Test, Verify, PR | Review, Fix, Test, PR |
| `before-review` | Build, Validate, Review, Fix, Verify, PR: the project's full validation before each review | Validate, Review, Fix, PR |

- **A project that never chose uses the default**, existing projects included.
  The setting is stored only when it differs from the default, so saving
  another setting never pins it. An unreadable value counts as no choice. The
  user chose this over an opt-in setting on 2026-12-23 ([Decisions](#decisions)).
- **A build records its order when it starts** (`BuildPipeline.testOrder`) and
  keeps it. The field is present only in the new order. A record without it,
  which is every build that started before this existed, finishes in the older
  order with the same steps and prompts.
- **On another machine** the launching project's order travels with a
  coordinator's build (`start_controller_build_pipeline`). A ticket build uses
  the order in its launch, else that of the project on the machine that runs it.

`packages/protocol/src/pipeline-test-order.ts` holds the values, their wording
and `resolvePipelineTestOrder`. `testsRunAfterFixes(pipeline)` is the one check
for a build's order.

## What each step does

| Step | In this order |
| --- | --- |
| Build | Implements, may run type checks and the tests it writes or edits, and hands over a report and a test list |
| Review | Opens on a package that holds the change and no test result. Its first limitation says tests have not run yet |
| Fix | Makes every fix without running tests between them, then finishes the list for the whole change. Skipped after a clean review, and Build's list is used |
| Test | No agent. Orkestrator checks the list, runs it, and records each result |
| Verify | Reads the results and runs nothing. It cannot pass while a required check has no result or a failure remains that the target branch does not have |
| PR | Runs nothing. Its prompt holds the recorded results to report |

Tests that fail go back to Fix, then to Test. So does a rejection by Verify.
Neither starts another review. The build never waits for GitHub's checks at any
of these steps.

On the record, Fix after a review is the `addressing-findings` phase and Fix
after Test or Verify is `reworking`. The Test step is `preparing-package`, the
phase the older order prepares its review package in. No phase was added,
because an older client rejects a pipeline whose phase it does not know
([version compatibility](version-compatibility.md)). `isTestStep(pipeline)`
tells the two uses apart, and every surface that names a phase asks it.

## The handed-over list

Build and Fix submit an `implementation-handover`
(`packages/protocol/src/implementation-handover.ts`): the fix result's fields
and a `testList`.

| Field | Meaning |
| --- | --- |
| `tests` | `file` entries (a path; a directory means every test in it) and `command` entries, each with a reason |
| `checks` | The project's format, lint and type check commands |
| `testFilesCommand` | How the project runs named files, with `{files}` |
| `fullSuiteCommand` | How it runs everything. Recorded, not run |
| `notCovered` | Changed behaviour no test covers |
| `noTestsReason` | Why an empty list is right. Recorded with the results and shown in the pull request. Enough only for a change that edits no code, or in a project without any test |

A list is a claim. An empty list for a change to code opens one Fix session
that only completes it. A second empty answer passes on only when all of this
holds, and the result then says no step named a test:

- it gives a reason;
- Orkestrator or the project's rules found something to run;
- every changed file in a language Orkestrator cannot trace matches a project
  suite rule.

Otherwise the step fails. In a project without tests the agent names a
`command` that exercises the change, such as the build. Where there is not even
one (no test file, no suite rule, no full suite command), the second empty
answer passes on its reason alone.

A command that only formats, lints or type checks does not count as a test. It
moves to the checks, wherever it was listed (`isCheckCommand`): as a test, as
the full suite or as the command of a suite rule. An `onDemand` suite the ticket
or an agent names runs, also when the change touches none of its paths.

## Required checks

Everything on the checked list is required:

- every check the ticket names;
- every test and check an agent handed over;
- every suite a project rule adds;
- every test Orkestrator found using the change.

A build carries `testRules: "required"` from its start and a Multi Review the
same mark in its list (`rules`, read with `requiresChangeTests`). A workflow
without it started before these rules and finishes as it began: a failure the
evidence cannot place goes to Verify, documentation changes run checks only,
a command counts by its exit status alone, and an `onDemand` suite an agent
names is left out unless the change touches its paths.

**The ticket's own checks** (`ticket-checks.ts`) come from its Checks section,
under any of the headings that section has, in the ticket as the build started
with it. A line in backticks, in a code block or that starts with a known
program is a command. A verdict after it ("`npm test` passes") is left off, and
a line may name several. Each command becomes an entry marked `ticket`, whether
or not an agent handed it over. The rest falls into two groups:

- **Something for a person**, such as "open the page and look". It is listed
  under `notCovered` as not run, with the reason, and blocks nothing.
- **A command that cannot run as written**: it holds a placeholder, is too long,
  is mixed with other text so that its end is unclear, or is one word in
  backticks Orkestrator does not know. It becomes an entry without a result, so
  it blocks. No step can settle it: Fix is not asked, and the build pauses until
  the user accepts it (`isRefusedTicketCheck`).

**A Linear or GitHub issue is written by people outside the project's board**, so
its commands are data. One runs only when the project's rules declare it, and
this change did not edit them, or when it is plainly a test, check or build of
this repository (`ticket-trust.ts`): a known tool or a project script with a
testing name, without shell syntax, paths outside the repository or options that
name code to load. Anything else is refused as above, also when an agent hands
the same command over.

**A problem on this machine** is told apart from a failing product: a missing
tool (`missing-tool.ts`), a runner that was killed, a run that
was cut off. A tool missing halfway through a command counts too, whatever tests
passed before it. The entry is tried once more. If the problem remains, a build
pauses and a Multi Review blocks, naming the tool or the problem, and no Fix is
asked for. A time limit, a command that printed nothing and a wrong path stay
with Fix.

## Checking the list

`apps/backend/src/core/test-selection/` does this work and knows nothing about
pipelines, so another workflow can use it. It keeps a `ChangeTestState`
(`packages/protocol/src/change-tests.ts`) and needs a scan, a place to run a
plan and a record to save.

1. **Scan** (`scanner.ts`, command `scan_change_tests`). Runs inside the
   environment. It compares the branch with its merge base, finds every test
   file, and traces imports with the tracer failure triage uses
   (`import-tracing.ts`). A test uses the change *directly* when it is itself
   changed, imports a changed file, or names its path. Tests that reach the
   change only through other files are not added.
2. **Check** (`checker.ts`). Keeps every entry an agent named and adds each
   direct test and each suite a project rule asks for. Later lists extend the
   earlier one, so no agent can take an entry off. A listed file that does not
   exist stays and blocks until it is written or accepted, and so does a command,
   because a missing tool looks the same as a command that never existed.
3. **Plan** (`planner.ts`). Groups files into commands of about 12 for the
   validation worker, at most 30 commands a run. The rest waits for another run.
4. **Settle** (`settle.ts`). Writes results onto the entries. The exit status
   decides whether a command passed; the per-test results say which file a
   failure belongs to.

### What a result settles

- **A failed suite** is replaced by its failing files, so a repair repeats them
  and not the suite, only when those files explain the whole failure: a
  complete JUnit report, a file for every failure, and none the triage could
  not attribute. Otherwise the suite stays failed and runs again after Fix.
- **A file a suite runs in its place** takes its result from the suite's
  report. A failed suite's report that does not show the file leaves it without
  a result.
- **A command the worker skipped as covered** by one that passed counts as
  passed, and names it. A command the ticket or an agent names always runs
  itself: no wider suite and no replacement stands for it.
- **A suite the project runs on demand only**, for paths the change does not
  touch, is recorded as not needed when only a project rule put it on the list. It blocks nothing and is listed under
  `notCovered`.
- **A file whose every test skipped itself** tested nothing, so it blocks like
  a test without a result. Fix makes it run. A `runners` rule with
  `command: null` and a reason reports such a file as not covered.
- **A change cannot waive its own tests.** When it edits the rules, a
  `command: null` runner counts only for files the merge base's rules leave out
  as well (`baseConfig` in the scan). Any other file stays on the list, whether
  it ran before or not, and the notes name it. A project check that blocks also
  stays when the edit removes it. Only the user can accept either. Nor does
  such a change count as documentation only.
- **A command known to have run no tests** does not pass, also when it exits 0.
  It reads "Ran no tests." One empty package in a run over several says nothing
  about the rest. Where the output gives no count, the command may
  pass and the entry says that the number of tests is unknown. A check needs no
  tests.

### How long the list gets

Each list records why it has its size (`notes`) and what it does not cover
(`notCovered`).

- **A widely used file** adds every test that imports it. More than 25 such
  tests are named with the file and the count. More than 1,500 become the full
  suite, and the list says so.
- **Shared settings, dependencies and test setup** follow the project's suite
  rules. A project without suite rules gets the full suite its agent named, or
  a note that none is known.
- **Documentation-only changes** run the project's documentation checks and
  every test the ticket or an agent asked for. Orkestrator adds no code test of
  its own, but a file that failed inside a requested suite stays until it passes.
- **What cannot be traced** is stated: browser tests, other languages, tests
  the project's rules say cannot run here, a scan that ran out of time, and
  changed files no test uses directly. The list never claims full coverage.

Measured on 2026-12-23 by checking 14 merged pull requests of this repository
with an empty handed-over list, so only what Orkestrator adds is counted:

| Pull request | Changed files | Test files listed | Whole suite | Suites added |
| --- | --- | --- | --- | --- |
| #3016 | 14 | 2 | 5,175 | none |
| #3010 | 8 | 4 | 5,167 | none |
| #3022 | 12 | 7 | 5,208 | none |
| #3021 | 9 | 21 | 5,208 | none |
| #3012 | 29 | 25 | 5,168 | none |
| #3014 | 37 | 79 | 5,175 | none |
| #3017 | 20 | 381 | 5,176 | none |
| #3018 | 28 | 392 | 5,189 | none |
| #3019 | 60 | 506 | 5,208 | contract checks |
| #3009, #3011, #3013, #3015, #3020 | 25 to 146 | full suite | 5,164 to 5,204 | `mise run test` and what their paths ask for |

The last five edit a `package.json` or the test tiers. A scan and check took
about a second.

### Project rules

`.orkestrator-change-tests.json` at the repository root. Every part is
optional, and a project without the file uses what its agents hand over. A file
that cannot be read is reported in the notes.

| Key | Meaning |
| --- | --- |
| `runners[]` | `files` globs and the `command` that runs them, with `{files}`; the first match wins. `command: null` with a `reason` for tests that cannot run here |
| `checks[]` | Format, lint and type checks, run once per code state |
| `documentation` | `files` globs that count as documentation and the `checks` they need |
| `suites[]` | `when` globs and the `command` to add when a changed file matches |
| `fullSuite` | The whole suite's `command`, the test files a run of it `covers`, and those it leaves out (`except`) |

Suites with an `onDemand.when` rule in `.orkestrator-test-scheduler.json`
apply too. A suite the ticket or an agent names runs whatever they say. The rules are a separate file because a validation worker ignores a
scheduler file over 16 KiB. The branch's own copy is used, and the list says
when the change edits it; an edit cannot waive the change's own tests
([What a result settles](#what-a-result-settles)). This repository's rules are described in the
[testing guide](../development/testing-guide.md#change-test-rules).

## Running it

The plan runs on the environment's validation worker, the one review
preparation uses ([validation commands](review-preparation.md#validation-commands)).
It queues for the machine, keeps waiting out of each command's time limit and
goes on through a backend restart.

- **A cut-off run continues.** Finished commands keep their results. The next
  run holds only what has none; a suite that has none runs again as one, not
  beside the files it covers. After three runs at one commit without a result
  the entry stays unfinished and the build cannot pass.
- **A passed test is not repeated** unless a later commit changes something it
  uses. A command or check cannot be traced, so it runs again after a commit
  that could matter to it. Each repeat records its reason.
- **Failures are classified** by the same
  [triage](review-preparation.md#failure-triage), without the target branch's
  GitHub runs. A test that also fails on the merge base is already broken: Fix
  is asked to repair it once when that setting is on, and it never blocks.
- **Results count for the commit that ships.** A command the ticket or an agent
  named runs again after any later commit, one that only edits documentation
  included.

### What happens after a run

| Result | Next |
| --- | --- |
| Everything has a result and nothing blocks | Verify |
| A failure the change caused, or a listed test without a result (one that skipped itself included) | Fix, then Test |
| A failure the evidence cannot place | The same. It blocks until it passes or the user accepts it |
| A problem on this machine, after one more try | Pause, naming it. **Resume** tries again |
| Fix committed nothing and the same required checks remain | Pause, naming them |
| Only commands of the ticket that cannot run remain | Pause, naming them, for the user to accept |
| The round limit is reached with required checks open | The build fails, naming them |

Verify's pass is refused by the backend, whatever the agent says, while a
required check has no result or a failure remains that the target branch does
not have. The same is checked once more right before delivery
(`returnToTests`): a build whose results are open or belong to another commit
goes back to Test, whichever way it got there, a skipped Verify included. So
does one whose conflict was resolved on an open pull request: the new commit is
tested and verified before the build completes, and the pull request keeps its
target branch.

Verify judges results for the commit it reads. When the branch moved after the
tests ran, for example before a restarted Verify, the build goes back to Test,
which runs what the new commits affect and returns.

### Accepting a check

The user can let a stopped build or review go on without one check's pass: the
entry has **Accept without a pass** and asks for the reason. This is the only
way past a required check.

- Each check is accepted by itself. The rest still blocks and is named in the
  build's message, and once nothing does the build goes on to Verify and the
  review to its pull request.
- The request names the result the user saw (`changeTestResultKey`). If a newer
  run replaced it, the backend refuses and the form starts over.
- The entry keeps its status and records `accepted`: the reason, the time and
  the commit. The Test step shows it, and the pull request's prompt has to list
  it with the reason.
- It holds for that commit. After a later one the check runs again.
- The commands are `accept_build_pipeline_test` and `accept_multi_review_test`.
  Every coordinator credential is refused both (`COORDINATOR_DENIED_COMMANDS`),
  agents have no tool for them, and a handed-over list that carries an
  acceptance loses it.

## Controls

- **Pause** stops the run and keeps finished results. **Resume** runs the rest.
- **Restart tests** runs every entry again.
- **Restart from Fix, Review or Verify** keeps results; the next Test step
  decides which still apply. A new Build starts a new list. A Fix that was
  answering a rejection by Verify gets the same rejection again.
- **Retry** after a failure runs every entry that blocks again before Fix is
  asked about it, those without a result included, and asks for a missing list
  again.
- **Skip** is refused, because a build may not pass while a required check did
  not run. [Accept a check](#accepting-a-check) instead. Skipping a Fix step
  goes on to Test.
- **Messages** are refused during the step, which has no agent to read them.
- **Rerunning one reviewer** works until Test has run. After that the sealed
  package holds test results and not what the reviewers read.

## Where it is shown

In a build, the pipeline view draws Test between Fix and Verify and names both repair
stages Fix ([build pipeline view](build-pipeline-view.md#a-build-that-tests-after-its-fixes)).
The step's panel leads with [how many tests ran](#what-the-results-say), then
lists every entry with its own count, who added it, why, its result, its time
and any repeat, then how the tests were chosen and what was not covered. The same
results open the build's Notes. Coordinators get them in build status, completion
messages and workflow summaries, with the checks the user accepted.

The [built-in graph templates](graphs.md) have the same orders with two
differences: an agent plans the tests, and no list is checked.

### What the results say

`packages/protocol/src/test-results.ts` reads the list and the recorded runs once
for every surface: "27 tests passed, 0 failed, 0 skipped. 1 suite and 3 checks
passed. 90 seconds." The list alone cannot say it: it names files and suites, and
one suite can hold a thousand tests.

- **Counts come from each command's own output or report**
  (`review/validation-test-cases.ts`, `validation-test-programs.ts`), which are
  read for Bun, Jest, Vitest, Playwright, Go, `cargo test` and nextest, pytest
  and Python's unittest. A command that runs several test programs is the sum of
  them.
- **Unknown is not zero.** "No tests ran" is only said when the runner said so or
  nothing had to run. Output without a count reads "Number of tests unknown", one
  that shows only part of it "At least …". No number is guessed. A record of an
  older version or machine has no counts and reads unknown. While a test still
  waits and only checks have ended, it reads "No test has a result yet".
- **Each test counts once.** A command that settled many entries is added once,
  and a file that ran again after a fix counts with its last result. When an
  earlier result does not say what that file gave, or lists several paths that
  could be it, the total is unknown.
- **No tests ran is not a pass.** The Test node is grey, not green, and the step
  gives the reason: the one the agent gave, or that the chosen tests ran and
  found nothing. A note about how the list was made is a reason only when the
  list has no test. The reason has one source, `noTestsReason` in
  `test-results.ts`: what the check of the list recorded comes first. A listed
  command that ran none [fails](#what-a-result-settles) and reads "ran no tests";
  `ranWithoutTests` decides both, so the step and what is shown cannot disagree. An
  empty part beside a part without a count is unknown, not zero, except for
  `cargo`, pytest and unittest, which end every program with its totals.
- **What the user accepted** is counted apart, never as passed: "1 did not pass and
  was accepted by the user." The results are then amber, not green, on the Test
  node, in Notes, in the kept results and in the pull request.
- **What stops the step** has its own words: a command of the ticket "waiting for
  the user", and an entry "stopped by a problem on this machine".
- **An unfamiliar result**, from a newer version, is shown in its own words and
  counted by them, never as passed.

**The pull request** states this result once, in these words
(`pullRequestResultRule`). A warning in an agent's notes that the step has since
settled, such as "unit tests were left to the Test step", is left out of the
notes' follow-ups and the pull request (`settled-test-warnings.ts`). Each file,
command, whole suite and kind of check it names, in its text or its detail, has
to have passed, and a check never answers for a test. A suite whose failed files
are listed apart has passed only once they have. What it does not name it has
to say it left to the step, and then every entry of the step has to have passed.
A failure whose cause is unclear or that the user accepted is no pass.
Anything else stays.

## Multi Review

A Multi Review has no Build step, and a person can stop between its steps. The
rest is the same code: `core/test-selection/` with its runner (`run.ts`).
`review/test-step.ts` holds what a Multi Review does around it, and
`review/test-step-prompts.ts` what its agents are told.

| Step | In this order |
| --- | --- |
| Prepare | Commits the safe changes and starts the list from the branch's changes. Runs nothing |
| Review | Opens on a package without test results. Its first limitation says tests have not run yet, and reviewers are told not to report that |
| Address Findings | Makes every fix without running tests between them, then ends its answer with the finished list. Skipped after a clean review, and the first list is used |
| Test | No agent. The same step as in a build |
| PR | The automatic pull request opens only after a pass at the commit being shipped |

**On the record.** `MultiReviewWorkflow.testing`
(`packages/protocol/src/multi-review-testing.ts`) is present only in this order,
so a review without it finishes in the older one. It is written when the review
starts. No phase was added: while the Test step is current the phase is
`preparing` with `testing.active`, and `isMultiReviewTestStep` tells the uses
apart. A record read carries `testing` beside the snapshot, because an older
client refuses a snapshot with a field it does not know
([version compatibility](version-compatibility.md)).
`validationRun` is the newest run; `testing.history` keeps a summary of each one
for the [work history](work-history.md#a-multi-review-with-a-test-step).

**On another machine** the launching project's order travels with a
coordinator's review (`launch_controller_multi_review`). Otherwise the project
on the machine that runs the review decides.

### When it runs

| Situation | Next |
| --- | --- |
| Clean report | Test, on the first list |
| Findings, automatic fixes on | Address Findings, then Test |
| Findings, automatic fixes off | Nothing runs until the user starts Address Findings or the Test step |
| **Run tests** on a report with findings | Test. The findings are accepted as they are |
| Address Findings ended on its own, was custom, or the user kept talking to it | Test, once the conversation is idle |
| Address Findings was stopped or failed | Nothing runs |

An Address Findings answer ends with a fenced `orkestrator-test-list` block. A
missing or unreadable one never blocks: Orkestrator's own checked list covers
those changes and the result says so.

### What happens after a run

| Result | Next |
| --- | --- |
| Every entry has a result, and nothing fails that the change could have caused | Passed. The automatic pull request opens if it was asked for |
| Something blocks, automatic fixes on | Address Findings in the same session, then what failed and what the repair affects |
| Something blocks, automatic fixes off | Blocked, naming the entries. The user can address them or run the tests again |
| A repair committed nothing, or three repairs were used | Blocked |
| A problem on this machine, after one more try | Blocked, naming it, without Address Findings |

- **The rules for [required checks](#required-checks) are the same**, and so is
  [accepting one](#accepting-a-check). A review has no ticket, so none adds
  checks. There is no Verify: the backend's own judgement is the last one.
- **No pull request opens** while the step is blocked, and the reason is on the
  review. A pull request for a clean review waits for the tests as well.
- **A pass counts for its commit.** If the branch has moved when the pull
  request would open, the tests run again for the new commit, repeating only
  what it could affect, and the pull request opens once they pass. The branch
  is read again right before the PR session starts, and the session may push
  only the tested commit: if the branch moved after that, or the push is
  rejected, it stops and says the tests have to run again (`pr-prompt.ts`,
  `tested-commits`).
- **A list that cannot run** stays on the record with its problem, so the next
  Address Findings turn is asked to correct it, whoever starts that turn. **Run
  tests** clears it and checks the list afresh.
- **Skip** on an Address Findings turn that answers the tests ends blocked, with
  the reason. It never leaves the review without one.
- **A step that failed** (Address Findings could not start, or the tests could
  not be started) keeps the report. **Retry** repeats that step only.
- **Stop** in the Test step keeps finished results and ends blocked. **Pause**
  and **Resume** use the preparation step's controls.
- **Run tests again** repeats what has no passing result, and after a pass
  every entry (`run_multi_review_tests`).

**Both engines.** On the graph runtime the run covers preparation to the
consolidated report. The service then continues with the code above, so the
order and the results are the same. So are the controls of Address Findings and
Test once the run has ended: retry, restart and skip, and stop, pause and resume
of the tests. The steps before them stay with the graph run.

**Where it is shown.** The review tab draws Test between Address Findings and
the pull request (`MultiReviewTestNode.tsx`) with the build pipeline's list.
Coordinators hear of a clean or repaired review once its tests have ended, with
the counts and any reason no pull request opened
(`coordinator/review-test-status.ts`).

## Decisions

**On by default, for existing projects too.** Decided by the user on
2026-12-23, replacing an earlier plan for an opt-in setting.
- Opt-in: no project changes behaviour on upgrade, but few would find the
  setting, and every build keeps paying for a full validation per review.
- Default (chosen): every project gets the shorter build. A project whose tests
  cannot be traced relies on its agents' list and its own rules, and the result
  says so. `before-review` brings the full validation back.

**Direct users only, not everything that reaches the change.**
- Everything reachable: catches indirect breaks. In this repository most
  changes would then run most of the suite.
- Direct users (chosen): small lists, and the agent and project rules cover the
  rest. An indirect break can pass here and appear in a later full run.

**Lists only grow.**
- Replace the list at each hand-over: shorter, but a Fix step could drop a test
  that had been failing.
- Union (chosen): nothing is lost, and unaffected results are not run again.

**Required checks block; only the user lets one pass.** Decided by the user on
2026-12-25.
- Verify judges what is unclear: fewer stops, but an agent can wave through a
  test that never passed.
- Everything required blocks (chosen): a build can stop on a failure the change
  did not cause. The target branch's own failures still do not block, a problem
  on the machine is retried and named, and one click with a reason goes on.

**Commands of an outside issue run only when they are plainly tests.** Anyone who
can file an issue writes its text, and a command runs in a shell of the user's
machine.
- Run what the issue names: nothing is missed, but a stranger's text becomes a
  shell command.
- Run none: safe, but every such build stops for the user.
- Run declared and plainly routine ones, refuse the rest (chosen): most issues
  build without a stop. The list of known forms is short on purpose, so a rare
  but harmless command waits for the user.

**A ticket's command that cannot run blocks.**
- Only report it: no stop, but a build passes without a check its ticket asked
  for.
- Block until the user accepts it (chosen). Lines without a command are still
  only reported, so a line such as "look at the page" stops nothing.

**A command without a test count may pass.** Decided by the user on 2026-12-25.
- Refuse it: catches every empty run, but Orkestrator cannot count the tests of
  most runners, so most projects would stop.
- Accept it and say so (chosen): the entry reads that the number is unknown.

**Rules in their own file.**
- Extend the scheduler file: one file, but it is close to the worker's 16 KiB
  limit and going over it would disable scheduling.
- A second file (chosen).

**Reuse the `preparing-package` phase.**
- A new phase: clearer on the record, but older clients would drop the build.
- Reuse (chosen): every surface has to ask `isTestStep`.

**Multi Review reads its fix list from the answer, not a result tool.**
- A submitted result: typed, but Address Findings is a conversation the user
  can join, and a tool that ends the turn would change that.
- A fenced block in the final answer (chosen): works for standard, custom and
  interactive turns. It can be missing, so Orkestrator's own list stands in.

**The Multi Review service runs the steps after the report on both engines.**
- Everything in the graph: one place to look, but the graph has no list, repair
  loop or kept results, so the engines would differ.
- The service (chosen): one implementation. The graph run view ends at the
  consolidated report.
