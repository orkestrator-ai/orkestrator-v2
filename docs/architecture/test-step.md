# The Test step: running only the tests a change needs

Status: Living — the default order of build pipelines and Multi Review since December 2026.

A build pipeline runs **Build, Review, Fix, Test, Verify, PR**. Build and Fix
hand over a list of the tests the change needs. Orkestrator checks the list,
adds what is missing and runs it once, after the fixes. No agent runs a suite.
The checks a ticket names are read by Orkestrator itself and always run on the
commit that ships, documentation-only changes included.

**A pipeline's tests never wait for a person, and a test gap never holds a
merge.** A failure the change caused has to be fixed. Every other
[required check](#required-checks) without a pass is a [test gap](#test-gaps):
the build goes on, and its pull request says "Tests need a look" and names each
one with its reason. While "Require checks to pass" is off, a failure the change
caused or a commit the tests did not run on does hold an
[automatic merge](#before-an-automatic-merge). A test the machine had no room for
is neither: it [stays in the queue](#when-the-machine-is-full), and until it ran
the change does not count as tested.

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
| Verify | Reads the results and runs nothing. It judges the change, names the [gaps](#test-gaps) and never rejects because of one alone. It cannot pass while a failure the change caused remains |
| PR | Runs nothing. Its prompt holds the recorded results and the gaps to report |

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
| `tests` | `file` entries (a path; a directory means every test in it) and `command` entries, each with a reason. A file may name [a part of it](#a-part-of-a-test-file): full test names in `tests`, one `section`, or both. Normally both are null, and all of it runs |
| `checks` | The project's format, lint, type check and guard commands |
| `testFilesCommand` | How the project runs named files, with `{files}` |
| `fullSuiteCommand` | How it runs everything. Recorded, not run |
| `fullSuiteRequest` | The sentence of the project's instructions or the ticket that asks for the full suite for this change, word for word; null when none does ([who can ask](#how-long-the-list-gets)) |
| `notCovered` | Changed behaviour no test covers |
| `noTestsReason` | Why an empty list is right. Recorded with the results and shown in the pull request. Enough only for a change that edits no code, or in a project without any test |
| `cannotRunHere` | Failing tests this machine cannot run, each with the name of what is missing, as the test's own output gives it. Only a [claim](#what-a-fix-says-cannot-run-here): it settles nothing unless Orkestrator finds the same |

A list is a claim. An empty list for a change to code opens one Fix session
that only completes it. A second empty answer passes on only when all of this
holds, and the result then says no step named a test:

- it gives a reason;
- Orkestrator or the project's rules found something to run;
- every changed file in a language Orkestrator cannot trace matches a project
  suite rule.

Otherwise the list itself is a gap (`listGap`): what can run runs, and the
build goes on. The same holds for a list that still cannot run after that one
correction. In a project without tests the agent names a
`command` that exercises the change, such as the build. Where there is not even
one (no test file, no suite rule, no full suite command), the second empty
answer passes on its reason alone. A change without any test always shows that
reason.

A command that only formats, lints, type checks or runs guards does not count as a test. It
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
without it started before these rules and finishes as it began: it records no
gaps, a file that skipped itself blocks, a failure the evidence cannot place
goes to Verify, documentation changes run checks only, a command counts by its
exit status alone, and an `onDemand` suite an agent names is left out unless the
change touches its paths.

**The ticket's own checks** (`ticket-checks.ts`) come from its Checks section,
under any of the headings that section has, in the ticket as the build started
with it. A line in backticks, in a code block or that starts with a known
program is a command. A verdict after it ("`npm test` passes") is left off, and
a line may name several. Each command becomes an entry marked `ticket`, whether
or not an agent handed it over. The rest falls into two groups:

- **Something for a person**, such as "open the page and look". It is listed
  under `notCovered` as not run, with the reason, and is no gap.
- **A command that cannot run as written**: it holds a placeholder, is too long,
  is mixed with other text so that its end is unclear, or is one word in
  backticks Orkestrator does not know. It becomes an entry without a result.
  No step can settle it, so it is a gap at once (`isRefusedTicketCheck`).

**A Linear or GitHub issue is written by people outside the project's board**, so
its commands are data. One runs only when the project's rules declare it, and
this change did not edit them, or when it is plainly a test, check or build of
this repository (`ticket-trust.ts`): a known tool or a project script with a
testing name, without shell syntax, paths outside the repository or options that
name code to load. A tox or nox session is the project's own program, so it has
to be named in words that all say test, check, build or a Python version
(`tox -e py312,lint`); any other session, and a bare `nox`, needs a project rule.
Anything else is refused as above, also when an agent hands the same command
over: as a test, a check, the full suite or the command for test files, and also
when the list has only one entry for many refused commands.

**A problem on this machine** is told apart from a failing product: a missing
tool ([confirmed on the machine](#a-command-that-stops-for-something-missing)), Docker that cannot be used (`docker-unavailable.ts`),
a runner that was killed, a run that was cut off. A tool or Docker missing
halfway through a command counts too, whatever tests passed before it. So does a command whose [output ends by naming a missing program or
library](#a-command-that-stops-for-something-missing). A command
that ran and in which only some tests need something this machine lacks is judged
[test by test](#a-test-this-machine-cannot-run). Any other such entry
is tried once more. If the problem remains it is a gap that names the tool or
the problem, and no Fix is asked for. A time limit, a command that printed
nothing and a wrong path go to Fix once. A machine that is only busy is no such
problem: see [When the machine is full](#when-the-machine-is-full).

**Docker that cannot be used** is read from what the Docker CLI, Compose and
Buildx print when they cannot connect. The reason is one of three: no permission,
a socket that does not exist, or a service that is not running or cannot be
reached. Docker before version 29 words a missing socket as the last one. Because
a test may print the same message and fail for another reason, all of this has to
hold, or the failure goes to Fix as any other:

- The message ended the program that printed it: only the failure line of a task
  runner such as mise, make or npm follows it, or nothing does. After that line
  the callers may still print their clean-up, but the output then has to end with
  a task runner's failure line again. An error of npm's own, such as a lock file
  that is out of step, is not such a line but a failure of the command.
- Nothing in the whole output says that a test or a check failed or that a
  program crashed, and neither do the per-test results or the command's own count
  of failed tests. A count of zero, such as `Failures: 0`, says nothing.
- Nothing shows that Docker answered. An image that does not build or a missing
  container is the command's own failure.

The step only reports the problem. It never changes Docker or its permissions. A
client library's own error, such as docker-py's, is not recognised. A `docker`
program that is not installed is a missing tool like any other, below.

### A command that stops for something missing

A suite can end before its first test because a program or a shared library is
missing, with any exit code and no failing test to name it. The same holds for a
later part of a command whose first tests passed. That is a problem of the machine
when all of this holds (`review/validation-stopped-by.ts`), and a failure for Fix
otherwise:

- **The output ends with it.** The last thing any program said names a program or
  library as missing, in the forms listed under
  [A test this machine cannot run](#a-test-this-machine-cannot-run), or as make or
  Python do for a program or a test tool. Or the last thing said is that a program
  ended with exit code 127, or the command itself did, which shells and the
  dynamic loader answer for something missing: then the name can stand further up,
  because a launcher prints the log of what it started first, unless the output
  also calls something missing that is no tool, such as a script of the project. Stack frames, the
  fields of a runtime's error, the lines that go on with the same error (macOS's
  `Referenced from:` and `Reason:`, Java's `Caused by:` for the same system error)
  and a task runner's own lines are not counted. A
  command that went on after the message failed for something else.
- **It ends every program a task runner reports as failed.** make, mise and Bun can
  run several at once or go on after a failure. One that failed without naming
  anything missing is the command's own failure, before or after the one that
  lacks a tool. A runner around another one only reports the same failure again.
- **Nothing failed.** No line, no per-test result and no count says that a test or
  a check failed, or that a program crashed for another reason.
- **Every name is missing where a command looks.** Programs are looked up in the
  `PATH` of a login shell, which commands run in, and in the usual folders. The
  backend's own `PATH` does not count here: a service can have folders that no
  command sees. A login shell that does not answer leaves a program that is not
  found unknown, and unknown is not missing. A program in one of the project's own
  tool folders (`.venv/bin`, `venv/bin`, `vendor/bin`, `node_modules/.bin`, beside
  any of its manifests) is installed: the command only did not use it.
- **The change cannot be why.** It stays a failure when the change's lines, outside
  documentation, name the program or the library's package, edit `PATH` or a
  library path, enter or set up an environment (`. .venv/bin/activate`, `nvm`,
  `nix develop`) or install packages. So it does when the change edits a lock file, a dependency
  manifest, a file that sets up the environment (`.tool-versions`, `Dockerfile`,
  `orkestrator-ai.json` and the like) or anything but the tasks in `mise.toml`:
  these provide programs under names they need not spell the same way. Of a
  `package.json` its packages and install scripts count, whatever lock file the
  repository has. A program or library the project builds itself is never the
  machine's: a build file on either side of the change has it as a target, it has
  a source under `cmd/`, `bin/` or `crates/`, or the change edits a file or
  removes a folder of its name. An unknown merge base, and a search that takes too
  long, count as a yes.

The worker notes the names (`stoppedBy` of a result), because only it sees both
output streams in order. The per-test reader then looks them up and answers with
`stoppedBy`, or with `refused` when they do not explain the failure. A refusal is
the entry's detail, so Fix reads that the program is installed or that the change
may be the cause.

The worker's own reading of an exit code of 127 (`missing-tool.ts`) looks nothing
up, so in a workflow with required checks it is no proof. Without a confirmed
`stoppedBy` the entry stays a failure, and its detail says that nothing confirms a
missing tool. With one, the gap names what was looked up and not what the worker
read. Beside tests that fail without the change too, such an unconfirmed stop
keeps the entry open, because a part of the command may not have run. Docker that
cannot be used is Docker's own answer and needs no look. More than eight missing
names are not looked up and stay a failure.

A launcher of a suite that needs a program should name it in one of the known
forms, as `apps/desktop/scripts/dev/isolated-browser.ts` does for Docker:
`Executable not found in $PATH: "docker"`. "This suite requires Docker" alone
proves nothing.

### A test this machine cannot run

One failing test counts as a problem of the machine when both of these hold
(`review/validation-missing-tools.ts`, used by `test-selection/failing-tests.ts`):

- **Its own output names a program or library as missing**, in a form shells,
  language runtimes, the dynamic loader or Playwright use: `sh: 1: x: not found`,
  `spawn x ENOENT`, `error while loading shared libraries`, Playwright's list of
  missing libraries. No tool is listed by name. A free sentence such as "x is not
  installed" counts only beside a package manager's command that installs `x`,
  because any program can print it. Source lines, stack frames and the value an
  assertion expected are not output. Beside the test's own error, what Bun printed
  for that test counts, but only when no other test can have printed it and the
  test failed because a program did: a failing exit code, or for an assertion a
  received 127, which shells answer for a missing program.
- **It really is missing on the machine that ran the test.** Programs are looked
  up in the `PATH` of the process and of a login shell and in the usual folders,
  libraries with `ldconfig` and in the library folders, packages with
  `dpkg-query`. What cannot be looked up counts as present, such as a package whose
  database cannot be read, or a program when the login shell does not answer. So does a path inside the repository or a temporary
  folder: those are the project's files. The answer always comes from this look,
  never from the saved results. A path is recorded without the home folder of a
  user.

It stays an ordinary failure, whatever its output says, when

- the test passes on the merge base on this machine;
- lines the change adds or removes name the program, or the merge base is
  unknown: the change may have made it necessary, or misspelled it;
- an assertion failed and the test's file names the program itself, or cannot be
  read: a test about a missing program prints the same words. That holds whether or
  not the change edits the file, unless the test is known to fail without the
  change too.

A command that fails only through such tests, beside ones that fail without the
change too, is a gap at once: no second try, which would find the same machine,
and no Fix. It is one gap that names what is missing, also where a suite would
otherwise be split into its files. A test that fails without the change as well
stays a failure nobody has to repair, and when it lacks something here its entry
is named as a gap all the same (`recordKnownMachineGaps`). When other tests fail
as well, or no named test explains the failure, the entry stays failed for those
alone. Its text says how many more cannot run here, and Fix is told that those
are settled.

A wrong gap hides a break and a missed one costs a Fix, so everything in doubt is
an ordinary failure. Windows is not looked at, and neither are macOS's own
libraries.

### What a Fix says cannot run here

A Fix can hand over `cannotRunHere`. Orkestrator looks for each name in that
test's own message and printed output, now also in plainer wordings such as "x not
found on your PATH", and looks it up on the machine as above. The name has to be
spelled as the test prints it: `GIT` is another program than `git`.

- **It holds** when both agree. The failure is judged again from the results that
  are there, without another run, and is not sent to Fix any more. If the results
  cannot be read any more, the entry runs once more. Here a name in the change's
  own lines is allowed, since an agent looked at the case. A package of the
  project that the change itself edits is not, and neither is a test that passes
  without the change.
- **It does not hold** when the program is installed, the test's output does not
  name it, it cannot be looked up, or no failing test has that name. Then nothing
  changes and the next prompt gives the reason (`refusedClaimsSection`).

Claims stay on the list (`cannotRunHere`), so a later run looks for the same
names. A list for a new check of a merge starts without them.

### Why a check failed

A failed format, lint, type or guard check names no test, so the
[failure triage](review-preparation.md#failure-triage) has no verdict on it. Two
things can tell its cause, and neither needs to know the tool or the language
(`validation-check-cause.ts`, `validation-check-output.ts`). They are asked in
this order, when the run's package is made:

1. **The files its errors name.** An error in a file the change added is the
   change's, and nothing else runs. The output of every failed check is read for
   this. A file counts only where the output says something is wrong with it: not in
   the command it echoes, a list of files that passed, quoted source, or a warning
   while another file has the error. A name that also fits another file of the
   repository counts for none, unless it was printed with the folder of the checkout.
2. **The same check on the merge base.** Otherwise that one command, and no other,
   runs again on the commit the change started from, in a temporary checkout with a
   copy of the installed packages. This also happens when its output could not be
   read: a pass there still says that the change broke it.

Rules for the repeat:

- **What ran is what runs again.** When the project's rules put another command in
  the check's place (`executedCommand`), that one is repeated. When the record does
  not say which, nothing is, and the reason says so.
- **It holds the scheduler labels the check held** (`resources` on the result, or
  the plan's), so two workspaces never use one exclusive thing at a time.
- **It waits up to five minutes for room on the machine and those labels**
  (`CHECK_QUEUE_TIMEOUT_MS`), longer than the 30 seconds the rerun of a failing test
  file gets. Once started, all repeats of a run together get five more.
- **Each check gets a checkout of its own.** A check may write files before it
  fails, and the next one has to see what was committed.
- **Nothing is written outside that checkout.** Where a package's folder is a link
  on the merge base, no packages are copied and the comparison is unavailable.
- **At most 12 checks of a run are repeated** (`MAX_CHECK_REPEATS`). One beyond that
  is judged by the files its errors name.

Two outputs are compared line by line, with the message and the file it is about.
Only positions in a file and run times are left out. Names, rule codes and other
numbers stay, and a count that went up is a new error. Warnings count only when the
check fails for nothing else.

The output is read from the run's own log, in the workspace, where anyone can write.
So it has to be a regular file in the run's folder whose bytes still match the digest
the worker recorded (`validation-check-logs.ts`).

Only the backend can ask for a repeat. The internal command `seal_change_test_run`
takes the run the Test step holds and builds the list of failed checks itself
(`commands/seal-change-tests.ts`). `generate_review_package`, which a workspace may
call, runs no check whatever its arguments say.

| On the merge base | Cause |
| --- | --- |
| It passes | The change |
| It fails with the same errors, wherever they moved to | The target branch |
| It fails, and the change adds an error | The change |
| It could not run or finish, fails for another reason, or the change edits the list of packages | The change when an error names a file it touches, unclear otherwise |

The result becomes the entry's verdict, and its detail holds what showed it and
the error, without credentials and home folders. Where the cause stays unclear,
`causeTried` says what was tried, for a test as well, and the gap repeats it. A
[problem on the machine](#required-checks) is told apart first and keeps its
own way. The answer is stored as `check` in the sealed package's `failureTriage`,
which an older version ignores. It is stored also when the classifier of failed tests
could not run, beside the limitation that says so.

A check can run tests itself. When one of those is the change's, the check is too and
needs a pass, whatever else its output leaves unexplained. When the change broke both,
Fix gets the error and the names of the failing tests.

What is not seen: an error printed without a path, together with a merge base
that fails in other words. That stays unclear.

## Test gaps

A gap is a required check without a pass that no Fix can settle. The entry keeps
its status and records the reason in `gap` (`test-selection/gaps.ts`). A gap
holds nothing: no step, no pull request and no merge. It is counted apart,
never as passed.

| What happened | Before it is a gap |
| --- | --- |
| The file skipped every test in it | Nothing |
| A command of the ticket that cannot run as written, or that an outside issue names and is not plainly a test | Nothing |
| Failing tests whose own output names what is [missing on this machine](#a-test-this-machine-cannot-run) | Nothing |
| A command stopped by a missing tool or [library](#a-command-that-stops-for-something-missing), Docker that cannot be used, a killed runner, a run that was cut off | One more try |
| A failure whose cause is unclear, a command that ran no tests, an entry without a result | One Fix |
| A list that cannot run or names no test for a change to code | One correction |

- **A failure the change caused is never a gap** (`needsChangeTestPass`). It goes
  to Fix until it passes or the rounds are used up, as before these rules. The
  entry remembers it (`caused`) until it passes or fails for a reason that is not
  the change's. So a file that failed because of the change does not become a gap
  by skipping itself afterwards, nor a command by running no tests or by failing
  without naming one. Two things do make it one, and the reason says that it
  failed before: a problem of the machine that then keeps it from running, and a
  test file of this branch that Fix removed or renamed and names no more.
- **Nor is a check the change broke.** When no Fix is left for it the build goes
  on, but [not as ready](#a-check-that-still-fails-after-the-last-round).
- **The change answers for tests, not for suites.** An entry keeps the names of
  its open failing tests (`failures`), and `caused` stands on those the change
  broke. Once each of them has passed, what else fails in the suite is judged on
  its own evidence: with none, it is an unclear failure that gets its one Fix and
  is then a gap. A test that is not in the results any more has not passed, so the
  entry still answers for it, and a suite is not split into files that could not take
  that over. The exception is a runner that only counts the tests that pass: there
  the test counts as repaired when others passed and every failure is named. A JUnit
  report names them all. An entry answers as a whole, as before, when it was recorded
  without names or more than 100 tests fail (`CHANGE_TEST_LIMITS.failures`).
- **Gaps use up no fix rounds.** A Fix that is asked for gaps alone is counted in
  `gapRounds` and left out of the round limit (`pipelineRoundsUsed`). Restarting
  an earlier round takes back the gap rounds after it (`gapIterations`). There can
  be no more such rounds than the limit allows, and each entry gets one
  (`fixAsked`). An unclear failure beside a caused one goes along in its Fix.
  A test that starts to fail later gets its own (`asked`).
- **A gap holds for its run.** When a later commit affects the entry it runs
  again, and a pass removes the gap.
- **A gap is no merge condition.** It is not in `pr-merge-readiness.ts`, and a
  coordinator asks nobody about it. An automatic merge names it in its
  [merge report](merge-decisions.md#the-merge-report) while "Require checks to
  pass" is off. While that is on, GitHub's checks decide as before.

`packages/protocol/src/test-gaps.ts` holds the words for every surface: the Test
step, Notes, the pull request, build status and the message a coordinator gets.
Entries with the same reason are named together. A message holds one line of at
most 400 characters that ends in "and N more", and gaps never send a message of
their own.

## Checking the list

`apps/backend/src/core/test-selection/` does this work and knows nothing about
pipelines, so another workflow can use it. It keeps a `ChangeTestState`
(`packages/protocol/src/change-tests.ts`) and needs a scan, a place to run a
plan and a record to save.

1. **Scan** (`scanner.ts`, command `scan_change_tests`). Runs inside the
   environment. It compares the branch with its merge base, finds every test
   file, and finds those that use the change *directly*
   ([how](#how-tests-are-found)), with the import tracer failure triage uses
   (`import-tracing.ts`). It also finds [nearby tests](#nearby-tests), which
   reach the change through one other file in its folder. Tests that reach it
   any other way are not added.
2. **Check** (`checker.ts`). Keeps every entry an agent named and adds the
   [nearest](#how-long-the-list-gets) direct tests, the nearby tests there is
   room for, and each test and suite a
   project rule asks for. Later lists extend the
   earlier one, so no agent can take an entry off. A listed file that does not
   exist stays without a result until it is written, and so does a command,
   because a missing tool looks the same as a command that never existed. A file
   that is [no test](#a-named-file-that-is-not-a-test) is left out.
3. **Plan** (`planner.ts`). Groups files into commands of about 12 for the
   validation worker, at most 30 commands a run. The rest waits for another run.
   A file runs with the project's `runners` rule, else the `testFilesCommand` an
   agent gave when it is for the file's language, else what the scan read from
   the project (Cargo, pytest, unittest), else `bun test`. Cargo takes a package
   or a target and no file, so a handed-over `cargo test {files}` is never used,
   and a listed file with unit tests runs its whole package once.
4. **Settle** (`settle.ts`). Writes results onto the entries. The exit status
   decides whether a command passed; the per-test results say which file a
   failure belongs to.

### One suite in two forms

The entries of a list are told apart by their text, but a suite is often named in
two ways: by one step as `npm run e2e`, by another as
`keep-log --name e2e -- npm run e2e`, which only saves the output. Both run the same
suite, so it has **one entry and runs once**, and its result counts for each form.
The same holds for a format, lint or type check.

**A project declares its wrappers** in [its rules](#project-rules); Orkestrator knows
none by itself:

```json
{ "wrappers": ["keep-log --name {word} -- {command}"] }
```

- `{command}` is the command it runs, and always the last word. `{word}` stands for
  one free word, such as the name of a log, and may be in a word only once. It may be
  quoted, but it is never empty, an option or a `NAME=value`. Everything else has to
  match word for word.
- Declare only a command that changes nothing about what runs. One that adds load,
  repeats, filters, retries or an environment setting is another command.
- A wrapper with an option has to be declared with that option, as a rule of its own.

**In doubt two commands are different, and both run.** A command is its own when it
has anything more than a declared wrapper: another option in front of the command, an
environment setting, shell syntax such as `&&`, `|`, `$` or `*`, or another
program in between. So `keep-log -- under-load -- npm run e2e` is the same as
`under-load -- npm run e2e`, and neither is `npm run e2e`. A project that declares
nothing has every command as its own.

What the one entry keeps:

- **The form that runs** is the one the project's rules name (`checks`,
  `documentation.checks`, `suites`, `fullSuite`, then on-demand suites), else the one
  listed first. Unless the suite was asked for by name, a form the scheduler file
  restricts to files this change leaves alone is passed over, because the worker would
  skip it.
- **The strongest source and its reason**: the ticket or a step before a project
  rule, and that before Orkestrator. A suite the ticket names in one form and a rule in
  the other counts as asked for by the ticket. So it also runs again for every change,
  and not only for the files of that rule.
- **The other forms** (`otherForms`). The notes name them, and the results Fix, Verify
  and the pull request read list them under `alsoCounted`, so none is called missing.
  They share whatever the entry says, also that it was skipped or has no result.

`unwrapped` in `wrappers.ts` is the one place that compares commands. The full suite,
static checks, on-demand rules, time limits, refused commands of a ticket and the
comparison with the target branch before a merge all ask it. A refused command is
refused in every form: an entry of it that an older list holds is never run again, and
the refusal says so when its last run failed. A wrapped command of an outside issue runs
without its wrapper when a free word is anything but a plain name or a path inside the
repository, so an issue cannot choose where a log is written.

**A stored list with both forms**, from an older version, is merged when it is next
checked (`suite-forms.ts`):

| The two entries | The one that is left |
| --- | --- |
| A failure at this commit that the change may have to answer for, and anything else | Failed |
| A [gap](#test-gaps) or a failure of the target branch, and a failure that no later run of that form answered | Runs again |
| A gap or a failure of the target branch, and anything else | That failure |
| A pass, and a failure that no later run of that form answered | Runs again |
| A pass that holds at this commit, and a form that never ran or gave no result | Passed |
| A suite asked for by name, and a rule's pass from before a later change | Runs again |
| Files failed in both, and are entries of their own | Passed but for the files of both |
| Neither has a result | Waits for its run |

**When the project no longer declares a wrapper**, the forms it joined are entries of
their own again at the next check. Each has the source of the entry they shared, and
none keeps its pass, because nothing says which form that was of.

An older version reads such a list as usual and ignores `otherForms`.

**A change cannot take a test off its list with a wrapper.** When it edits the rules,
a wrapper counts only where the merge base's rules declare it too. So a new wrapper
merges nothing in the change that adds it.

### A named file that is not a test

An agent can name a helper or sample data as a test. A runner that is given such a
file fails for the whole group it is in, so it would cost the other tests their
result. The scan therefore marks a file as no test (`notATest`) when the project's
own runner would not take it:

- `bun test` goes by the name alone, so in a project with no other runner a file
  needs a test's name.
- A browser test may have any name. It counts as one when the Playwright or Cypress
  settings take it (`testDir`, `testMatch`, `testIgnore`, `specPattern`), or when it
  registers a test and loads the browser runner itself or through up to three files
  of the project, such as a shared fixture.
- Where a file loads another test runner itself (`node:test` and others), or the
  project uses one that takes any name, it has to register a test. In the
  second case a file in a test folder counts too, unless it lies in a folder for
  fixtures, mocks or helpers.
- **The name of a test is not enough.** A file such as `orders.spec.ts` that only
  exports something and registers no test is none when it loads nothing, lies in a
  folder for samples or fixtures, or is left out by the settings of its own package
  (`bunfig.toml`, Vitest, Jest).
- A Python file needs a test function or class. Data, prose and styles are never
  tests.

Where the text does not settle it (`unsure`), the file runs, but in a command of its
own: a file with the name of a test that shows none, for example because a helper
registers them, and one with tests that the package's settings leave out. So it
cannot fail the others. `test-kinds.ts` decides all of this.

A file that is no test is left off the list, and "Not covered" says so and how to
change it: a `runners` rule of the [project](#project-rules) that names the file
makes it a test. The note stays when a later step hands over a list without the file
(`leftOut`), until the file is gone, a rule names it or it became a test. Only what a
step named is reported; sample data the scan comes across is passed over. A test that
already ran keeps its entry when a later change empties it, so its failure stands. A
list that held nothing else counts as empty, and its correction is told why.

### What a result settles

- **A failed suite** is replaced by its failing files, so a repair repeats them
  and not the suite, only when those files explain the whole failure: a
  complete JUnit report, a file for every failure, and none the triage could
  not attribute. Otherwise the suite stays failed and runs again after Fix. A
  suite replaced by its files counts as passed once those files have
  (`failedFiles`, `suitePassedWhole`), whatever else on the list is open. Until
  then the prompts name it under `suitesWithFailedFiles`.
- **A file a suite runs in its place** takes its result from the suite's
  report. A failed suite's report that does not show the file leaves it without
  a result.
- **A file counts as passed only when all of it ran.** A command that was stopped (a
  time limit, a cancel, a lost runner) has to show that the file was done
  (`fileComplete` on its tests, `ranPartly` in `settle.ts`). If it does not, the
  file has no result and runs again. A failure from before the stop stays a failure,
  and a file that was done keeps its pass. This is what shows it, and whether a
  half-run file counted as passed before 2026-12-31, when this was added:

  | Runner | Shows that a file is done | Counted as passed before |
  | --- | --- | --- |
  | Bun, one file after another | The next listed file starting, or its totals | Yes |
  | Bun with `--parallel` | Its JUnit report, or its totals. The next file starting says nothing | Yes. With a report the file failed instead, for Bun's own `(interrupted)` entry |
  | `cargo test` | The totals of that test program. Unit tests also wait for the documentation examples in the same sources | Yes |
  | Playwright | Its JUnit report, where a test that never ran is skipped without a time or a note, or totals that add up to every test. After a failure in a serial group, the tests listed as skipped show it too. Even one worker may return to a file | Yes, with and without a report |
  | pytest with `-v` | Its totals, unless it says that it stopped early or they hold fewer tests than it collected. It may return to a file (`--ff`, a session's parameters, a project's own order) | Yes (*) |
  | Vitest | The line it prints for a done file, unless that names a project, or its totals | With the `verbose` reporter or projects (*) |
  | Jest | The same | With projects only (*) |
  | unittest | A class of a later listed file starting, in a command Orkestrator [knows](#continuing-a-file-that-was-stopped), once every test the file holds has its result. It names a class and no file | No |
  | Go, cargo-nextest | Nothing: they name a package or a binary, so every file runs again | No |

  (*) Read from output written by hand in the runner's format. The others are recorded
  from real runs, except Go and cargo-nextest (`stopped-partway.test.ts`).
  - Any other JUnit report counts as complete when it was written to its end, with its
    outermost element closed. A runner that writes one after a stop and does not say
    what it left out cannot be told apart. A skip without a time means a test that never
    ran only in Playwright's report; in any other it is an ordinary skip.
  - One test that shows its file was left partway counts for the whole file, also when
    the report has more tests than are kept (`collectValidationTests`).
  - Where two files on the list fit the reported name, neither counts as done. A file
    a stopped suite ran in its place needs its full path in the report, because a
    shorter one may be a file that is not on the list. For Bun a shorter one is enough
    when the next file, in the same folder, is listed too.
  - A Bun test may run Bun itself. The next file starting therefore counts only when it
    is one of those asked for, in the same folder (`nextFile` on the tests). Neither it
    nor the totals show anything when Bun started more than once in the command. Totals
    of fewer files than are open belong to such an inner run, and the file that started
    it stays open. The order in which the two output streams are read does not matter.
  - A test Playwright cut off at its own time limit is listed below its totals. It is no
    failure, and its file runs again.
  - unittest prints a test's verdict behind its name. What the test itself prints moves
    the verdict to the end of a later line, where it is still read. A class counts as
    done once each test named in it has a verdict and the next class started. A test
    that runs unittest itself ends that: nothing after it counts
    (`validation-test-programs.ts`, `unittestDoneFiles` in `test-runners.ts`). A file
    also runs the classes it imports, perhaps from a later file on the list and with
    more of its own behind them. So its tests are listed after the stop, and it is done
    only when all of them are, each in a class that is done (`withListedFiles`).
  - A command that crashed is held to less: a file loses its pass only when its runner
    is known to have left it partway, such as the one Bun was in. Such a file also
    keeps a failed suite from being replaced by its failing files.
- **A command the worker skipped as covered** by one that passed counts as
  passed, and names it. A command the ticket or an agent names always runs
  itself: no wider suite and no replacement stands for it.
- **A suite the project runs on demand only**, for paths the change does not
  touch, is recorded as not needed when only a project rule put it on the list.
  The same goes for a check, and naming either in a later list makes it run.
  It is no gap and is listed under `notCovered`.
- **A file whose every test skipped itself** tested nothing, so it is a
  [gap](#test-gaps). Fix is not asked about it. A `runners` rule with
  `command: null` and a reason reports such a file as not covered instead.
  - The worker fails a command that tested nothing, also when its runner exited 0. Such
    a file is skipped all the same, with or without a JUnit report
    (`skippedByThemselves` in `settle.ts`), when the exit code is 0 and the complete
    account holds skipped tests only and no sign of a failure.
  - Each file needs a skipped test of its own there. A path that fits several listed
    files belongs to the one it names in full, and to none when that is not clear
    (`ownersOf`). unittest names a class or a module that skipped itself in `setUpClass`
    or `setUpModule`, which stands for its tests.
  - Totals without names, as Bun prints them for an agent, and results that name only a
    package or a class, as Go's do, count only for a file that had the command to itself.
    Of several files nobody can tell which one skipped itself, so those count as failed.
    A command for a whole package (Cargo) speaks for each of its files.
  - A command that found no test at all skipped nothing, so its files neither pass nor
    count as skipped. The same goes for a file without a test beside one that skipped
    itself.
- **A command that failed only because a file skipped itself** keeps its passes
  (`skip-check.ts`). Some runners exit with an error for such a file, and the report
  then looks the same as after a crash that no test shows. When a complete JUnit
  report holds no failure, shows every file and has one whose tests all skipped, two
  short commands run: that file by itself (`skipCheck`), and the quickest file that
  passed by itself, as the control. The other passes wait as not finished
  (`besideSkip`). They count and do not run again when the skip alone gives the same
  exit code, again with nothing but skipped tests, and the control passes. If not,
  they run again without the skipping file, and a failure then is theirs. That run is
  never refused for want of [tries](#running-it).
  - From then on the skipping file runs in a command of its own, so one run settles
    all of them after a repair.
  - A file that passed as the only one runs again by itself at once: that settles it
    without a comparison. So do files whose runner takes a whole package (Cargo),
    after one more run of it: nothing in it can run apart.
  - An exit code above 128 means that a signal ended the command. That is a crash, so
    nothing is compared and the passes run again.
  - What this cannot see is a second problem that comes from a waiting file, leaves no
    trace in the report or the output, and ends with the same exit code as the skip.
- **A failure outside the listed files**, such as an error no test caught, is no
  skip. It may stand in the report, or only in the output, where the
  [triage](review-preparation.md#failure-triage) finds it (`outsideTests`). The files
  that passed count as failed with an unclear cause, and the one that skipped itself
  stays a gap. When every file of the command skipped itself, they fail that way, so
  the error stays open.
- **A change cannot waive its own tests.** When it edits the rules, a
  `command: null` runner counts only for files the merge base's rules leave out
  as well (`baseConfig` in the scan). Any other file stays on the list, whether
  it ran before or not, the notes name it, and without a pass it is a gap that
  says why it is still listed (`waived`). Where the edit takes away the only
  way to run it, it is that gap at once. A project check without a pass also
  stays when the edit removes it. Nor does such a change count as documentation
  only.
- **A command known to have run no tests** does not pass, also when it exits 0.
  It reads "Ran no tests." One empty package in a run over several says nothing
  about the rest. Where the output gives no count, the command may
  pass and the entry says that the number of tests is unknown. A check needs no
  tests.

### How tests are found

Each found test records which file, dependency or setting brought it onto the
list and how near it is. `scanner.ts` finds them by reading files: it builds and
runs nothing of the project and needs no Rust or Python installed.

| Change | Tests found |
| --- | --- |
| JavaScript or TypeScript file | Tests that are changed, import it or name its path. A test that does both counts as naming it, so no limit cuts it. When the change deletes the file, those that still import it by a relative path are found |
| Rust file (`rust-tracing.ts`) | The tests of its Cargo package, as one `cargo test -p <package>`, and a changed integration test by file. Packages that only depend on it are named as not covered. Packages are told apart by folder, since two projects may use one name |
| Python module (`python-tracing.ts`) | Changed test files and those that import it, also when the change deletes it, run with the project's own framework: pytest, or unittest when nothing points to pytest |
| Any file in a folder a test searches (`source-search.ts`) | That test. It lists the folder's files and imports none of them. The folder may be found from the test's own place or be named in the listing call, as in `readdirSync("src")` |
| `package.json` (`settings-change.ts`) | What changed in it decides. A version or description adds nothing. A script adds tests that name it; one with a plain name such as `build` counts only where a command runs it (`npm run build`). An entry point adds the tests of the file behind it. A dependency adds the nearest tests of the packages that use it, in the same language. A new or deleted manifest counts as all its dependencies |
| `bun.lock`, `package-lock.json`, `yarn.lock`, `uv.lock`, `Cargo.lock` and the like | The tests of the packages that use a dependency whose entry changed. A change to a lock file that cannot be read is named as not covered |
| Test setup, runner or compiler settings, `conftest.py`, and what a test preload imports | Tests that check the file itself, and up to 3 for each package it is setup for. For Rust settings every package they reach, up to the limit below. The result says that a full run covers the rest, and names a package where no test can run to stand for it |

#### Nearby tests

A change often breaks a test that uses the changed file through another one:
`reads.test.ts` imports `server.ts`, which imports the changed `rate-guard.ts`.
Such a test is found when all three files lie in the same folder and exactly one
file is between the test and the change. Only the test's own imports count: one
that gets to `server.ts` through a test helper is two files away.

- **Direct tests come first.** Nearby tests only fill the places that the tests
  importing or naming a changed file leave free, and never replace one. The
  [limits](#how-long-the-list-gets) hold for them as well.
- **A test that runs anyway takes no place.** That is one a step, the ticket or a
  project rule asks for, a direct test of another changed file, or a nearby test
  another changed file added. The next nearest gets the place, and the result
  does not name the test as left out.
- **JavaScript, TypeScript and Python** follow the rule. Rust needs none: a
  changed file runs every test of its Cargo package. Shared files (manifests,
  lock files, test setup and other settings) have their own rows above and add no
  nearby tests, also when a file beside them imports them: they concern the
  packages that use what changed, not the files beside them. A
  changed entry point adds only direct tests of the file behind it, because that
  file itself did not change.
- **Browser tests are left out.** Their imports do not show what they drive.
- **A failure counts like a direct test's.** The
  [triage](review-preparation.md#failure-triage) ties a failing JavaScript or
  TypeScript test to a change within two imports, which is where these are.
- **The result says so.** "Where the tests came from" counts those "reaching a
  changed file through one other file in its folder", each entry names the
  changed file and the file between, and "not covered" counts the ones a limit
  left out and names the first three. One that is also past the limit for direct
  tests is counted there only.

What the rule can still miss, all left to a full run:

- a test two or more files away from the change;
- a test, or a file between, in another folder. That includes a project that
  keeps its tests in a folder of their own, such as `tests/` or `__tests__/`:
  there the rule adds next to nothing;
- a nearby test past a limit, above all for a changed file with 25 direct tests;
- a use that imports do not show, such as a program the test starts or a module
  loaded by a computed name;
- a deleted JavaScript or TypeScript file that is imported through a path alias
  or a package name, because only a relative path still says which file it was.

A test for such a case belongs on the list an agent hands over, or in a `tests`
[rule](#project-rules) of the project.

Other languages are not traced; a changed file in one is named as not covered.
So is any changed code file for which no test was found.

A found test that a command on the list already runs is not run again
(`command-coverage.ts`). That is read from the command's text, for Cargo, pytest,
unittest, Bun, Vitest, Jest and a `test:files` task. A command with a name filter,
an option the reader does not know or a shell operator is unclear, and then the
test runs as well. The full suite stands for a test of another language only when
its command names that language's tool or the project's `fullSuite` rule covers the
file: `npm test` stands for no pytest file and no crate. `cargo nextest` leaves
documentation examples out, so those run as `cargo test -p <package> --doc`.

An earlier pass is run again when a later commit changes a file, script, entry
point, dependency or setting the test uses, a folder it searches or a file its
project rule watches.

### How long the list gets

**Nothing in Orkestrator adds the full suite.** It is on the list only when one
of these asks for it:

| Who asks | How it gets on the list |
| --- | --- |
| The project's instructions: `AGENTS.md`, `CLAUDE.md` or a guide they point to | Build, Fix or Prepare lists it and copies the sentence into `fullSuiteRequest`. The scan looks the sentence up, a condition in it is compared with the changed files, and the result shows it with its file |
| The ticket | Its Checks section names the command, or asks for the full suite in plain words without a condition |
| The project's rules file | A `suites` rule with that command |

The project's instructions win over Orkestrator's wish for a small list, and the
agents are told so in one rule for builds and reviews (`TEST_LIST_RULES`). A
sentence that only says which command runs the full suite asks for nothing.

Instructions often ask for the full suite for some changes only. A quote is
therefore checked against the change before it counts (`suite-request.ts`):

- The scan returns the paragraph, table row or list item around the quote, a list
  item with the line that introduces its list. The whole sentence is judged, so a
  step cannot leave the condition out.
- A sentence without a condition, or about every pull request, counts. "For
  scheduler changes", "if you touch `src/scheduler`" and the like count when a
  changed file's path has those words or lies there. Documentation, a language and
  changed dependencies are recognised as well. "Except" and "unless" work the
  other way round.
- A condition that paths cannot show, such as "for risky changes", does not count.
  Neither does a sentence about nightly runs or releases, or one that says no.
- When no quoted sentence counts, the full suite comes off the list and the result
  shows the sentence. A project that can only run everything keeps it. A `suites`
  rule or the ticket still adds it, and a rule is the way to state an exact
  condition. A heading above the sentence is not read.

A hand-over that names the full suite with `fullSuiteRequest: null` is sent back
(`namesFullSuite`), except in a project that can only run everything. A quoted
sentence the scan does not find is judged by its own words. When it counts, the
suite runs and the result says that the sentence was not found.

What an agent, the ticket or the project's rules ask for is never cut. The tests
Orkestrator finds are limited (`selection.ts`), nearest first:

| Reason | Limit |
| --- | --- |
| Uses one changed file, or names a changed script | 25 for each file or script |
| Reaches a changed file through one other file in its folder ([nearby](#nearby-tests)) | The places that file's direct tests leave free of its 25, 50 together |
| Uses a changed dependency | 25 for each package, 100 together |
| Sample for changed test setup | 3 for each package, 100 together |
| Rust packages that use a changed dependency or setting | 20 together; the others are named |
| Rust packages the change edits | None |
| Changed by the branch, names a changed file's path, or searches its folder | None |

Nearest means a test named after the file first, then by how many folders lie
between the two; between equals the test that uses the fewest other files wins.
For a nearby test the file between counts as well as
the changed one, and where the 50 places are not enough each changed file's
nearest go first. Where a limit leaves tests out, the result says how many
were left to a full run. Orkestrator's own finds stop where the list holds 1,500
test files. Those asked for by name, also as a folder, and those with a result
stay up to 6,000 (`CHANGE_TEST_LIMITS`); what is past that did not run and is a
[gap](#test-gaps). A test a project rule asks for counts as asked for, also when
Orkestrator found it as well.

Each list records how its tests came onto it (`notes`, "Where the tests came
from") and what it does not cover (`notCovered`): browser tests, files whose
tests were not found, tests the project's rules say cannot run here, a scan that
ran out of time. When the number of tests in the whole project cannot be counted,
the result says that it is unknown. Documentation-only changes run the project's
documentation checks and every test and check the ticket or an agent asked for.
Orkestrator adds no code test of its own, but a file that failed inside a
requested suite stays until it passes.

Measured on 2026-12-26 with the 16 pull requests merged before this change
(#3026 to #3041), each checked with an empty handed-over list, so only what
Orkestrator adds is counted. "Before" is the check without these limits, on the
same commits. The code review of this change then altered how several kinds of
file are matched, and the counts were not taken again:

| Pull request | Changed files | Test files before | Test files now | Whole project |
| --- | --- | --- | --- | --- |
| #3041 | 100 | 432 + `mise run test` | 262 | 5,256 |
| #3040 | 10 | 69 | 57 | 5,256 |
| #3039, a release | 17 | 26 + `mise run test` | 48 | 5,250 |
| #3038 | 121 | 919 + `mise run test` | 249 | 5,250 |
| #3037 | 24 | 130 | 89 | 5,242 |
| #3036, a release | 27 | 26 + `mise run test` | 48 | 5,240 |
| #3035 | 39 | 400 | 165 | 5,240 |
| #3034 | 36 | 241 | 123 | 5,239 |
| #3033 | 9 | 19 | 34 | 5,240 |
| #3032 | 16 | 19 | 36 | 5,239 |
| #3031, documentation | 2 | 0 | 0 | 5,238 |
| #3030 | 42 | 308 + `mise run test` | 183 | 5,232 |
| #3029 | 24 | 14 | 55 | 5,231 |
| #3028 | 131 | 722 | 353 | 5,238 |
| #3027 | 55 | 969 + `mise run test` | 257 | 5,230 |
| #3026 | 168 | 699 + `mise run test` | 441 | 5,226 |

A scan took a median of 8.3 seconds (7.7 before) with four running at once on a
busy machine. These tests failed on GitHub for those pull requests or on `main`
after them:

| Test | Before | Now |
| --- | --- | --- |
| #3037 `tests/unit/dark-mode-theme.test.ts` | Missed | Listed |
| #3028 `apps/web/src/startup-closure.test.ts` | Missed | Listed |
| #3028 `packages/cli/tests/client-imports.test.ts` | Missed | Listed, by a project rule written after this comparison found it missing |
| #3026 `tests/unit/merge-drivers/contract-manifest-merge.test.ts` | Listed | Listed |
| #3033 `EnvironmentRebuildSection.events.test.tsx` and #3034 `DockerSettings.test.tsx`, both registered flakes | Missed | Missed |
| `main` after #3033: `apps/backend/src/core/path-safety.test.ts`, which uses nothing that pull request changed | Missed | Missed |

Nearby tests were measured on 2026-12-28 with the 20 commits merged before them
(#3038 to #3057), again with an empty handed-over list. Time is one worker's,
added up: the average per file of a full CI run, taken apart for the backend and
the other packages and for files that wait for a quiet machine. It is an
estimate, not a run of these lists, and `test:files` runs four files at once.
The code review of this change then altered which tests take a place, left
shared files out and followed deleted ones, and the counts were not taken again:

| Pull request | Changed files | Test files before | Test files now | Left out by a limit | Time before | Time now |
| --- | --- | --- | --- | --- | --- | --- |
| #3057 | 29 | 13 | 13 | 0 | 11 s | 11 s |
| #3056 | 86 | 267 | 316 | 35 | 352 s | 401 s |
| #3055, a release | 27 | 52 | 52 | 0 | 105 s | 105 s |
| #3053 | 40 | 122 | 168 | 32 | 167 s | 219 s |
| #3054 | 97 | 173 | 178 | 0 | 366 s | 370 s |
| #3052 | 24 | 110 | 110 | 0 | 261 s | 261 s |
| #3049 | 20 | 47 | 51 | 1 | 86 s | 89 s |
| #3051 | 92 | 391 | 440 | 101 | 506 s | 547 s |
| #3050 | 78 | 217 | 267 | 90 | 265 s | 303 s |
| #3048 | 62 | 71 | 79 | 0 | 156 s | 160 s |
| #3045 | 63 | 203 | 238 | 21 | 236 s | 268 s |
| #3046 | 55 | 194 | 215 | 0 | 283 s | 297 s |
| #3043 | 19 | 51 | 51 | 0 | 210 s | 210 s |
| #3044 | 106 | 345 | 395 | 88 | 445 s | 494 s |
| #3047 | 45 | 189 | 192 | 6 | 359 s | 362 s |
| #3042 | 13 | 16 | 16 | 0 | 59 s | 59 s |
| #3040 | 10 | 60 | 64 | 5 | 115 s | 117 s |
| #3041 | 100 | 259 | 284 | 4 | 308 s | 339 s |
| #3039, a release | 17 | 52 | 52 | 0 | 122 s | 122 s |
| #3038 | 121 | 251 | 301 | 87 | 370 s | 409 s |
| Together | | 3,083 | 3,482 | | 4,781 s | 5,142 s |

That is 13% more files and 8% more time, at most 52 seconds of one worker for a
commit. The change that showed the gap went from 175 to 221 files, and both tests
it had broken are among them. Without the limit of 50 the largest commit would
have added 82.

### Project rules

`.orkestrator-change-tests.json` at the repository root. Every part is
optional, and a project without the file uses what its agents hand over. A file
that cannot be read is reported in the notes.

| Key | Meaning |
| --- | --- |
| `runners[]` | `files` globs and the `command` that runs them, with `{files}`; the first match wins. `command: null` with a `reason` for tests that cannot run here. `testsCommand` and `listCommand` let it run [only some tests of a file](#a-rule-that-runs-some-tests-of-a-file) |
| `checks[]` | Format, lint and type checks, run once per code state, beside those the agents hand over |
| `documentation` | `files` globs that count as documentation and the `checks` they need |
| `tests[]` | `when` globs, the test `files` to add when a changed file matches, and a `reason`. For tests that no import connects to the files they check. Both lists need an entry: a rule without `when` would watch nothing, so the file is refused. A test named here follows its rules alone and is not added for searching a folder |
| `suites[]` | `when` globs and the `command` to add when a changed file matches |
| `wrappers[]` | Commands that run another one and change nothing about it, such as a logger, as `log-it --name {word} -- {command}`. A suite inside one is [the same suite](#one-suite-in-two-forms) |
| `timeLimits[]` | A `command` as it is listed, or a runner's command with its `{files}`, and how many `minutes` it may run: 1 to 720. For a suite that is [too long for the default](#a-command-that-is-too-long) |
| `machine` | The programs and libraries the project's work needs, [by name](#what-a-machine-must-have) |
| `fullSuite` | The whole suite's `command`, the test files a run of it `covers`, and those it leaves out (`except`) |

Suites with an `onDemand.when` rule in `.orkestrator-test-scheduler.json`
apply too. A suite the ticket or an agent names runs whatever they say. The
rules are a separate file because a validation worker ignores a scheduler file
over 16 KiB. The branch's own copy is used, and the list says
when the change edits it; an edit cannot waive the change's own tests
([What a result settles](#what-a-result-settles)) or declare a wrapper for them. This repository's rules are described in the
[testing guide](../development/testing-guide.md#change-test-rules).

#### A rule that runs some tests of a file

Orkestrator can run [a part of a file](#a-part-of-a-test-file) by itself with the runners
that have an [adapter](#continuing-a-file-that-was-stopped). For any other one, whatever
its language, a `runners` entry says how:

```json
{
  "runners": [
    {
      "files": ["spec/**/*.js"],
      "command": "node --test --test-reporter=junit --test-reporter-destination=\"$ORKESTRATOR_TEST_REPORT_DIR/node.xml\" {files}",
      "testsCommand": "scripts/run-named {files} -- {tests}",
      "listCommand": "scripts/list-tests {files}"
    }
  ]
}
```

- `testsCommand` holds `{files}`, and `{tests}` once as a word of its own. Each full test
  name takes its place as one argument, and no shell reads what is in it. A runner that
  takes one pattern gets it from a small script.
- `listCommand` holds `{files}`. It lists the tests and runs none.
- Both are needed. They are keys of their own, because an older version would hand
  `{tests}` to the runner as it stands. `command` still runs whole files, and is all an
  older version reads.

**What the listing command prints.** One full test name on each line of its standard
output, and nothing else there; blank lines and spaces around a name do not count. A
runner that prints more writes the lines to the file in `$ORKESTRATOR_TEST_LIST_FILE`
instead. It exits with 0. Another exit code, no name, the same name twice or a name of
more than 500 characters makes the list uncertain, and the whole file runs. A section
stands in front of the name with one of ` > `, `::`, `#`, `/`, `:` or `.` between them.

**What the run has to give.** A result for each test: a JUnit report in
`$ORKESTRATOR_TEST_REPORT_DIR`, or the output of a runner Orkestrator
[reads](#what-the-results-say). The names have to be the listed ones. How groups are joined
may differ, and they may stand in `classname`. A report that leaves the groups out, as
Node's own does, needs a list without them. A report may also put the file or a class in
front, so a listed `orders > keeps` reads like a `keeps` outside it: asking for that
`keeps` runs the whole file. Nothing else may have run: a step of a test that the report
names as a test of its own counts as another one. A test the runner skipped gives no result
here, because a filter often reports what it left out in the same way.

#### What a machine must have

`machine` in the rules file says what a machine needs besides the
[general list](command-nodes.md#what-a-machine-can-run-and-what-keeps-it-busy):

```json
{
  "machine": {
    "needs": ["ffmpeg", "libvips.so.42"],
    "checks": [{ "when": ["test:desktop"], "needs": ["electron libraries", "display"] }]
  }
}
```

- `needs`: up to 32 names a coordinator sees looked up whenever it reads a
  machine.
- `checks[]`: what a check needs when its text in the ticket holds one of `when`,
  in any case. Such a name may also be one of the general list. A build that
  starts on a machine without it says so in its answer.

One read of a machine looks up at most 32 names, those of `needs` first. More in
all are reported to the coordinator, and a build's answer lists them as unknown.
Names of the general list do not count towards it.

A name is the plain file name of a program or a library. It is looked up and
never run. The default branch of the command node's own checkout counts, without
a fetch, so a branch cannot change it for itself. A mistake in this part, or a file
that Git could not read, is told to the coordinator (`projectNeedsProblem`) and
leaves the other rules as they are.

## Running it

The plan runs on the environment's validation worker, the one review
preparation uses ([validation commands](review-preparation.md#validation-commands)).
It queues for the machine ([below](#when-the-machine-is-full)), keeps waiting out
of each command's time limit and goes on through a backend restart. A worker that
is gone or does not answer any more is replaced by itself
([below](#a-test-runner-that-hangs-or-is-gone)).

- **A cut-off run continues.** Finished commands keep their results. The next
  run holds only what has none, and of a file that was stopped partway only the
  tests without a result where that is certain
  ([below](#continuing-a-file-that-was-stopped)). A suite that has none runs again
  as one, not beside the files it covers. After three runs at one commit without a result
  the entry stays unfinished and is settled as in
  [What happens after a run](#what-happens-after-a-run).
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

### Changed packages

An environment installs its packages once, when it is created. A pipeline's
branch can take in commits later, through a merge, a rebase or a resolved
conflict, and those can change what has to be installed. The worker therefore
checks before a run's first command (`review/package-install.ts`):

- **What counts.** A package manifest, a lock file or a package patch of any
  common package manager differs from the last install, and a commit from outside
  the branch changed it. A patch outside a `patches/` folder counts when a
  manifest names it. The branch's own package changes do not count: the agent that
  makes them installs them. Git's history answers this (merges, and the rebases,
  fast-forwards and resets in the checkout's reflog, for when the target's tracking
  ref is old), so a run without such a commit starts no install.
- **What runs.** The project's own setup commands, as at creation: `setupLocal` in
  the user's login shell, or the `setupContainer` steps. No package manager is
  known by name. Without setup commands nothing runs. A local environment's
  commands share one shell. Each container step gets its own, which starts in the
  workspace, as `docker/workspace-setup.sh` does it. `aptPackages` and the root
  steps of a container do not run again.
- **Approval stays as it was.** A local environment's commands run only when they
  are [trusted on this machine](setup-approval.md). Nobody is asked: commands
  without trust do not run, and the tests are reported as below. An agent that
  resolves conflicts is told never to run them itself: it installs only with a
  command the repository's instructions name.
- **When it fails** no test runs. Each entry says that the packages could not be
  installed, the number of the setup command that failed and where its output is
  (`package-install.txt` beside the run's results). The command itself is not
  shown, because it may hold a token. The number reaches the worker through the
  login shell's standard input, a file without a name: the bash 3.2 of macOS closes
  descriptors 3 to 19 when it starts as an interactive login shell. The commands
  themselves read an empty input. Before each command the shell adds a line with a
  random identifier of this install and the command's number, and the last such line
  counts. Anything else there, such as what an exit trap printed, is ignored. When
  that line cannot be written, for example on a full disk, the setup ends before
  that command with exit code 97 and the report names no command. Setup commands in `orkestrator-ai.json` that
  cannot be read count as a failure too. That is a problem of the
  machine: it is tried once more and is then a [gap](#test-gaps), without a Fix.
- **The checkout is put back as it was.** Every file Git does not ignore, and what
  is staged, is read into Git's object store before the install and restored after
  it, whether it succeeded or not. That covers files that already had uncommitted
  changes, and new files are removed. What an install is for therefore has to be
  ignored by Git, as `node_modules` is. A submodule stays where the install moved it.
- **Nothing is lost by that.** Git cannot tell an install's change from one a person
  saved meanwhile. What the files held is therefore first kept under
  `refs/orkestrator/package-install/` (the newest 50), in the form of a stash. When
  more than lock files was put back, the run's limitations name the files and the ref.
- **A cleanup that fails is a failed install.** The result is read again before the
  install counts. When the branch moved to another commit meanwhile, nothing is put
  back and the tests do not run.

The commit of the last install is kept in the checkout's own Git folder, so each
environment answers for itself, on whatever machine it runs. Until there is one,
the commit the environment was created from counts. From an install's start until it
succeeds the record says `unknown`, so a half-finished install is always repeated.
The state before it is kept under `refs/worktree/orkestrator/` until the cleanup is
done: when the worker is killed in between, the next run on the same commit puts the
checkout back first. On a later commit it cannot tell the leftovers from new work and
leaves them. An install has 30 minutes
(`ORKESTRATOR_PACKAGE_INSTALL_TIMEOUT_MS`) and holds no place in the machine's test
queue. It happens only in a build pipeline's own environment, in both test orders.
[Long checks](pipeline-long-checks.md) never install, because an agent is at work
beside them, and neither does a Multi Review of any other environment.

### A test runner that hangs or is gone

A worker writes a sign of life twice a second. When it stops doing so, the step
recovers without anyone acting:

| What happened | When it counts as lost |
| --- | --- |
| Its process has ended, as after a restart of the machine | 30 seconds after its last sign of life |
| Its process is there but does nothing, for example because it is frozen | **2 minutes** after its last sign of life (`REVIEW_VALIDATION_WORKER_SILENT_MS`), and only when two looks found the same one: after the machine slept, every worker looks silent for a moment |
| A person stops the run or a command of it, or pauses or restarts the step | Once it wrote nothing for 10 seconds after it was told to stop |

Two minutes are far more than a live worker needs. Its longest own steps, such as
a Git check or a wait for the queue's lock, are bounded to seconds, and it is not
slowed down with the commands it runs. A much shorter time would replace workers
on a very busy machine.

**Until then** the step says "Runner does not answer" and since when, on its label,
in its panel and in the merge check's reason (`lost.since`, `changeTestHoldWords`).

**Then the old worker is ended, and a new run starts.** What had not started keeps
its place on the list without a used try. A command that was running gets one more
try. A command never runs twice at the same time in one workspace, because every
one of these has to hold before a new run starts:

1. **A mark comes first.** The file `fenced` in the run's folder tells the old
   worker, and each command it started, that their work was given away. The worker
   looks for it before it starts or records anything, and once more right before a
   record takes effect. Each command's shell looks before the command begins, and
   the shell's watchdog every second while it runs. So one that wakes later ends
   itself and changes nothing. The mark is also left where the worker had already
   ended, for commands that outlived it.
2. **Only a proven worker is signalled.** A worker writes down its own process id,
   its start time (on Linux also the boot) and the process groups of its commands.
   That record lies in a private folder of the user's temporary directory
   (`validation-worker-record.ts`) and not in the workspace, where a branch under
   test could write another process into it. The process must match it. It is held
   first (`SIGSTOP`) and looked at again, then everything it started is held, until
   a look finds nothing new. What was found is added to the record, and only then
   is all of it killed (`endSilentWorker`).
3. **It is confirmed that nothing is left**, also of what was only in the record.
   A list of processes that could not be read counts as "something is left". Until
   then nothing starts.
4. **Its places in the machine's queue are given back** (`releaseWorker`), so that
   the new run does not wait behind the old one's commands.

Without such a record, as with a worker of an older version or after the
temporary directory was cleaned, no process gets a signal. The mark ends the
commands of a worker that knows it, and the run is given up once no process is
left under it. Otherwise the step goes on waiting.

While it is not certain that nothing still runs, the step keeps its run and starts
nothing. It asks again after 30 seconds, then ever later, up to 10 minutes, also
when ending the old worker failed. When the old worker's process turns out to have
ended meanwhile, it asks at once. The reason shown is the one that was seen first: a
process that had ended is not reported as one that hung.

**Restart tests**, **Pause** and **Stop** work on a worker that hangs: they take
about 10 seconds longer. A run that waits for the workspace ends a hanging worker
of an earlier run by the same rules, after the same 2 minutes.

### When the environment does not answer

The step starts, reads and stops a run with a short command beside it. On a machine
under full load that command can time out or fail while the tests carry on, so a
request without an answer says nothing about them. It is made again
(`review/validation-status.ts`). The same holds for a review or build that runs its
tests before the reviewers, for the merge check and for graph validation.

- **Pauses** grow from 5 seconds to a minute. The count is saved with the run
  (`ReviewValidationRun.unread`), so it goes on after a restart of Orkestrator.
- **The limit** is 30 requests in a row, about half an hour. Requests are counted
  and not time, because the clock also runs while the machine sleeps.
- **At the limit** a Multi Review or a build pauses and says what could not be read.
  Nobody stops its tests. **Resume** goes on with the same run, so neither finished
  reviewers nor tests are repeated. A coordinator that follows it is told, can
  resume it itself (`resume_multi_review`, `resume_build_pipeline`), and is told
  again when it pauses once more after a Resume. A merge check holds the merge and
  tries again by itself. A graph node fails, where a retry joins the same run. When
  that ends a Multi Review on the graph engine, the review pauses like any other, and
  its **Resume** restarts the node (`review/graph-unread.ts`).
- **What was read before is old.** While a request has no answer, nothing is decided
  on the run's last known state. A run is not ended early
  [beside a failure](#when-the-machine-is-full) until its status was read again.
- **Every request may be repeated.** Each names the run by its id. A start claims
  the run by creating its state file, which works once: a second start whose first
  answer was lost finds that file and only reads it.
- **What proves that the run is over ends the step at once**, with its own reason:
  the environment is deleted, being deleted or stopped, its container or worktree
  is gone, the state is missing or belongs to another run, or the worker's process
  has ended and the [recovery above](#a-test-runner-that-hangs-or-is-gone) does not
  apply, as before the reviewers.

### When the machine is full

All pipelines and reviews of a machine share one
[test queue](../development/testing-guide.md#host-capacity-queue). A command
starts when its slots and memory fit. On a busy machine it may wait for hours,
and **waiting is never a result**: the entry stays `pending`, uses up no try and
is no [gap](#test-gaps). Nobody has to press **Run now**, though that button and
**Stop** keep working.

| What happens | When |
| --- | --- |
| Free slots go to the waiting project, then the waiting pipeline, that holds the fewest | Always |
| While one of them waits, a project or pipeline may not start more than its equal share | After the other has waited 2 minutes |
| A running command gives back slots it does not use, down to the busiest of its last five minutes and a quarter more. It gets them back when it needs them and they are free | After it ran for 5 minutes. Others start in them only while the machine really has processors and memory free |
| The longest waiting command starts by itself with its smallest size, whatever is reserved | After 10 minutes, once the machine really has room |
| A run that ended before a listed test could start is followed by a new one | At once, then after 30 seconds, 1 and 2 minutes (`startAfter`) |
| The step ends as **not completed** | After 12 hours without room for a listed test, or after 5 runs in a row that ended before it could start |
| A step that ended so queues its tests again by itself | 10 minutes later |

- **"Really has room"** is measured, not reserved: with the new command the
  processors would be at most 80% busy, or they are at most 20% busy now, and a
  tenth of the memory stays free after what the command needs at its smallest
  size. A quarter of the workers is taken to need a quarter of the memory; a
  runner's own group whose workers cannot be reduced needs all of it. Such starts
  come one at a time, at least a minute apart, and hold at most a quarter of the
  processors' number in commands at once. The minute also counts after the command
  that started has ended. The command is told the size it got, so it does not use
  more workers than it was started with.
- **Slots given back** are lent up to the processors that are not busy, counting
  what started within the last minute as busy, if the memory fits. While other
  programs fill the machine, or its load cannot be read, they count as taken.
- **A pipeline with nothing running** may get one such start with less room: up
  to a load of 125% of the processors, if the memory fits. Above that nothing
  starts by itself.
- **A lock is never taken.** A command that waits for something another one uses
  alone, such as a fixed port, waits for that and not for slots.
- **Reservations are learned** from commands that passed or failed, and also from
  those that reached their time limit or were stopped. A command that is queued
  again reserves what it used before. A runner that queues its own groups does
  the same for each group where
  [adaptive reservation](../development/testing-guide.md#learned-group-cpu-and-adaptive-reservation)
  is on.
- **A full queue is a wait too**, for a command and for the groups of a runner
  that queues them itself. Nothing is dropped for lack of a place.
- **So is a busy queue**, whose file another process is writing to, also while it
  is only being opened. The command asks again a second later. Only a queue nobody
  could write to for 10 minutes is broken: the command then ends with an error
  that says so. That is no result of the test either.
- **A branch with an older runner** gives up waiting after at most 2 hours, and
  does not wait at all for a full queue, both with exit code 75. Its report then
  shows a group that ended with exactly that message and nothing else, and the
  entry stays queued with the time it really waited. A full or busy queue counts
  as a run that could not start. Any other exit 75 keeps its meaning.
- **A failure goes to Fix while others wait.** Once a test has failed and
  everything left in the run has waited for the machine for a minute
  (`FAILURE_WAIT_MS`), the run ends and Fix starts on the failure. It does not
  matter whether this run or an earlier one of the step found the failure. A run
  that did not hear that it should end is told again after a pause. What waited
  goes back in the queue and runs against the repaired code. It keeps its hours
  through the repair, a suite that had already run a part included
  (`resumeCapacityWait`), because the 12 hours are for all of its waiting. A person
  who starts the tests again starts them afresh. Nothing but Fix, or a stop for the
  failure itself, can follow: the build reaches Verify only once the others ran.
- **The same holds for the groups inside one command**, but only where a Fix is
  about to look at its failure (`endsForFailure` in the plan). Everywhere else the
  other groups would never run, so the command goes on waiting for them: in a merge
  check, for a failure the target branch has too, and once Fix has had its look. A
  suite that was cut short and whose failure Fix left alone therefore runs once
  more in full.
- **A merge check runs the failure again alone meanwhile.** That run holds nothing
  else, and what waits neither delays nor ends it. If its runner is lost or the
  machine has no room for it, the check keeps waiting for it instead of judging it.
  The others go on afterwards, and the check passes only once they ran.
- **A group that failed is a failure**, also when another group of the same
  command never got room. The command counts as failed with its output. Files it
  named no result for stay queued, and a suite with such a failure is not
  replaced by its failed files, since they are not all of it.
- **A group that reached its time limit is named too**, beside one that got no room
  and one that failed. Such a command has no result, but it did not merely wait
  for room.
- **Whether a test started decides**, not what the error says. The worker records
  a start time once a command's process is there. Without one the entry stays
  queued, whatever went wrong, unless a person stopped it, the commit moved or the
  command itself cannot run, such as one in a folder that does not exist.
- **A restart of the app loses nothing.** The queue is the worker's, which does
  not depend on the app. An entry starts once: the queue hands each place to one
  worker. How the app is restarted can matter: where a service manager ends
  everything the app started, and when the machine itself restarts, the worker is
  lost as well.
- **A lost worker costs a waiting entry no try.** The next run queues what had not
  started, so it never becomes a gap for that reason. After 5 such runs in a row,
  or with a broken queue in each of them, the step ends as not completed. A
  command that was running when its worker was lost, or that waited for its next
  group after one had run, gets one more try, as after
  any other [problem of the machine](#test-gaps).
- **The reason is the last one.** When the 12 hours are over and the last run ended
  because its worker was lost, the step names the lost worker, however long the
  tests had waited for room before. Time behind the run's own other commands is no
  wait for the machine and is not counted (`capacityWaitMs`).
- **An older version of the app that shares the queue** does not know these rules:
  it may start more waiting commands at once than they allow, until it is updated.

**Not completed.** The list keeps `capacityStop` with the reason, the `cause`
(`no-room`, `runner-lost`, `queue-broken` or `not-started`) and the time of
the next try. Every short label, the merge check's reason and the Multi Review's
step text take their words from the cause (`changeTestHoldWords`); a record
without one was stopped for lack of room. The build stays in its Test step and does not reach Verify; no pull
request opens or is marked ready. In a Multi Review the step stays current. A
[merge check](#before-an-automatic-merge) holds the merge with the reason.
**Pause**, **Resume** and **Restart tests** work meanwhile. The older
`before-review` order has no such stop: its full validation is prepared by the
review and not kept in a test list, so a command without room there stays
incomplete evidence, as in every version. It does wait the same way before that. Only when a person
merged the pull request already does a waiting test become a gap, so that the
result names it.

**Shown.** Each waiting command says what it waits for, which pipelines or
environments hold the slots, how many and since when, and when it starts by
itself (`queueWait`, worded in `queue-wait-text.ts`). A holder without a name, such
as a direct run of an older version, appears as its worktree's digest.

`test-selection/capacity.ts` holds the step's limits and
`packages/protocol/src/node/host-test-scheduler.ts` those of the queue.

### Continuing a file that was stopped

A test file can hold hundreds of tests and run for a long time. When its command is
stopped (a time limit, a cancel, a lost runner, a problem of the machine), the tests
that finished are kept and the next run holds only the others. An agent or a project
does nothing for it.

1. **Keeping.** After the stop, `partial-runs.ts` keeps the names of the tests of each
   unfinished file that passed or skipped themselves (`partial` on the list's record).
   A file with a failing test keeps none: the failure counts at once. pytest gives a
   test's result before it cleans up after it, so the newest test of each of its
   processes is not kept (`cleanupOpen`).
2. **Listing.** Before the next run the runner is asked which tests the file holds
   (`list_change_tests`, `list-tests.ts`). It loads the files and runs no test.
3. **Running.** One command of its own runs the tests that are in the list and have no
   result, by name.
4. **Joining.** The file passes once every test of the list has a result. Every test
   that was asked for has to appear in the results, as one of this file: an exit code of
   0 says nothing, because most runners pass over a name they do not have, and a test may
   run another file with the same names. Those that do not appear stay open and the entry
   names them.

What a runner does in its own way is in one adapter for each (`test-runners.ts`), and
nowhere else:

| Runner | Lists with | Runs some with | Tried for real |
| --- | --- | --- | --- |
| Bun | A filter that matches no test, and its JUnit report | `-t` with one pattern of whole names | 1.5.0 |
| `cargo test` | `-- --list` | `-- --exact` and the names. Documentation examples cannot be named, so all of them run with `--doc` | 1.100.1 |
| unittest | Its own loader, in a short program | The names | Python 3.13 |
| pytest | `--collect-only -q` | The names | 9.2, for [a part](#a-part-of-a-test-file). Going on after a stop: no, from its documentation |
| Vitest, with the `verbose` reporter | `vitest list --json` | `-t` with one pattern | 5.1, for a part. Going on after a stop: no, from its documentation |

unittest and pytest get `-v`, without which they print no names. A file runs as a whole
again, as before, when:

- its command is not one of these, for example a script of the project
  (`mise run test:files -- {files}`), a command with a filter or one that hides passed
  tests, or Cargo with words a step or a rule wrote. A suite or any other command that
  names no files is never continued either;
- the list is not certain: it could not be read, two tests have one name, or a test that
  finished is not in it, as with names made up at run time;
- the list is another one than before the last continued run (`listed`). A test that gave
  no result then may be the one that is gone;
- the commit, the command, or what is installed and set up changed since
  (`environment-state.ts`: edits and new files that are not committed, installed packages,
  ignored `.env` and lock files, ignored settings of a runner beside a manifest). A run
  that leaves new files behind which Git does not ignore changes it too, except for the
  caches of Python. That is looked at before the first run, before the continued
  one and after it. An install that the stopped run did itself counts as such a change;
- it is not the first unfinished file of a runner that takes one after the other, but has
  finished tests: the one before it may have run it;
- it holds more than 5,000 tests, or their names more than 96 KB. 30 files and 400 KB are
  kept together, with the names that are asked for while it goes on;
- **a continued run fails.** The tests may need what an earlier one leaves behind. The
  failure does not count: the whole file runs once, whatever its tries say, and that
  result counts;
- a continued run passes and gives none of the missing tests a result.

A continued run in which every test skipped itself is no failure, although the worker
fails a command that ran no test.

A continued run that finished more tests counts as progress and not as one of the tries,
up to 5 such runs at one commit (`MAX_CONTINUED_RUNS`). After that, or after two runs
that reached the limit without progress, the entry stays unfinished
([below](#a-command-that-is-too-long)). **Retry** goes on from the kept tests with new
tries; **Restart tests**, a repair and a new commit start the file again. After a repair
a failing file always runs as a whole.

The entry of a file that passed this way reads "Continued: 325 of 752 tests ran in a
second run.", and the counts hold all 752. They are those of the tests that were asked
for (`ran`) and kept: Vitest's own totals also hold what the filter left out, as skipped.
While it runs, the entry does not name its
command, so a version from before this reads it as waiting and not as passed.

### A part of a test file

A step that hands over a list may ask for a few tests of a file, or for one module, class
or describe block of it. It is meant for a large file of which the change clearly affects
only those tests; a whole file is the normal choice. `test-parts.ts` does this, with the
adapters above or the project's [rule](#a-rule-that-runs-some-tests-of-a-file).

Names are compared in full. The groups count, joined as the runner does it
(`orders > keeps`, `orders::tests::keeps`, `Orders.test_keeps`), and the file or module
may stand in front. Before the run the file's tests are listed, and each name or section
has to be there exactly once. Sections of one name directly after another are one section
in Bun's report and in Vitest's list, and run together.

With Cargo the list is that of the package, and only names say which file a test is from:
a module's own tests, and those in a `tests` module in it, when they are in the program
the file belongs to. Any other module in it could be a file of its own, so a part that
names one runs the whole file.

**All of the file runs instead**, and the entry says why (`part.whole`), when:

- a step, a rule, the ticket or Orkestrator asks for the file as well, or a listed command
  runs all of it. Two parts of one file are joined. Orkestrator asks for every test it
  [finds](#how-tests-are-found) and for each edited Cargo package, so a part mostly helps
  with a file that it does not find by itself;
- the change edits the file, or what its tests share: a helper, a `conftest.py`, a preload
  or a setting (`parts` of the scan, `sharedChange` in `scanner.ts`). A file that only tests
  load is a helper whatever its name is. In a language that is not traced, a changed file
  that looks like shared test code is enough. Markdown and other prose counts when a test
  loads it or it lies in a folder of fixtures or tests; documentation does not;
- the list cannot be read, or a name or a section is missing from it or there twice;
- the list has another test that the runner's filter or its report cannot tell from one
  that is asked for (`mistakenFor`), such as `orders > keeps` and `orders keeps` in Vitest;
- the runner has neither an adapter nor a rule, or its command has a filter or hides passed
  tests;
- the part holds every test, or more than can be asked for by name (200 for one entry,
  2,000 for a list; a section may hold more, within the limits above);
- the code changed after the first run, as in a repair, and the change could reach it;
- **the part failed, or not every test of it gave a result.** That does not count yet. The
  whole file runs once, whatever its tries say, and its result counts. The entry names the
  tests that gave none;
- **other tests of the file ran as well**, as when a runner does not heed the names. Cargo
  runs a name in each program of the package that has it, which is no reason.

It never becomes a part again after that. A part that was stopped runs again from its start.
One in which every test skipped itself is `skipped`, and runs again when a step asks for
more of its tests or for the whole file.

**The pass of a part is no pass of the file.** Its entry has the status `unfinished` and
`part.passed`, and `isPassedPart` is the one place that reads it. So the step can end, and
the entry is no [gap](#test-gaps), but it counts nowhere as a passed file: not in the counts
or for the suite it belongs to, not for a later request for the whole file, and not for a
warning in an agent's notes. The result stays for a later check only while nothing the file
uses changed, and still as one of a part. A version from before this ignores `part`, shows
the file without a result and runs all of it.

Tried for real on 2 January 2027, with a made-up file of 750 tests that wait 10 ms each
(40 ms with Cargo, which runs several at once) and a part of 12. Times are those of the one
command; listing comes before the part.

| Runner | Lists in | The part | The whole file |
| --- | --- | --- | --- |
| Bun 1.5.0 | 0.1 s | 0.4 s | 7.6 s |
| Vitest 5.1 | 0.7 s | 1.0 s | 7.8 s |
| unittest, Python 3.14 | 0.2 s | 0.3 s | 7.9 s |
| pytest 9.2 | 0.6 s | 0.7 s | 9.4 s |
| `cargo test` 1.101, without building | 1.1 s | 0.2 s | 4.0 s |
| `node --test` 26.7, by a rule | 0.2 s | 0.5 s | 7.8 s |
| `deno test` 2.9, by a rule | 0.3 s | 1.5 s | 8.4 s |

### A command that is too long

A command that reaches its time limit runs once more at the same
commit, and not a third time, unless it [went on](#continuing-a-file-that-was-stopped)
and finished more tests. The entry reads "Too long for its time limit" with
how often, whether it was still making progress and how many tests had run. Then
it goes to Fix once and becomes a gap like any other entry without a result. The
project can give it a longer limit under `timeLimits` in its
[rules](#project-rules), or split it. A longer limit, another commit, **Restart
tests** and **Retry** let it run again.

A browser suite that stops itself just before its limit, so that it can say what
was still running, reached the limit as well. It exits 130, like an interrupted
command, so this counts only in the last minute, or the last fifth of a limit
under 5 minutes, and only when neither a person nor the app stopped it
(`review/validation-worker-ends.ts`).

### What happens after a run

| Result | Next |
| --- | --- |
| Everything passed, or fails on the target branch as well | Verify |
| A failure while others still wait for room | Fix after a minute, then Test with those that waited |
| The machine had no room, or something else kept it from starting | Stays queued. After 12 hours, or 5 such failures in a row, [not completed](#when-the-machine-is-full), and tried again by itself |
| A failure the change caused | Fix, then Test |
| A failure the evidence cannot place, no result, or no tests ran | Fix once, then a gap |
| Tests that only lack a program or library this machine really does not have | A gap |
| Any other problem on this machine, after one more try | A gap |
| A file that skipped itself, or a command of the ticket that cannot run | A gap |
| A command that failed beside a file that skipped itself, with no failure in its report or output | [That file and one that passed run alone](#what-a-result-settles), then their results decide what the other passes are worth |
| Only gaps are left | Verify, then the pull request |
| Fix committed nothing and a test the change broke still fails | Pause, naming it |
| The round limit is reached with such a test | The build fails, naming it |
| Either of these, and only format, lint, type or guard checks are left | Verify, then a pull request that is [not ready](#a-check-that-still-fails-after-the-last-round) |

The pause and the failure are the only ways a build stops at its tests until someone acts, and
both existed before the rules for required checks. A test goes through every kind of result
and holds the step to this (`build-pipeline/required-checks.test.ts`,
`review/test-step.test.ts`).

Verify's pass is refused by the backend, whatever the agent says, while a
required check is open or a test the change broke still fails. The same is
checked once more right before delivery (`returnToTests`): a build whose results
are open or belong to another commit goes back to Test, whichever way it got
there, a skipped Verify included. So does one whose conflict was resolved on an
open pull request: the new commit is tested and verified before the build
completes, and the pull request keeps its target branch. An automatic merge
waits for that build only while "Require checks to pass" is off; a person's
never does. When it merged with the commit the tests just ran on, the build completes
(`finishMergedPullRequest`), and what has no pass is recorded as a gap first, so
Notes and the coordinator still name it.

Verify judges results for the commit it reads. When the branch moved after the
tests ran, for example before a restarted Verify, the build goes back to Test,
which runs what the new commits affect and returns.

### A check that still fails after the last round

A format, lint, type or guard check the change broke goes to Fix with its error,
within the same limit of rounds as a test. When the limit is reached, or a Fix
committed nothing, the entry is marked `unrepaired` and the build goes on without
waiting for anybody. Its pull request opens and is not ready:

- The pull request begins with "Not ready to merge", which names the check and its
  error (`unrepairedCheckSection`). Notes, the Test step, build status and the
  coordinator's message say the same.
- The build's stored result for the pull request is `failed` with that reason, so
  no surface shows it as ready and the Auto-merge switch does not take it
  ([merge decisions](merge-decisions.md#a-check-the-build-left-failing)).
- Verify reads it under `stillFailing`. It neither calls it passed nor rejects the
  change for it alone.

The mark goes with the next result of the check. A new commit, **Restart tests** or
a conflict that is resolved runs it again. Tests have no such way out: one the
change broke still ends the build.

### Before an automatic merge

While **Require checks to pass** is off, these results also decide whether the
pull request merges by itself. A failure the change caused holds it, and so does
a commit the step did not test. A test gap does not. When the pull request got
such a commit that GitHub's checks did not
[all pass for](merge-decisions.md#when-githubs-checks-spare-a-run), a failure is still open, or the target branch changed something
the change uses, a merge check runs the affected entries again on a copy of the
list, through the same `advanceChangeTests` and rules. The finished step's own
record does not change. See [merge decisions](merge-decisions.md).

## Controls

- **Run now** beside a waiting command starts it at once, and **Stop** skips it.
  Stop also works while the test runner
  [does not answer](#a-test-runner-that-hangs-or-is-gone).
- **Pause** stops the run and keeps finished results. **Resume** runs the rest.
- **Restart tests** runs every entry again.
- **Restart from Fix, Review or Verify** keeps results; the next Test step
  decides which still apply. A new Build starts a new list. A Fix that was
  answering a rejection by Verify gets the same rejection again.
- **Retry** after a failure runs every entry that blocks again before Fix is
  asked about it, those without a result included, and asks for a missing list
  again.
- **Skip** is refused. A check that cannot pass becomes a [gap](#test-gaps) by
  itself, so nothing has to be let through. Skipping a Fix step goes on to Test.
- **Messages** are refused during the step, which has no agent to read them.
- **Rerunning one reviewer** works until Test has run. After that the sealed
  package holds test results and not what the reviewers read.

## Where it is shown

In a build, the pipeline view draws Test between Fix and Verify and names both repair
stages Fix ([build pipeline view](build-pipeline-view.md#a-build-that-tests-after-its-fixes)).
The step's panel leads with [how many tests ran](#what-the-results-say), then
names a [check the change still breaks](#a-check-that-still-fails-after-the-last-round)
under "Not ready to merge", then
lists the [gaps](#test-gaps) under "Tests need a look" with their reasons, then
every other entry with its own count, who added it, why, its result, its time
and any repeat, then how the tests were chosen and what was not covered. An entry of which
[a part](#a-part-of-a-test-file) ran reads "part passed" and "12 of 750 tests in objects",
or says why all of it runs. A step the
machine had [no room](#when-the-machine-is-full) for, or whose tests could not
start, says "Not completed" first, with the reason and the time of the next try. One
whose test runner hangs says that it does not answer and since when. The same
results and gaps open the build's Notes. Coordinators get them in build status,
completion messages and workflow summaries. The pull request has a "Tests need a
look" section that the backend words (`testGapSection`) and the PR step copies.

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
  them. A report of a throwaway project, whose working directory lies outside the
  environment's, is left out: a test that starts such a run on purpose to see it
  fail is not a failed test of the change.
- **Unknown is not zero.** "No tests ran" is only said when the runner said so or
  nothing had to run. Output without a count reads "Number of tests unknown", one
  that shows only part of it "At least …". No number is guessed. A record of an
  older version or machine has no counts and reads unknown. While a test still
  waits and only checks have ended, it reads "No test has a result yet".
- **Each test counts once.** A command that settled many entries is added once,
  and a file that ran again after a fix counts with its last result. One that
  [went on](#continuing-a-file-that-was-stopped) after a stop counts with the tests of
  both runs (`continued` on its entry). When an
  earlier result does not say what that file gave, or lists several paths that
  could be it, the total is unknown.
- **A part is not its file.** The tests of [a part](#a-part-of-a-test-file) that passed
  count, and its file does not: "1 test file ran only in part, which is no pass of the
  whole file." Agents get such files apart (`passedInPart`), with how many tests ran.
- **No tests ran is not a pass.** The Test node is grey, not green, and the step
  gives the reason: the one the agent gave, or that the chosen tests ran and
  found nothing. A note about how the list was made is a reason only when the
  list has no test. The reason has one source, `noTestsReason` in
  `test-results.ts`: what the check of the list recorded comes first. A listed
  command that ran none [does not pass](#what-a-result-settles) and reads "ran no tests";
  `ranWithoutTests` decides both, so the step and what is shown cannot disagree. An
  empty part beside a part without a count is unknown, not zero, except for
  `cargo`, pytest and unittest, which end every program with its totals.
- **A gap** is counted apart, never as passed: "2 without a pass need a look."
  The results are then amber, not green, on the Test node, in Notes, in the kept
  results and in the pull request.
- **What the machine stopped** has its own words, "stopped by a problem on this
  machine", until it is a gap. A suite from before these rules whose tests all
  skipped reads "ran no tests", which is amber beside other results and grey alone.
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
A failure whose cause is unclear, or any other gap, is no pass.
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
| PR | The automatic pull request opens once nothing the change caused fails at the commit being shipped. It lists the [gaps](#test-gaps) |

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

An Address Findings answer ends with a fenced `orkestrator-test-list` block,
which can hold `cannotRunHere` as well. A
missing or unreadable one never blocks: Orkestrator's own checked list covers
those changes and the result says so.

The transcript shows the block as one closed line, "Test list handed over: 5
tests, 4 checks", that opens into the entries with their reasons and can copy
the original text. The line never says that anything ran. A block that cannot
be read says so instead ([rich-transcripts.md](rich-transcripts.md#test-list-blocks)).
The block's name and how it is read are shared by the backend and the interface
(`packages/protocol/src/test-list-block.ts`).

### What happens after a run

| Result | Next |
| --- | --- |
| Everything passed, or only [gaps](#test-gaps) are left | Passed, naming the gaps. The automatic pull request opens if it was asked for |
| A failure the change caused, automatic fixes on | Address Findings in the same session, then what failed and what the repair affects |
| A failure the evidence cannot place, no result, or no tests ran | The same once with automatic fixes on, then a gap. A gap at once with them off |
| A failure the change caused, automatic fixes off | Blocked, naming the entries. The user can address them or run the tests again |
| A repair committed nothing, or three repairs were used, and such a failure remains | Blocked |
| Tests that only lack a program or library this machine really does not have | A gap, without Address Findings |
| Any other problem on this machine, after one more try | A gap, without Address Findings |
| The machine had no room, or something else kept it from starting | As in a build: stays queued, then [not completed](#when-the-machine-is-full) and tried again by itself |

- **The rules for [required checks](#required-checks), [the cause of a failed
  check](#why-a-check-failed) and [gaps](#test-gaps) are the same.** A check the
  change still breaks blocks the review, as a test does. A repair asked for gaps alone uses up none of the three. A review
  has no ticket, so none adds checks. There is no Verify: the backend's own
  judgement is the last one.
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
  and **Resume** use the preparation step's controls. A review also pauses by
  itself [when its environment does not answer](#when-the-environment-does-not-answer).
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
the counts, the gaps and any reason no pull request opened
(`coordinator/review-test-status.ts`).

## Decisions

**A step may name a part of a file, and every doubt runs the whole file.** Decided by the
user on 2 January 2027. Finding the parts a change affects is left for later.
- Whole files only: always right, but a change that needs ten of hundreds of tests runs
  them all.
- Trust the names and the exit code: simple, but most runners pass over a name they do not
  have, so a wrong name would pass.
- List first, compare every name, and never let a part count as its file (chosen). It costs
  one listing, and one more whole run when a part fails.

**The pass of a part is `unfinished` with a field of its own.**
- A new status: clearer to read, but a version that does not know it refuses the whole
  record.
- `passed` with a note: an older version would take it for a pass of the file.
- `unfinished` with `part.passed` (chosen): an older version runs the file again.

**A stopped file goes on with the tests that have no result.** Decided by the user.
- Run the whole file again: always right, but a file longer than its limit never ends,
  and each stop costs all of its time.
- Split the file into fixed parts beforehand: needs a rule or an agent in every project.
- Go on by name (chosen): needs a list the runner gives, an adapter for each runner and
  results that are only joined when nothing else changed. Tests that depend on each other
  cost one more whole run.

**What a continued run may join is decided by one value for everything beside the
commit.**
- Trust the same commit: simple, but an install or an edited `.env` between two runs
  would join results of two different projects.
- Hash every installed file: exact, and far too slow for each scan.
- Hash what identifies each package, with the ignored settings and the uncommitted edits
  and new files (chosen). An edit inside an installed package that leaves its manifest alone is not
  seen, and neither is a global tool that was replaced.

**On by default, for existing projects too.** Decided by the user on
2026-12-23, replacing an earlier plan for an opt-in setting.
- Opt-in: no project changes behaviour on upgrade, but few would find the
  setting, and every build keeps paying for a full validation per review.
- Default (chosen): every project gets the shorter build. A project whose tests
  cannot be traced relies on its agents' list and its own rules, and the result
  says so. `before-review` brings the full validation back.

**Changed packages are installed with the project's setup commands.**
- A package manager's own install command, chosen by lock file: faster where setup
  also builds, but needs a rule per manager, misses workspaces and patches set up
  another way, and would be a command nobody approved.
- The setup commands (chosen): what the environment was created with, under the
  approval that already exists. They may do more than install.

**What changed in the checkout during an install is put back, with a copy kept.**
- Leave files in place unless the install surely changed them: a person's edit stays
  where it was saved, but nothing shows who changed a file, so what setup generates
  would stay too and could be committed.
- Install in another checkout: separates the two, but installed packages often hold
  absolute paths and would not work in the checkout the tests run in.
- Put back and keep a copy (chosen): the tests see the commit under test and no edit
  is lost. A person who edits during an install has to fetch the edit from the ref.

**Direct users and nearby tests, not everything that reaches the change.**
- Everything reachable: catches indirect breaks. In this repository most
  changes would then run most of the suite.
- Direct users only, as before: the smallest lists, but a pipeline passed a
  change that broke two tests in the changed files' own folder.
- One file further in any folder: finds more, but added about twice as many
  tests in a simulation on ten earlier commits (about 635 against 331, before
  the limit of 50).
- One file further in the same folder (chosen): finds those two for little time.
  The agent and project rules cover the rest, and a break
  [further away](#nearby-tests) can pass here and appear in a later full run.

**Nearby tests have one limit of 50 for the whole change.**
- The 25 places of each changed file alone: a change to many files in one large
  folder added up to 82.
- 25 together: cuts 7 of the 20 measured commits, and the change that showed the
  gap, which needs 46 places.
- 50 together (chosen): cuts 4 of the 20, and costs a commit under a minute of
  one worker.

**The full suite runs only when the project, its ticket or its rules ask for
it.** Decided by the user on 2026-12-25.
- Fall back to it for a long list, a widely used file, a lockfile or test setup,
  as before: breaks show up early, but 7 of the 16 pull requests measured above
  ran everything.
- Never run it: short, but it overrules a project that wants it.
- Run it on request and quote the sentence (chosen): the project's `AGENTS.md`
  wins, and the reader sees why it ran. An indirect break can wait for the
  nightly run.

**A widely used file adds its nearest tests, up to a limit.**
- All of them: `storage/service.ts` alone has 783.
- The nearest 25 (chosen): the tests most likely to fail run, and the result
  says how many did not.

**Lists only grow.**
- Replace the list at each hand-over: shorter, but a Fix step could drop a test
  that had been failing.
- Union (chosen): nothing is lost, and unaffected results are not run again.

**A check without a pass is reported, not waited for.** Decided by the user on
2026-12-25, replacing an earlier version of the same day in which the build
paused until the user accepted each check.
- Pause until the user accepts it: nothing ships unseen, but a hundred parallel
  builds wait for one person, and automatic merging stops.
- Verify judges what is unclear: no stop, but an agent can wave through a test
  that never passed, and nobody reads that it did.
- Go on and report each gap (chosen): no build waits, and the pull request, the
  build and the coordinator all name what has no pass. A change can merge with
  one. What the change itself broke still has to pass.

**A failed check's cause is told by its errors, then by one repeat on the merge base.**
- By the files it names alone: free, but many tools print no path, and a file the
  change touches can have had the error before.
- By the merge base alone: the surest, but it costs a checkout and a run each time,
  also where the error is in a file that did not exist there.
- The errors first, the repeat where they do not settle it (chosen). Only the failed
  check runs again, and only once. The repeat uses the installed packages of the
  change, so it proves nothing when the change edits those.

**A check nobody could repair opens the pull request, which is not ready.** Decided
by the user.
- Fail or pause the build, as for a test: nothing unready is delivered, but finished
  work waits for a person because of a lint error.
- Report it as a gap, as before: no stop, but the pull request read as ready and then
  failed on GitHub.
- Open it and say what is wrong (chosen). A later commit or a person can repair it.

**A test this machine cannot run is told by its own output and a look at the
machine.**
- Believe the agent that says so: catches every wording, but an agent can then
  wave through a failure the change caused.
- List the known tools: exact, but it fits one project and goes stale.
- Read the forms in which programs report something missing, and look it up on
  the machine (chosen). An unusual wording is missed and costs a Fix, in which the
  agent can name the program for the same check.

**A command that stops for something missing is told by where its output ends.**
- Take any name in the output: catches every wording, but a script that only
  tries a program and goes on would excuse whatever broke later.
- Take the name only from the very end: safe, but a launcher that prints its logs
  after the message, as this repository's Electron suites do, is missed.
- Take it from the end, or from further up when the end reports exit code 127
  (chosen). A launcher that says neither is missed and costs a Fix.

**An exit code of 127 alone proves nothing.**
- Accept it, as before: a machine without the tool never costs a Fix, but a script
  that ends with 127 for its own reasons, or after a crash, passes as a gap.
- Ask for a name that was looked up (chosen). A tool whose absence nothing prints
  costs a Fix. Workflows from before the required checks keep the old reading.

**A name in the change's own lines is no automatic problem of the machine.**
- Accept it: a change that touches a sandbox and its tool gets its gap at once,
  but one that starts a program nobody has, or misspells it, passes as well.
- Leave it to Fix (chosen): one round is spent, and its claim is then checked.

**The change answers for each test it broke.**
- For the whole suite, as before: nothing it broke can be lost, but one repaired
  test kept a build failing for others it never touched.
- For the tests by name (chosen). A renamed test counts as not repaired until the
  suite passes, because nothing shows that it was.

**A test the machine had no room for keeps waiting.**
- Give up after a while and record a gap, as before: the build always ends, but
  a change then ships although a busy machine kept its tests from running.
- Fail or pause the build: nothing ships untested, but a person has to notice
  that there is room again.
- Stay in the step, mark it not completed after 12 hours and queue again
  (chosen): nothing ships untested and nobody has to act. A build can wait long
  on a machine that is always full, and says so.

**A long wait ends by measured load, not by reservations.**
- Wait for free slots only: never too much at once, but two suites that reserve
  everything and use a fifth of it block every other build.
- Start everything after a time: short waits, but it slows a machine that really
  is full.
- Start the smallest size, one at a time, when processors and memory have room
  (chosen).

**A test runner that hangs is lost after 2 minutes, and is ended.**
- Wait until its process is gone, as before: a command can never run twice, but a
  frozen process stays for ever and so does the build.
- Go on without ending it: quick, but it may wake and run its command beside the
  new one.
- Give it a mark, prove who it is, end it and everything it started, and go on once
  nothing is left (chosen). It depends on reading a process's start time, which
  Linux and macOS both offer.

**A failure does not wait for tests without room.**
- Wait for the whole run: Fix sees every failure at once, but a known one can lie
  there for 12 hours.
- End the run once everything else has only waited for a minute (chosen): Fix may
  run once more when a later test fails as well.

**Commands of an outside issue run only when they are plainly tests.** Anyone who
can file an issue writes its text, and a command runs in a shell of the user's
machine.
- Run what the issue names: nothing is missed, but a stranger's text becomes a
  shell command.
- Run none: safe, but the pull request of every such build lists a gap.
- Run declared and plainly routine ones, refuse the rest (chosen): most issues
  build without a gap. The list of known forms is short on purpose, so a rare
  but harmless command is listed as not run.

**A ticket's command that cannot run is a gap.**
- Leave it under "Not covered": quiet, but a check the ticket asked for then
  looks like any other limit of the list.
- Record it as a gap (chosen). Lines without a command are only reported as not
  run, so "look at the page" does not make every pull request need a look.

**A command without a test count may pass.** Decided by the user on 2026-12-25.
- Refuse it: catches every empty run, but Orkestrator cannot count the tests of
  most runners, so most projects would always have a gap.
- Accept it and say so (chosen): the entry reads that the number is unknown.

**Which commands are the same suite is declared by the project.**
- Read everything after the last ` -- ` as the suite, as three places did before: no
  rule is needed, but a command that runs it under load counts as the suite too.
- List the known loggers in Orkestrator: exact, but it fits one project and goes stale.
- A `wrappers` rule that has to match word for word (chosen). A project that declares
  none runs both forms.

**A failure in one form outlives a pass in the other.**
- Take the newest result: one run less, but two entries of an older list do not say
  which result answers the other.
- Keep the failure, or run the suite once more when it is from an earlier commit
  (chosen).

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
