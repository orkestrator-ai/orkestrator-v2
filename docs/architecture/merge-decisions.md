# Merge decisions: what makes a pull request good to merge

Status: Living — what decides an automatic merge since December 2026.

One setting decides, per machine: Settings → Version control → Auto-merge →
**Require checks to pass** (`global.autoMergeRequireChecks`, on when absent).

| Setting | What has to be true |
| --- | --- |
| On (default) | GitHub's checks pass, as before. Nothing on this page runs |
| Off | The environment's own build pipeline or Multi Review passed, for the commit that merges. GitHub's checks do not hold the merge |

It covers every automatic merge and every "ready to merge" answer: a
coordinator's own merge, its `pr-ready` notice, an environment's Auto-merge
switch and the green name. The value is that of the machine the pull request's
environment is on, which other machines read as `prRequireChecks`
([below](#across-machines)). The Merge PR button is a person's own decision and
asks nothing here.

GitHub always decides conflicts, drafts, a reviewer who asked for changes,
write access and branch protection. A check that branch protection requires
still has to pass; the setting cannot change that.

Who may merge is a different question: [Authorized merge](coordinator.md#github)
for coordinators, the Auto-merge switch for environments.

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
     with findings nobody addressed counts as failed; a cancelled Multi Review
     is skipped. A record that cannot be read counts as failed, never as "none".
2. **Whether the results are for this commit.** Otherwise a merge check runs
   the tests the newer commits affect.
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
pull request testing. If the comparison fails or runs out of time, the merge
goes on and the report says so.

## The merge check

One per environment, on its own stored record (`storage/merge-checks.ts`), so it
goes on across a restart and with no window open. It starts by itself, never
starts a build, a review or an agent, and changes nothing in the workflow's
record.

1. It waits while an agent or a workflow uses the workspace, at most an hour.
2. It brings the workspace to the pull request's commit. With a relevant target
   change it merges the target branch in and pushes that commit, only onto the
   commit the pull request had (`workspace.ts`). A conflict ends the check, and
   the existing Resolve step takes over.
3. It runs the tests through the Test step's own runner
   (`advanceChangeTests`, [test-step.md](test-step.md#running-it)) on a copy of
   the workflow's list, so only what the new commits affect runs again.
4. It settles each failure with evidence, at most eight, one after another:

| The failing test, run again alone | Counts as |
| --- | --- |
| Fails again, and passes on the target branch | Caused by the change: no automatic merge |
| Fails again, and nothing shows the target branch fails too | Held the same way, and the reason says so |
| Fails on the target branch too | Not caused by the change: reported |
| Passes | Unreliable: reported |

A check that ended `failed` stays so until the pull request gets a new commit. One
that could not run (`blocked`: uncommitted work, a stopped container) says
nothing about the change. The next merge attempt names the reason, and starts
it again after five minutes.

When a check ends, Auto-merge looks at the environment again and a following
coordinator gets a new `pr-ready` or a `pr-tests-failed` notice.

## The merge report

What the merge leaves open: test gaps, tests that gave no result, unreliable
tests, failures the target branch has too, and GitHub checks that failed. It is
in a coordinator's merge answer and `pr-merged` notice, and on the merged pull
request's button in the action bar (`prMergeReport`). None of it holds a merge.

`mergeTestGaps` in `evidence.ts` is the one place that reads gaps: the list's
`notCovered` and its entries without a result.

## One after another

`MergeLanes` (`lane.ts`) runs the merges of one repository in turn, for
coordinators and Auto-merge together, so each decision sees the target branch
the merge before it left. A turn covers the decision and the merge, never a test
run: a pull request that has to be tested gives its turn back at once. After a
merge GitHub computes the next pull request again, so a coordinator's merge
reads it a few times over about 15 seconds before it gives up.

## A required check that does not pass

With the setting off, GitHub can still refuse a merge because branch protection
requires a check. When a pull request stays blocked for two minutes, the backend
reads which required checks failed or never ran (`git/github-required-checks.ts`,
branch protection and rulesets) and the coordinator is told once, by name
(`pr-required-checks`). It is not told again while the block lasts, and it is
woken when the pull request can merge. A merge attempt names them too.

## Across machines

- The stored answer is `prPipelineResult` on the environment: `passed`,
  `running`, `failed` or `untested`. `untested` can merge: the merge runs the
  affected tests first.
- Summaries and `get_environment_pr_health` relay `prRequireChecks` and that
  result, without its reason.
- A coordinator asks the environment's machine for the decision
  (`prepare_controller_merge`), which also starts the check there.
- A machine that predates this relays neither and does not know the command.
  Its pull requests keep needing GitHub's checks.
- A pull request whose environment is gone merges on the coordinator's own
  machine's setting, and the report says that no results were found.

## Decisions

| Choice | Alternatives | Why |
| --- | --- | --- |
| The existing setting decides | A second setting | The user decided it (2026-12-25): one switch, with its stored value kept |
| Test gaps do not hold a merge | Ask the user | The user wants no added approval; the report names them |
| Only direct use makes a target change relevant | Any import distance; always update | Any distance reruns tests for nearly every commit on the target. A break through a longer chain can slip through, which the target branch's own checks show |
| A repeated failure without evidence from the target branch holds the merge | Merge and report | Nothing shows that the change is innocent |
| A check that could not run is `untested`, not `failed` | Hold until a new commit | It says nothing about the change, and most causes go away |
| A separate record for the check | Reopen the build or Multi Review | A finished workflow stays as it ended, and no review or build starts again |
