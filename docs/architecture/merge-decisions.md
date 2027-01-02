# Merge decisions: what makes a pull request good to merge

Status: Living — what decides an automatic merge since December 2026.

One setting decides, per machine: Settings → Version control → Auto-merge →
**Require checks to pass** (`global.autoMergeRequireChecks`, on when absent).

| Setting | What has to be true |
| --- | --- |
| On (default) | GitHub's checks pass, and [no further one appears](#after-the-last-finished-check) for a short while after the last one finished. Nothing else on this page runs, but a [check the build left failing](#a-check-the-build-left-failing) keeps the pull request from reading as ready, and Auto-merge off it |
| Off | The environment's own build pipeline or Multi Review passed, for the commit that merges. GitHub's checks never hold the merge, whether they fail, are missing or still run. Once all of them passed they can [spare a run of the affected tests](#when-githubs-checks-spare-a-run) |

It covers every automatic merge and every "ready to merge" answer: a
coordinator's own merge, its `pr-ready` notice, an environment's Auto-merge
switch and the green name. The value is that of the machine the pull request's
environment is on, which other machines read as `prRequireChecks`
([below](#across-machines)). The Merge PR button is a person's own decision and
asks nothing here.

The pull request of an approved AGENTS.md proposal is the exception: it has no
environment and no pipeline, so none of the decision below runs for it. The setting of the
machine with the project copy still says whether GitHub's checks hold it: on, it waits
for them, [the last finished one](#after-the-last-finished-check) included; off, it merges as soon as GitHub allows it
([Saving decisions to AGENTS.md](coordinator.md#saving-decisions-to-agentsmd)).

GitHub always decides conflicts, drafts, a reviewer who asked for changes,
write access and branch protection. A check that branch protection requires
still has to pass; the setting cannot change that. Where the target branch asks
for an up-to-date branch, a pull request that is behind is refused, and the
reason says that it is behind. GitHub itself refuses for a
change request only where the branch requires reviews, so while the setting is
off every automatic merge also reads the reviews right before it merges, and an
outstanding change request or a list it cannot read refuses it.

Who may merge is a different question: [Authorized merge](coordinator.md#github)
for coordinators, the Auto-merge switch for environments, the user's approval in
the review window for an AGENTS.md proposal.

## After the last finished check

GitHub lists a job only once the jobs it needs have ended. For a moment every
listed check has passed while the next job is still to come. So while the
setting is on, Orkestrator merges only when 45 seconds (`CHECKS_SETTLE_MS`) have
gone by since the last check of the commit finished. A job that appears in that
time has to pass too, and its end starts the wait again. When none appears, the
merge goes on by itself. A pull request without checks does not wait.

One rule (`apps/backend/src/core/git/checks-settling.ts`) serves every merge that
needs checks. No person has to act in any of them:

| Merge | How it waits |
| --- | --- |
| A coordinator's own | Inside the merge call, without holding its [turn](#one-after-another), as long as the call stays under 50 seconds (`CHECKS_SETTLE_CALL_MS`), because providers give up on a tool call after about a minute. It then reads everything again. When a longer wait is needed it answers that nothing merged and that asking again is safe. When a job appeared and still runs, the call is refused and the next `pr-ready` notice says when it can merge |
| The Auto-merge switch | It reads the checks once more right before the merge, then tries again after a minute without showing an error |
| An approved AGENTS.md proposal | The attempt answers `waiting`, and the next pass asks again |

The wait covers GitHub's delay in listing a job, nothing longer: a job that
appears later than that is not seen. It compares GitHub's finish time with this
machine's clock right before the checks were asked for, and passes over a finish
time more than five minutes ahead. An answer that does not list the checks at all
is an error, not a pull request without checks. Off,
nothing here applies. The Merge PR button never waits. The green name and the
`pr-ready` notice do not wait either, so they can show a moment early.

A check that branch protection requires needs none of this, because GitHub blocks
the merge until it passed.

## The decision

`MergeDecisionService.decide` (`apps/backend/src/core/merge-decisions/service.ts`)
answers for one commit, right before a merge:

| Answer | When | What follows |
| --- | --- | --- |
| `checks-required` | The setting is on | GitHub's checks decide |
| `ready` | The results hold | The merge, with a report |
| `testing` | Tests have to run first | A [merge check](#the-merge-check) started, or is running. Nobody retries |
| `refused` | It does not merge by itself | The reason is shown. With cause `held` its tests wait and start by themselves, so a coordinator is told what it is for `testing` |

It reads, in this order:

1. **The newest work that tested the pull request** (`evidence.ts`): the
   newest build pipeline or Multi Review of the environment.
   - None: the setting alone decides. It merges as soon as GitHub allows it, and
     the report says that no pipeline tested it.
   - Still working or paused, failed or cancelled: `refused`. A Multi Review
     whose findings are still being fixed counts as working, and one with
     findings nobody addressed, or whose fixing turn failed or was stopped,
     counts as failed. A cancelled Multi Review is skipped. A record that
     cannot be read counts as failed, never as "none".
   - Failed in its pull request step alone: passed, with the results it had. That
     step comes after the review and the tests, so when somebody else opened the
     pull request they still stand. A cancelled pipeline does not count this way,
     nor does one that only pushes its branch: when that fails, its work was not
     delivered.
   - A [test gap](test-step.md#test-gaps) never counts against either: the
     report names it. A Multi Review from before the rules for required checks
     that ended `blocked` only because entries gave no result passes the same
     way. A failure, a list that could not run or entries still queued do not.
2. **Whether the results are for this commit.** Otherwise GitHub's passed checks
   [can stand in](#when-githubs-checks-spare-a-run), and when they do not, a merge
   check runs the tests the newer commits affect. A check belongs to the results it
   continued (`fingerprint`: their commit and run), so when the same workflow
   tests again, its newer results decide and the old check is ignored.
3. **Whether a failure is left.** One that nothing explains is settled by a merge
   check. A format, lint, type or guard check that the build
   [left failing](#a-check-the-build-left-failing) refuses the merge at once.
4. **Whether the target branch changed something relevant**
   (`target-changes.ts`). Otherwise it merges at once. This is asked
   [once for each request](#one-round-with-the-target-branch).

**Relevant** means direct use: the target branch changed a file this change also
changes ([documentation](#documentation-both-sides-changed) aside), a file its changed files import, a file its tests (or their helpers)
import, a shared setting or dependency file, or a path that the
[project's rules](test-step.md#project-rules) tie to a suite the pipeline ran.
Use through another file does not count: following imports to any distance
finds a path to almost every commit, so a busy target branch would keep every
pull request testing. If the comparison fails or runs out of time, the target
branch counts as relevant: it is merged in and the affected tests run.

The comparison reads the pull request's commit, never whatever the workspace
holds. It uses the checkout only while that is clean and on the commit, and a
temporary copy of the commit otherwise.

### Documentation both sides changed

Documentation that both sides changed is not relevant as long as Git merges the
two without a conflict, which `git merge-tree` tries without touching the
checkout. Nothing that runs uses it, so testing again would find nothing.
What is documentation is the Test step's own rule (`isDocumentationFile`): the
project's `documentation` patterns in
[its rules](test-step.md#project-rules) where it has them, the built-in ones
otherwise. A pull request that changes those rules is judged by the ones from
before its change, so it cannot turn code into documentation for its own merge. When
Git finds a conflict, or is older than 2.38 and cannot tell, the file counts as
relevant.

### A check the build left failing

A build can end with a format, lint, type or guard check that its change broke and
[no Fix repaired](test-step.md#a-check-that-still-fails-after-the-last-round). For
that commit the decision is `refused` with the check and its error, and the stored
result is `failed` with the same reason and the commit (`leftCheckFailing`). It does
not run again at that commit, because it would fail the same way. A later commit is
tested like any other, and the check with it. When the branch goes back to the commit
that fails, the refusal is back too.

It holds from the moment the last round ended, also while the build still opens the
pull request, is paused there or stops (`buildPipelineEvidence`). The pull request can
be open by then, and "still working" would not hold it while the setting is on.

Nothing then shows the pull request as ready, also while "Require checks to pass" is
on: GitHub need not run that check at all. This is the one result of a build that
counts there. It takes back the green name and the `pr-ready` notice, and the
Auto-merge switch waits. Auto-merge also asks again right before it merges, and is
refused. A merge that a coordinator or a person asks for is still
decided by GitHub's checks while the setting is on.

### When GitHub's checks spare a run

The setting off means that GitHub's checks never hold a merge. Passed ones are
still worth something: running the affected tests again for a commit that GitHub
already tested only costs time. So they count as the test of the newer commits
when all of this holds (`github-checks.ts`, `readGitHubChecks`):

- The pull request's own pipeline or Multi Review passed, for an earlier commit
  that its record names, and left no failure that nothing explained. Without a
  known commit, GitHub's checks have no pass to add to. The merge check
  that starts stores whether this holds (`checksCanSpare`); one from a version
  that did not store it runs its tests.
- GitHub reports every check of exactly this commit as finished and passed.
  Skipped and neutral ones count as passed, as GitHub counts them.
- At least one of them is a CI job that ran and succeeded: a job of a GitHub
  Actions workflow which, by its name, does not only deploy, publish or keep
  house. The job's own name decides first, so the `deploy` job of a workflow
  called `CI` is none; the workflow's name counts only where the job's says
  neither. A commit status or another app's check can stand for anything, so it does not
  count as one, but it still has to pass.
- The last one finished at least [45 seconds](#after-the-last-finished-check)
  ago. Until then no test starts, and the check says what it waits for.

Anything else spares nothing: a failed, cancelled or pending check, an answer
that cannot be read, no checks at all. The affected tests then run as they
would without GitHub.

It works before a merge check starts and while one runs or is on hold. A running check
asks GitHub once a minute, and every 15 seconds while the PR monitor saw them all
pass; the monitor's reading also wakes a check that is on hold. The check then
cancels its run with every process that run started, and ends `passed` with
`spared`. If the run cannot be stopped for certain, the check goes on following it.

GitHub's checks never end a check that exists for something they do not answer:

| Reason for the check | Why they do not help |
| --- | --- |
| The target branch has to be merged in | They ran on a commit without it. Once the merge is pushed, they can spare the tests of that commit |
| A failure the earlier results left unexplained, or a test that had failed in a check they ended before | The check has to settle that failure |
| Results for a commit nobody knows | Nothing shows that an earlier commit passed |
| A merge check that already ended `failed` for this commit | The failure was shown to be from the change, or nothing showed otherwise |

Every merge attempt asks GitHub anew, also for a spared commit, because a check can be
started again there. Only a running check's own passes reuse an answer for a
moment, and an answer that comes in after the one to a later question is dropped.
The merge report says that the tests did not run again here. It also names what
had failed when the check ended (`unexplained`): a failed command of the run that
was stopped, and a test that waited to run again alone or did so.

### One round with the target branch

One merge request brings the target branch in and tests it at most once
(`target-rounds.ts`). Without that limit, a busy target branch starts another
round each time one has passed. Once the round passed, a later
change to the target branch is not compared again: the pull request merges, and the report says
that the target branch moved on after the tests. Only a conflict that GitHub
reports still stops it, and [Resolve](github-pull-requests.md#auto-merge) takes that.

| What asked | One request is |
| --- | --- |
| The Auto-merge switch | One time it was switched on |
| A coordinator, On request | One message of the user that asked for the merge |
| A coordinator, Autonomous | The standing permission, for this pull request |
| A coordinator on another machine | The same two, by the name it sends (`request`) |

A round is for one target branch: a pull request that merges into another one
now, as a stacked one does once its parent merged, is compared with that one and
can get a round with it. A round counts only while the pull request still contains the merge it made, and
only once the target branch came in: one whose merge was taken back is none. A
request that joins while the tests of a round run has had that round too. Later commits
of the pull request are tested as always, without bringing the target
branch in again. A machine with an older version sends no name, so nothing limits its rounds.

## The merge check

One per environment, on its own stored record (`storage/merge-checks.ts`), so it
goes on across a restart and with no window open. It starts by itself, never
starts a build, a review or an agent, and changes nothing in the workflow's
record.

1. It waits while an agent or a workflow uses the workspace, and says so.
2. It brings the workspace to the pull request's commit (`workspace.ts`), which
   needs the pull request's branch checked out and nothing uncommitted but
   [what setup copied](#files-that-setup-copied). With a
   relevant target change it merges the target branch in and pushes that commit,
   only onto the commit the pull request had. A conflict ends the check, and the
   existing Resolve step takes over.
3. It runs the tests through the Test step's own runner
   (`advanceChangeTests`, [test-step.md](test-step.md#running-it)) on a copy of
   the workflow's list, so only what the new commits affect runs again. The
   copy is always judged by the rules for
   [required checks](test-step.md#required-checks), also when the workflow began
   before them. No agent can correct the list here, so what Orkestrator finds
   runs and what the list lacks is a test gap. The check carries what the
   build's ticket asks to run (`ticketChecks`), so a command the build refused
   to run is refused here too, and a request for the full suite that a step
   quoted from the ticket still counts. The results count only when the workspace is
   still that clean and on the commit afterwards; otherwise they are dropped and
   run again.
4. It settles each failure with evidence, one after another:

| The failing test, run again alone | Counts as |
| --- | --- |
| Fails again, and passes on the target branch | Caused by the change: no automatic merge |
| Fails again, and nothing shows the target branch fails too | Held the same way, and the reason says so |
| Fails on the target branch too | Not caused by the change: reported |
| Passes | Unreliable: reported |

5. What lacks a pass without such a failure is a test gap, which holds nothing:
   no result, a file that skipped itself, a command that ran no tests, a missing
   tool or library. A gap the workflow left (`knownGaps`) that fails again with an unclear
   cause stays one; one that now fails because of the change holds the merge.
   So does a test the change broke that gives no result afterwards.

Tests that still wait for the machine when another one failed are left out of the
lone run and go on after it. The check passes only once they ran. A lone run that
could not start, or whose runner was lost, says nothing about the test and is asked
for again ([when the machine is full](test-step.md#when-the-machine-is-full)).

At each step [GitHub's passed checks](#when-githubs-checks-spare-a-run) can end it.

A check that ended `failed` stays so until the pull request gets a new commit
or its workflow new results.

**Holds.** What only keeps the tests from running (uncommitted work, another
branch checked out, a stopped container, an agent that worked for an hour, a
test runner that died before any result)
says nothing about the change. Nor does a machine that had
[no room for a test](test-step.md#when-the-machine-is-full) within 12 hours, or on
which a test could not start in several runs; the reason names which it was. While a
test runner [does not answer](test-step.md#a-test-runner-that-hangs-or-is-gone) the
check says so and goes on by itself once that runner was replaced. The
check then stays `running` with a `hold` that
names the reason, and tries again by itself after 5 minutes, doubling up to an
hour, also across a restart. A machine without room is asked again at the time its
stop names, 10 minutes later, however often that happened. Nobody is told that the pull request is ready
meanwhile. After three holds in a row it reads as `failed` with the reason, so a
person or a coordinator hears of it, and it keeps trying. A new commit ends it.

### What a person sees

A pull request with a green tick looks finished, so the running check has its
own line on the screen, without a hover: under the action bar, in the phone's
tools menu and in the ticket view's pull request bar (`MergeCheckNote.tsx`, words
from `describeMergeCheck`). It shows only while the setting is off and the pull request
is open.

| State | The line says |
| --- | --- |
| The tests run | That tests run before the merge, how many of how many are done, and since when |
| They wait to start | The same start time, and what they wait for: an agent at work, a full machine, GitHub's last check |
| On hold | The reason and the time of the next try |

The counts (`progress.ts`) are what this check itself runs, by the runs it started
(`runIds`). Results it took over from the workflow are not in them, and a
file that runs with its suite is not counted twice. A lone run after a failure can raise the
total. The stored result carries them as `tests`, `since` and `retryAt`, with how many
run now, how many failed so far, and the command that has run longest and since
when. A failure that runs again alone still counts as failed until it passes.
The same words are in the Auto-merge switch's tooltip, and a coordinator that
asks for the merge gets the reason and the counts in its answer. While the check
waits or runs, its `get_environment` shows them too, as `prMergeTests`
([coordinator](coordinator.md)).

### Files that setup copied

An environment's setup copies project files into its workspace: the project's
files to copy, the Environment Files matches and a container's `opencode.json`.
When the branch has committed such a file with other contents, the workspace
starts with a change nobody made there. That change holds no merge check while
the file is exactly as setup left it, contents and executable bit
(`apps/backend/src/core/setup-files.ts`):

| Workspace | What setup wrote is known from |
| --- | --- |
| Local | A hash of each copied file that differs from the commit, recorded at creation in the worktree's Git folder (`orkestrator-setup-files.json`) |
| Local, from before that record | The project folder's copies of the files to copy, `.env` and `.env.local`, as they are now |
| Container, old or new | The copies its setup read, which stay in the container (`/project-files`, `/project-env`, `/opencode-project-json`) |

A tracked file to copy that the user has not changed in the project folder is
[left to Git](container-lifecycle.md#files-to-copy-that-git-tracks), so it never
starts as a change. In a container the same holds for an Environment Files match
and `opencode.json`.

Setup's version is never committed or pushed. When a commit that comes in
changed, added or deleted the same file, the branch gets the commit's version
and the workspace keeps setup's: Orkestrator makes that merge beside the
checkout (`git merge-tree`, Git 2.38 or newer, without the repository's commit
hooks) and moves the checkout around the file. A real conflict still ends the
check.

**When it cannot be told, the check holds**, as for any uncommitted work:

- The file was edited, staged, deleted, or replaced by a link.
- An environment from before the record, whose project folder's copy changed
  since, or whose project no longer lists the file.
- A tracked file that a setup *command* changed (`setupLocal`,
  `setupContainer`). Nothing shows whether the command or somebody after it did.
- The project's own checkout, which has no setup.

If the backend dies in the moment the checkout moves around such a file, the new
commit's changes can be left staged and uncommitted. The check then holds until
a person resets them.

### Who the merge commit is from

Git's own settings decide: the environment's variables, the repository's
config, then the machine's. The author and the committer are looked at one by
one. Where the settings do not give one of them both a name and an email, that
one is `Orkestrator <orkestrator@localhost>`, passed for that one command
(`commitIdentityArgs`, `apps/backend/src/core/git/commit-identity.ts`). No Git
config is ever written. A name or address that Git would make up from the login
and host name does not count, and half an identity, such as `EMAIL` without a
name, is never mixed with Orkestrator's.

Signing stays as the project has it. A project that signs its commits
(`commit.gpgsign`) gets no commit from Orkestrator's own identity: the check
holds and asks for a name and email. It also holds, with the reason, when Git
could not sign, or when the remote takes only signed commits.

Which hooks run depends on how the merge is made:

| Merge | Commit hooks (`pre-merge-commit`, `commit-msg`) | Push hooks |
| --- | --- | --- |
| `git merge` in the checkout, the usual way | Run, and can refuse it | Run |
| Beside the checkout, [around setup's own files](#files-that-setup-copied) | Do not run | Run |

**When the merge cannot be prepared**, the hold says "The pull request could not
be prepared for merging", with the reason and what to do. The reason is Git's
own line and the files it lists, or what a hook said when Git only reports that
the push failed (`git-error.ts`). Credentials are removed from it. Only what
goes wrong after that is said to have kept the tests from running.

**The request behind it.** A check stores who asked (`origin`: this Auto-merge
switch, a coordinator and its mode, or a coordinator on another machine).
Before it writes to the pull request, and again right before the push, it checks
that the request still stands (`authorization.ts`) and that GitHub shows the
same open pull request, target branch and commit. Under On request the user's
own [merge request](coordinator.md#merge-requests-on-request) has to stand too.
Otherwise it ends `blocked` and pushes nothing. Another machine's request stands for 15 minutes after it
last asked.

**What it may push.** Only the merge commit it made and recorded
(`createdMerge`) before the push. After a restart it finishes that push, and no
other commit it finds is published. A merge it does not push is taken back.
If the backend dies between making the commit and recording it, the check holds
because the workspace has a commit the pull request lacks.

When a check ends, Auto-merge looks at the environment again and a following
coordinator gets a new `pr-ready` or a `pr-tests-failed` notice. A user's request
stays while the answer is `testing`, or `refused` with `cause: "held"`, and ends
with `cause: "failed"`. The stored result names the commit from before the target
branch was merged in (`mergedFrom`), so that a coordinator, also on another
machine, knows that commit as Orkestrator's own.

## The merge report

What the merge leaves open: test gaps, unreliable tests, failures the target
branch has too, and GitHub checks that failed. It also says when GitHub's checks
[spared the tests](#when-githubs-checks-spare-a-run), and when the target branch
[moved on after the tests](#one-round-with-the-target-branch) or could not be read again. It is
in a coordinator's merge answer and `pr-merged` notice, and on the merged pull
request's button in the action bar (`prMergeReport`). None of it holds a merge.

It is written right before the merge is sent and removed when nothing merged
(`reports.ts`), so it never describes an earlier attempt or commit.

Gaps are read from the record every surface uses
(`packages/protocol/src/test-gaps.ts`) and take one line, "Tests need a look:
…". `mergeGapLine` in `evidence.ts` adds only that a list from before the rules
for required checks, which recorded none, is read by the same rules. What a list
notes as not covered is no gap.

## One after another

`MergeLanes` (`lane.ts`) runs the merges of one repository in turn, for
coordinators, Auto-merge and approved AGENTS.md proposals together, so each decision sees the target branch
the merge before it left. A turn covers the decision and the merge, never a test
run: a pull request that has to be tested gives its turn back at once. After a
merge GitHub computes the next pull request again, so a coordinator's merge
reads it a few times over about 15 seconds before it gives up.

A coordinator on another machine takes a turn here too. `prepare_controller_merge`
answers `ready` with a `turn`, and this machine's own merges of the repository
wait until `finish_controller_merge` gives it back, or it lapses after 90
seconds. When no turn comes within 20 seconds, the answer is `refused` and the
coordinator tries later. Two environments of this machine can have results for
the same pull request. The coordinator asks both, so the second one shares the
turn of the first (same pull request and commit), which ends once both gave it
back or lapsed. The Auto-merge switches of two worker machines share no
lane: each still merges its own pull requests one after another, against the
target branch it fetches right before.

## A required check that does not pass

With the setting off, GitHub can still refuse a merge because branch protection
requires a check. When a pull request stays blocked for two minutes, the backend
reads which required checks failed or never ran (`git/github-required-checks.ts`,
branch protection and rulesets) and the coordinator is told once, by name
(`pr-required-checks`). When GitHub names none but the monitor counted failing
required checks, the notice says how many. It is not told again while the block lasts, and it is
woken when the pull request can merge. A merge attempt names them too.

## Across machines

- The stored answer is `prPipelineResult` on the environment: `passed`,
  `running`, `failed` or `untested`. `untested` can merge: the merge runs the
  affected tests first.
- Summaries and `get_environment_pr_health` relay `prRequireChecks` and that
  result, without its reason, times or counts. Counts change every few seconds,
  and each change would be sent to every window.
- A coordinator asks the environment's machine for the decision
  (`prepare_controller_merge`), which also starts the check there. That machine
  reads GitHub's checks and keeps the rounds itself, so the answer is the one its own
  Auto-merge gets. The coordinator sends which request it asks for (`request`).
- A coordinator's machine from before that argument sends none, so its rounds are
  not limited, and a worker's machine from before it ignores the name. Neither
  merges anything that it would not have merged before.
- GitHub's checks decide for a machine that predates this, which relays neither
  and does not know the command. A lost or failed answer is asked again twice,
  then the merge waits: it never falls back to the checks.
- A machine that cannot be reached holds the merge when it last relayed
  `prRequireChecks: false`. Otherwise GitHub's checks decide.
- Every merge also looks for environments that
  [did not record the pull request](#a-pull-request-nobody-recorded).
- The coordinator sends the pull request's own branch too (`headBranch`). Git
  works on that one there, because an agent may have switched the checkout since
  the environment recorded its branch. The recorded branch stays as it is, since
  cleanup deletes that one.

### A pull request nobody recorded

An environment can have the results without knowing the pull request: its
pipeline could not open one, and a person or an agent did so later. So each
attempt of a coordinator's merge looks for all of its environments
(`coordinator/merge-environment-search.ts`), also when one is known already. An
earlier attempt may have recorded it on only some of them:

1. GitHub names the pull request's branch. A fork's branch never matches.
2. This machine's environments of the project are compared with it, and every
   connected machine with the same repository is asked for its own
   (`get_environment_snapshots`, which older machines answer too). Only the exact
   branch counts, or the pull request itself where that machine recorded it. The
   branch is the one the checkout is on now (`checkoutBranch`), and the recorded
   one only while the checkout cannot be read. An environment that is being
   deleted and a project home do not count, nor does one with another open pull
   request once some environment recorded this one.
3. Once the coordinator may merge the pull request, it is recorded on the
   environment that was found (`set_environment_pr`), and that environment
   [decides](#the-decision) like any other. Nothing is recorded while its build
   pipeline still works, which records its own, or over another open pull request.
   Both refuse the merge. Another machine is asked what it has once more right
   before each attempt, because its last summary can be old.

All environments found have to allow the merge. One whose machine leaves it to
GitHub's checks allows nothing by that: the others are still asked, and one that
objects holds the merge. When none does, the checks decide. With no environment
found:

| What the machines said | What decides |
| --- | --- |
| All of them answered | The coordinator's own machine's setting. The report says that no results were found |
| One cannot be asked, and last had an environment on the branch | The merge waits, and the answer names the machine |
| One cannot be asked otherwise | GitHub's checks. The answer names the machine and does not say that the environment is gone |
| One runs an older version that does not say which branch a checkout is on, and has an environment that could be on it | GitHub's checks. The answer names the machine |

While GitHub's checks decide on the coordinator's own machine, they also do so
for an environment there, and in the first case above. A machine that could not
be asked is named then too, and results on another machine can still hold the
merge.

## Decisions

| Choice | Alternatives | Why |
| --- | --- | --- |
| The existing setting decides | A second setting | The user decided it (2026-12-25): one switch, with its stored value kept |
| The wait after the last finished check is one short, fixed time | Read the workflow files to know which jobs follow; wait as long as after opening a pull request (two minutes) | The files do not say which jobs a run skips or which other apps report. Two minutes would delay every merge for a moment that takes GitHub seconds |
| With the setting off, GitHub's passed checks can spare a run, and nothing else about them counts | Ignore them; wait for them; let them stand in for a failed pipeline too | Ignoring them held a green pull request for over an hour while the same tests ran again. Waiting for them is what the setting turns off. A failed pipeline found something that they may not test |
| At least one passed check has to be a GitHub Actions job that tests, told by its name | Any passed check; a list in the settings | A lone deployment or status says nothing about the code. The user wants no new setting. A CI that reports in another way spares nothing, and the tests run as before |
| One request brings the target branch in once | Again for every relevant change; never | Each round gives the target branch time to move again, so a busy one kept a pull request open without end. The report names what was not tested together, and the target branch's own checks cover it |
| Shared documentation that merges cleanly is not relevant | Every file both sides changed | An index or changelog is changed by nearly every pull request, and no test reads it. A project whose tests do read some says so in its rules |
| A machine that cannot be asked leaves an unrecorded pull request to GitHub's checks | Hold every such merge; merge on the setting alone | A computer that stays off for a week would hold every pull request whose environment was deleted. The setting alone would merge past results nobody could read. The merge waits only when that machine is known to have the branch |
| The pull request is recorded on the environment found by its branch | Send the branch with the question to that machine | Its merge check, its row and the follow all go by the recorded pull request, and older machines know the command |
| Every environment of the pull request is asked at each attempt | Remember which ones an earlier attempt found | An attempt can stop at any of them, and a restart forgets. Asking again costs one read of GitHub and of each checkout |
| Environments on one machine share the turn of their merge | Give the first turn back before asking the second; one command for several environments | Without its turn the first answer could go stale before the merge. A new command would leave older machines out |
| Git works on the pull request's branch and the recorded one stays | Record the branch the checkout is on | Cleanup deletes the recorded branch, so a change could delete somebody's work |
| The running check has its own line on the screen | The tooltip alone; a toast | With every check green, nobody looks for a tooltip. A toast is gone before the tests are |
| Test gaps do not hold a merge | Ask the user | The user wants no added approval; the report names them |
| Only direct use makes a target change relevant | Any import distance; always update | Any distance reruns tests for nearly every commit on the target. A break through a longer chain can slip through, which the target branch's own checks show |
| A repeated new failure without evidence from the target branch holds the merge | Merge and report it as a gap | Nothing shows that the change is innocent, and no Fix looked at it. One the workflow already recorded as a gap had its Fix |
| A check that cannot run holds and tries again by itself | End it as `untested`; refuse until a new commit | `untested` reads as ready to merge, so a coordinator was woken for a merge that could only hold again. Most causes go away by themselves |
| A file setup copied is recognised by its contents | Ignore the paths setup may write; the pipeline's record of changed paths (`prTrackedBaseline`) | Both know only names, so an agent's edit of the same file would pass |
| The merge keeps setup's version in the workspace by never touching the file | Set it aside and put it back; stash it | A crash in between would lose it, or leave it for somebody else to find |
| A merge commit without a configured identity is from Orkestrator | The author of the branch's last commit; ask the user to set one | That author did not make the merge, and may be another contributor or a name an agent invented. Asking leaves the pull request unmergeable on a machine nobody signs in to |
| A check the build left failing makes the pull request not ready with the setting on as well | Only with it off | The build knows that the change is broken, and GitHub may not run that check, or may not have run it yet |
| A failed comparison merges the target in and tests | Merge and report it | The tests answer the question the comparison could not |
| The comparison reads a temporary copy of the commit when the checkout differs | `git worktree add`; the checkout as it is | A worktree leaves metadata in the user's repository; an agent can have the checkout on other content |
| Another machine's merge takes a turn that lapses | One lane per machine; no order | Two merges at once would each decide on a target branch the other one changes. The lapse keeps a lost coordinator from stopping the lane |
| Automatic merges read the reviews themselves while the setting is off | Rely on branch protection | Without required reviews GitHub does not hold a change request |
| A separate record for the check | Reopen the build or Multi Review | A finished workflow stays as it ended, and no review or build starts again |
