# Merge decisions: what makes a pull request good to merge

Status: Living — what decides an automatic merge since December 2026.

One setting decides, per machine: Settings → Version control → Auto-merge →
**Require checks to pass** (`global.autoMergeRequireChecks`, on when absent).

| Setting | What has to be true |
| --- | --- |
| On (default) | GitHub's checks pass, and [no further one appears](#after-the-last-finished-check) for a short while after the last one finished. Nothing else on this page runs |
| Off | The environment's own build pipeline or Multi Review passed, for the commit that merges. GitHub's checks do not hold the merge |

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
| `refused` | It does not merge by itself | The reason is shown |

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
   - A [test gap](test-step.md#test-gaps) never counts against either: the
     report names it. A Multi Review from before the rules for required checks
     that ended `blocked` only because entries gave no result passes the same
     way. A failure, a list that could not run or entries still queued do not.
2. **Whether the results are for this commit.** Otherwise a merge check runs
   the tests the newer commits affect. A check belongs to the results it
   continued (`fingerprint`: their commit and run), so when the same workflow
   tests again, its newer results decide and the old check is ignored.
3. **Whether a failure is left** that nothing explains. Otherwise a merge check
   settles it.
4. **Whether the target branch changed something relevant**
   (`target-changes.ts`). Otherwise it merges at once.

**Relevant** means direct use: the target branch changed a file this change also
changes, a file its changed files import, a file its tests (or their helpers)
import, a shared setting or dependency file, or a path that the
[project's rules](test-step.md#project-rules) tie to a suite the pipeline ran.
Use through another file does not count: following imports to any distance
finds a path to almost every commit, so a busy target branch would keep every
pull request testing. If the comparison fails or runs out of time, the target
branch counts as relevant: it is merged in and the affected tests run.

The comparison reads the pull request's commit, never whatever the workspace
holds. It uses the checkout only while that is clean and on the commit, and a
temporary copy of the commit otherwise.

## The merge check

One per environment, on its own stored record (`storage/merge-checks.ts`), so it
goes on across a restart and with no window open. It starts by itself, never
starts a build, a review or an agent, and changes nothing in the workflow's
record.

1. It waits while an agent or a workflow uses the workspace.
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
   to run is refused here too. The results count only when the workspace is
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
branch has too, and GitHub checks that failed. It is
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
coordinator tries later. The Auto-merge switches of two worker machines share no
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
  result, without its reason.
- A coordinator asks the environment's machine for the decision
  (`prepare_controller_merge`), which also starts the check there.
- GitHub's checks decide for a machine that predates this, which relays neither
  and does not know the command. A lost or failed answer is asked again twice,
  then the merge waits: it never falls back to the checks.
- A machine that cannot be reached holds the merge when it last relayed
  `prRequireChecks: false`. Otherwise GitHub's checks decide.
- A pull request whose environment is gone merges on the coordinator's own
  machine's setting, and the report says that no results were found.

## Decisions

| Choice | Alternatives | Why |
| --- | --- | --- |
| The existing setting decides | A second setting | The user decided it (2026-12-25): one switch, with its stored value kept |
| The wait after the last finished check is one short, fixed time | Read the workflow files to know which jobs follow; wait as long as after opening a pull request (two minutes) | The files do not say which jobs a run skips or which other apps report. Two minutes would delay every merge for a moment that takes GitHub seconds |
| Test gaps do not hold a merge | Ask the user | The user wants no added approval; the report names them |
| Only direct use makes a target change relevant | Any import distance; always update | Any distance reruns tests for nearly every commit on the target. A break through a longer chain can slip through, which the target branch's own checks show |
| A repeated new failure without evidence from the target branch holds the merge | Merge and report it as a gap | Nothing shows that the change is innocent, and no Fix looked at it. One the workflow already recorded as a gap had its Fix |
| A check that cannot run holds and tries again by itself | End it as `untested`; refuse until a new commit | `untested` reads as ready to merge, so a coordinator was woken for a merge that could only hold again. Most causes go away by themselves |
| A file setup copied is recognised by its contents | Ignore the paths setup may write; the pipeline's record of changed paths (`prTrackedBaseline`) | Both know only names, so an agent's edit of the same file would pass |
| The merge keeps setup's version in the workspace by never touching the file | Set it aside and put it back; stash it | A crash in between would lose it, or leave it for somebody else to find |
| A merge commit without a configured identity is from Orkestrator | The author of the branch's last commit; ask the user to set one | That author did not make the merge, and may be another contributor or a name an agent invented. Asking leaves the pull request unmergeable on a machine nobody signs in to |
| A failed comparison merges the target in and tests | Merge and report it | The tests answer the question the comparison could not |
| The comparison reads a temporary copy of the commit when the checkout differs | `git worktree add`; the checkout as it is | A worktree leaves metadata in the user's repository; an agent can have the checkout on other content |
| Another machine's merge takes a turn that lapses | One lane per machine; no order | Two merges at once would each decide on a target branch the other one changes. The lapse keeps a lost coordinator from stopping the lane |
| Automatic merges read the reviews themselves while the setting is off | Rely on branch protection | Without required reviews GitHub does not hold a change request |
| A separate record for the check | Reopen the build or Multi Review | A finished workflow stays as it ended, and no review or build starts again |
