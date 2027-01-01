# GitHub pull request viewer (backend)

Status: Living — `apps/backend/src/core/git/github-pull-requests.ts`,
`apps/backend/src/core/git/github-pull-request-files.ts`,
`apps/backend/src/core/git/github-pull-request-timeline.ts`,
`apps/backend/src/core/git/github-pull-request-actions.ts`,
`apps/backend/src/core/git/github-graphql.ts`,
`apps/backend/src/core/git/github-failed-checks.ts`,
`apps/backend/src/core/check-fix/`,
`apps/backend/src/core/commands/registry-github-pull-requests.ts`,
`packages/protocol/src/github-pull-requests.ts`,
`packages/protocol/src/github-pull-request-checks.ts`.

The in-app pull request viewer reads and changes pull requests through the
GitHub REST and GraphQL APIs directly from the backend. It does not run `gh`
and does not need a container, so it works the same for worktree, project-home
and container environments, and for pull requests outside the current project.

## Credential

Every command uses the backend's GitHub credential from Settings
(`resolveGitHubToken` in `git/github-credentials.ts`): the host `gh auth login`
token by default, or the stored personal access token when host credentials
are off. What containers receive is a [separate setting](github-cli.md#container-credential). `requireGitHubToken` (in `commands/validation.ts`) and
`requireGitHubProject` share the "GitHub is not configured" message. Errors
pass through `sanitizeGitHubError` with the token, and nothing logs tokens,
PR bodies, comments or file contents.

## Commands

The project list takes a project ID. Branch, label and assignee lists take
`{ owner, repo }`. Commands for one PR take `{ owner, repo, number }`, validated
with `isGitHubPullRequestRef` (owner/repo of `.` or `..` are refused). Argument shapes match
`apps/web/src/lib/backend/github-pull-requests.ts`.

| Command | API |
| --- | --- |
| `list_github_pull_requests { projectId, filter, query? }` | One GraphQL `search(type: ISSUE)` for the project's repository, `sort:updated-desc`, first 100. Filters: `open` → `is:open`; `closed` → `is:closed`; `mine` → `is:open author:@me`; `review-requested` → `is:open review-requested:@me`. Free text is appended; `repo:`/`org:`/`user:`/`owner:`/`sort:` tokens are dropped and results from other repositories are filtered out. `hasMore` comes from `issueCount`. |
| `get_github_pull_request` | REST `/pulls/{n}`, `/pulls/{n}/reviews`, `/issues/{n}/comments`, `/repos/{o}/{r}`, `/user`, then `/commits/{sha}/check-runs` and `/commits/{sha}/status` for the head commit, all in parallel. |
| `get_github_pull_request_timeline` | REST `/issues/{n}/timeline` (capped at 500 items → `truncated`), plus `/pulls/{n}/commits` for commit authors and `/pulls/{n}/comments` for per-review inline comment counts. A synthetic `opened` event is first. |
| `get_github_pull_request_files` | REST `/pulls/{n}/files` (GitHub stops at 3000 files → `truncated`) plus one paged GraphQL query for `viewerViewedState` per path and every review thread. |
| `get_github_pull_request_file_patch { …, path, headSha, comparisonBase, index? }` | One deferred file’s patch. Tries the REST file page named by `index`, then searches the remaining pages as needed. Uncached reads of the head SHA, base ref and base SHA bracket the search. The outcomes are `loaded`, `not-found` and `head-moved` (comparison changed). Domain version 4. |
| `merge_github_pull_request` | REST `PUT /pulls/{n}/merge` (`sha` = `expectedHeadSha`), then `DELETE /git/refs/heads/{ref}` when asked and the head is in the same repository. |
| `list_github_repository_branches` | REST `/branches` for the base repository. Returns up to 300 names and a truncation flag. |
| `change_github_pull_request_base` | Checks the PR is open and still targets `expectedBaseRef` with an uncached read, then sends only `base` in a REST `PATCH /pulls/{n}`. Checks the returned PR number and base before reporting success. |
| `update_github_pull_request_state` | `close`/`reopen`: REST `PATCH /pulls/{n}`; `ready-for-review`/`convert-to-draft`: GraphQL mutations with the PR node id. Returns the re-fetched detail. |
| `add_/update_github_pull_request_comment` | REST issue comments; an edit checks the comment's `issue_url` belongs to this PR and that the viewer authored it or has write access. |
| `submit_github_pull_request_review` | REST `POST /pulls/{n}/reviews` with inline comments (`start_line`/`start_side` for ranges). |
| `add_github_pull_request_review_comment` | REST `POST /pulls/{n}/comments`. |
| `reply_github_pull_request_review_thread`, `set_github_pull_request_thread_resolved` | GraphQL `addPullRequestReviewThreadReply`, `resolveReviewThread`/`unresolveReviewThread`, after a `node(id:)` check that the thread is on this PR. |
| `set_github_pull_request_file_viewed` | GraphQL `markFileAsViewed`/`unmarkFileAsViewed`. |
| `set_github_pull_request_reviewers` | REST `DELETE` then `POST /pulls/{n}/requested_reviewers`; `org/slug` entries are teams and must belong to the repository owner. Returns the re-fetched detail. |
| `set_github_pull_request_labels` | REST `PUT /issues/{n}/labels`. |
| `list_github_repository_assignable_users`, `list_github_repository_labels` | REST `/assignees` (cap 300) and `/labels` (cap 1000). |
| `get_github_failed_check_log { owner, repo, jobId, runId, headSha }` | REST `/actions/jobs/{id}`, then its annotations and the end of its log if the job is of that run and commit. Answers an unreadable log with `unavailableReason`. |
| `rerun_github_pull_request_failed_checks` | Re-reads the head commit's checks, checks each failed run's `head_sha`, then REST `POST /actions/runs/{id}/rerun-failed-jobs` per run. Returns the runs GitHub accepted, the links of the failed attempts they replace, and the runs it refused. |
| `fix_github_pull_request_checks { …, projectId? }` | Starts, or finds, the environment that fixes the head commit's failed checks. See [Failing checks](#failing-checks). |

GraphQL is used only where REST has no equivalent: search with head/base refs
and check rollups in one request, viewed state, review threads, draft
toggles, thread replies and resolution. `githubGraphql` turns the `errors`
array of an HTTP 200 into a `GitHubApiError` with a REST-style code.

## Mapping rules

- **Reviewers.** Reviews are read oldest first. A user's state is their latest
  approval, change request or dismissal; otherwise `commented`, or `pending`
  for an unsubmitted review. The PR author is skipped. Users and teams still
  in `requested_reviewers`/`requested_teams` have `requested: true`.
- **Checks.** Check runs and legacy statuses are merged one per name (check
  runs win). The rollup is `failure` if any check failed, timed out, was
  cancelled or needs action; then `pending`, `success`, `neutral`, or `none`.
  A token that cannot read checks yields an empty list, not an error, and sets
  `checksUnreadable` on the detail. A failing check run's summary carries its
  output's title and summary on one line of at most 500 characters.
  `githubActions` marks check runs of the GitHub Actions app (`app.slug`).
- **Mergeability.** `mergeable_state` maps directly (`has_hooks` → `clean`,
  missing → `unknown`); closed, merged and draft PRs are `unavailable`.
- **Files.** GitHub's bare-hunk `patch` is parsed with `parseUnifiedPatch`.
  A file is `patchAvailable: false` when GitHub omits the patch (binary or
  too large), when it renders more than 3000 rows, or once the response has
  used 40 000 rows. Pure renames and copies with no changes are available
  with no hunks. A file left out only for those response bounds, whose patch
  has at most 10 000 rows, is also `patchDeferred: true`; the renderer loads
  it on its own with `get_github_pull_request_file_patch`, whose per-file cap
  is 10 000 rows. The renderer requests deferred patches only when the
  list includes the base branch and SHA. The backend checks both before and
  after reading mutable file pages, along with the head SHA.

## Changing the target branch

In the panel and expanded tab, the PR author or a repository writer can
select the current target of an open PR, search branches and confirm a new
target. The picker offers exact entry if the branch list fails or is
truncated. GitHub enforces permissions and branch existence. A fork's
source branch can share the target's name. Project defaults stay untouched.

Pressing Enter keeps a valid typed name when the list is partial or failed,
rather than swapping it for the one listed branch that contains it.

A retarget and a draft, ready or close/reopen change never overlap for one
PR: each replies with a whole snapshot that could carry the other's old
base, so the store refuses the second and the header disables its controls.
Merging and retargeting exclude each other the same way.

After GitHub confirms the change, the viewer:

- shows the confirmed target and marks mergeability unknown, so Merge stays
  disabled until a detail snapshot arrives. A label or reviewer edit that
  discards that read retries it once the edits settle.
- drops the cached diff and its file patches, then reloads the files, so the
  Code tab never offers viewed marks or comments on the old comparison. A
  failed reload shows the error with a retry.
- patches cached list rows and re-reads every list of that repository that
  holds the PR or uses a `base:` qualifier, plus any list read already in
  flight, so a read that began before the write cannot publish the old
  target and GitHub recomputes base-filtered membership. GitHub's search
  index can lag briefly behind the change.

`expectedBaseRef` is a check, not a guarantee. GitHub's update has no
expected-base precondition, so an edit landing between the uncached read and
the PATCH is overwritten (last writer wins). The read runs immediately before
the write to keep that window short.

## Failing checks

A pull request with failed checks offers **Fix with agent** in two places: the
row menu in the list (right-click, or press and hold on a touch screen) and the
failing marker at the top of the viewer, which shows on every tab. The marker's
menu also lists the failed checks and offers **Re-run failed jobs**. A failed
GitHub Actions check opens, in the Summary tab, to its failed steps,
annotations and the end of its log. A check from any other CI system keeps its
summary and link: it has no log and no re-run here. The reporting app decides
which it is (`githubActions`), because any system can link to an Actions job.

`checkFixBlockedReason` (`@orkestrator/protocol/github-pull-request-checks`)
decides whether the action is available and words the reason. The menus and the
backend both call it, so a stale menu cannot start what the backend refuses:
a closed pull request, one from a fork, a repository that is no project here,
or no failed check.

### Reading failed logs

`git/github-failed-checks.ts` is the only reader of failed checks. The viewer
and the launch use it, and anything else that needs a failed log should too.

- It keeps the failed steps' last lines, not the whole log, within
  `FAILED_CHECK_LIMITS`. `truncated` means lines of a failed step are missing;
  steps that passed are always left out.
- A check's link is set by whoever created it, so the job's own record must name
  the linked run and the pull request's commit before its steps, annotations or
  log are read. Otherwise the log is unavailable and only the link is kept.
- A log longer than the 20 MiB download limit is unavailable: its end, where the
  failure is, was not read.
- It never throws for a log GitHub refused, expired or did not send in time. The
  result then has `unavailableReason` and still links to the job.
- Log text and annotations are never logged by Orkestrator.

### Re-running

Only the failed jobs of the head commit's own workflow runs are re-run. GitHub
reports the old attempt for a while after it accepts the request, so the
renderer's store shows exactly the attempts the backend returned as pending
until GitHub reports a new attempt, for at most `RERUN_CHECKS_PENDING_MS`. A new
attempt that has already failed stays failed.

### Starting the fix environment

`check-fix/launch.ts` owns the launch, so a closed tab does not lose it.

- **One per commit.** Concurrent requests for a pull request share one launch.
  A request for another project of the repository waits for it, then gets the
  environment and the project that owns it.
  The environment's `controlRequestId` names the pull request and commit, and an
  environment that already has it is returned as `existing`; the renderer offers
  to open it. A new commit can have its own environment.
- **A failed start.** When the environment's start or setup failed before its
  agent had a session, asking again starts the same environment with a first
  message built from the failures of now. Once an agent session exists the
  prompt is never sent again.
- **The current commit and attempts.** The pull request is read again after the
  logs. If the commit moved or other attempts fail, everything is read again, a
  bounded number of times. If nothing fails any more, no environment is created.
- **Unreadable checks.** When the credential cannot read the checks and none is
  known to fail, the launch and the re-run report the missing access instead of
  "no failing checks".
- **Settings.** The project's usual agent, model and environment type.
- **Linking.** The environment stores the pull request's URL, so the PR monitor
  tracks its checks. It keeps its own branch name. Branch deletion is checked
  against that name, so the pull request's branch never counts as one that
  Orkestrator created and may delete.
- **Other environments.** Those on the same branch or linked to the same pull
  request are named in the prompt and to the user, because they must pull the fix.

The first message (`check-fix/prompt.ts`) names the pull request, the failed
checks, jobs and steps, and gives the end of each log. Logs share one size
budget and all other text about the checks shares another
(`CHECK_FIX_PROMPT_LIMITS`). Text from CI sits inside a
boundary with a random id and is marked untrusted. The agent is told to
find the cause, to say so when a failure is unrelated or intermittent instead of
weakening the check, to bring in new commits before pushing, and to push to the
pull request's branch without force.

## The Code tab

`PullRequestCodeTab` (`apps/web/src/components/pull-requests/`) shows the
files in the order of its path tree (`pull-request-file-navigation.ts`:
directories first, natural sort, single-child directory chains folded into
one row). The tree sits beside the diffs at 640px and wider and starts open
there; narrower, it stacks above them and starts closed. The toolbar has a
path search (every space-separated term must occur in the path or previous
path) and Unviewed and Unresolved filters. While any of them is active the
tab says how many files it shows and hides, and the tree temporarily shows every
directory open with its toggle disabled. The viewed count always covers the whole pull request.

- **Selecting a file** in the tree, or **Next unviewed** (the next file after
  the selected one that is not viewed, wrapping), expands it, reveals it in
  the tree, scrolls it into view and, if its patch is deferred, loads just
  that patch.
- **Next unresolved conversation** walks unresolved threads on the shown files
  in tree order, then by line (outdated last), wrapping, and focuses the
  thread. In a deferred file it waits through comparison recovery so it lands
  on the thread's current line when available. Hiding or collapsing the file
  cancels a pending jump. Both navigation buttons reveal the selected tree row.
- **Per-file patch state** lives in `pullRequestsStore.filePatches`, keyed by
  pull request, head SHA, base branch, base SHA and file path. A
  `head-moved` answer means either side changed and joins or starts a shared
  file-list refresh. The reader's explicit request follows the new comparison
  once. A new file list drops obsolete patches, including results arriving
  after that list. The cache evicts the oldest patches to stay within 40
  entries and 60 000 rows. Loading an evicted patch takes another file action.
- **Expand all** expands the shown files without fetching deferred patches;
  each shows **Load diff**. Only a single-file action (expanding one file,
  selecting it, a next-button jump, Load diff, Retry) starts a read, so a
  large pull request never fans out into one GitHub request per file.
- Conversations on unavailable or empty diffs are listed under the file.
  Unsent inline comments and replies survive filtering, collapsing files, and
  refreshing deferred patches while the Code tab is open. An inline draft
  keeps the commit and line captured when it was opened.

## Conditional-request cache

The viewer polls the visible pull request about once a minute. REST GETs used
by detail, timeline, repository lists and the PR record go through a bounded
LRU cache of ETag plus parsed body (200 entries, 16 MB, 1 MB per entry). A
revalidation sends `If-None-Match`; a 304, which GitHub does not count against
the rate limit, returns the cached body. Keys are a SHA-256 of the token and
URL, so the raw token is never stored. File pages and GraphQL requests are not
cached. `resetGitHubPullRequestCache()` clears it, and every function accepts
`{ fetchImpl, cache }` so tests inject their own.

## Where an in-app pull request link opens

Every in-app pull request link goes through `apps/web/src/lib/pull-request-opener.tsx`.
Without a surrounding `PullRequestOpenerProvider`, `openPullRequestInApp` opens
the pull request as a tab of the right-hand files panel (the PR pane) for
whatever the main view shows now: the selected environment, or the selected
project's root checkout (`project-root:<id>`). It never changes the selected
project or environment, the project board tab, or a pane tab, so closing the
panel leaves the user where they were. `openPullRequestUrl` wraps it for URL
call sites.

- **Surfaces.** Transcript, mail, Linear, GitHub issue and coordinator
  Markdown (`MarkdownLink`), Kanban comment links, terminal links (the
  default modifier click; adding Shift opens GitHub), the action bar's View
  PR, the pipeline's Pull request step, Multi Review's PR node, and links
  inside a pull request opened in the main area.
- **Modal hosts.** The agent mail sheet and the Kanban ticket dialog cover
  the PR pane, so a pull request that opens in the pane closes them (the
  ticket dialog only when it is not being edited). Ticket-section Markdown
  and comments share that policy. While editing, PR links open in the external
  browser so unsaved changes remain available in the dialog.
- **Hosts with their own tabs.** Inside the files panel a linked pull request
  opens as another panel tab. The project's Pull requests page also routes list rows and nested links to
  the right-hand pane, preserving its selected main-area tab.
- **Another project.** The PR pane shows any GitHub pull request by
  owner/repo/number, so a pull request from another project opens in the
  current view's pane; the selection does not follow it.
- **Another machine.** Under another node's workspace this window's selection
  is cleared and the workspace has its own panel, so links inside it open in
  that workspace's pane, and the window's own links fall back to the browser.
- **Fallback.** A URL that is not a `github.com` pull request, or a view with
  nothing selected to host the pane, opens in the browser as before. An initial
  detail-load failure also opens the original link externally once; subsequent
  retries and polling failures do not repeatedly open the browser.
  Cmd/Ctrl-click and every "Open on GitHub" action always open the browser.
- **Wrong owner.** When GitHub answers "not found" for a link that names the
  project's repository under another owner (an agent guessed it), the error
  names the project's repository and offers the same number there instead of
  the credentials hint, and the browser is not opened. A different repository
  name keeps the ordinary error. While the projects are still loading the
  browser fallback waits, because the offer may yet apply. The link itself is
  never rewritten.
- **Native window.** Opening and closing the pane is renderer state only: the
  desktop main process sees no window focus or blur, no focus, show or raise
  call, no new window or view and no `shell.openExternal`.
  `e2e/agent-testing/pull-request-pane-electron.spec.ts` (in
  `mise run test:agent:electron`) checks that against the real app, and also
  that the main view and the view Chromium focuses are unchanged. It checks
  OS key-window focus only where the desktop session lets Electron become key;
  a locked macOS console never does (todo 1170) and the spec then records a
  `native-focus` annotation.

## Environments

After a merge, target change, close or reopen from the viewer, the backend asks the PR
monitor (`requestPrMonitorRefresh`) to re-check every environment whose stored
`prUrl` is the same pull request. This is detached and best effort; it never
delays or fails the GitHub action.

A pull request link of the project's repository that a coordinator renders or
opens is also watched for status changes until it settles, read through
`getGitHubPullRequestStatus` and the same conditional cache (a 404 or 410 triggers
`confirmGitHubPullRequestDeleted`; issue-endpoint 404s remain ambiguous even when
repository metadata is readable); see
[Watched pull requests](coordinator.md#watched-pull-requests).

### Environments of an open pull request

The pull request header (`PullRequestHeader.tsx`) has a line under the branches
naming each environment that recorded the pull request
(`PullRequestEnvironments.tsx`, matched in `lib/pull-request-environments.ts`):

- **What matches.** The owner, repository and number the environment recorded,
  compared without regard to case. A branch name or title never matches.
- **Where it is read.** This machine's environments from `prUrl` in the window's
  own store, once their project's list was read; another machine's from `prRef`
  in its node summary. GitHub is not asked. A machine that predates `prRef`
  sends none, so its environments are not named.
- **`prRef`.** The machine that owns the environment parses the stored URL and
  sends the checked owner, repository and number (at most 100 characters each
  for the names), only on a summary read. The receiver checks and bounds it
  again (`boundedGitHubPullRequestRef`).
- **Where the URL goes.** The stored URL is free text that could hold more than
  the reference. The snapshot rows a command node reads from another machine
  (`get_environment_snapshots`) are that machine's full list rows, so they still
  carry `prUrl` beside `prRef`. The command node drops it when it projects them
  (`toNodeEnvironmentSummary`): the node summary it keeps and serves to clients
  has `prRef` only.
- **What it shows.** The environment's name and, while the window knows more
  than one machine, its machine's. Newest activity first. A narrow header names
  the first with a count that opens the rest; a wide one names three. No match,
  no line. Names are cut to fit and are whole in the tooltip.
- **Opening.** [`openEnvironmentLink`](environment-links.md): navigation only,
  it never starts the environment. The right panel changes only once the
  environment is on show: at once on this machine, and on another when that
  machine has confirmed it (the link's `onOpened`), so a refused link leaves the
  selection, the panel and its tabs as they were. The panel keeps the pull
  request open beside an environment of the same machine. Another machine's
  workspace has its own panel and GitHub credential, so the pull request is not
  carried there.
  On a phone the panel closes, because it covers the environment.
- **Not a link.** The environment already on show; it also says when it is being
  deleted, its deletion failed or its machine is not connected. Any other in one
  of those states is a disabled link that says why. A failed deletion keeps its
  tombstone, so the failure is read before it.

### Telling the open tabs about a merge

When an environment's pull request merges, however it was merged (the Merge PR
button, auto-merge, or on GitHub), each of the environment's open agent tabs
that takes injected mail is sent one workflow notice
([`git/pr-merge-tab-notices.ts`](../../apps/backend/src/core/git/pr-merge-tab-notices.ts)).
It is agent mail. The transcript draws it as one quiet pull request line
(`PR #42 updated · merged`, resource
`watched-pull-request`, state `pr-merged`), and a busy tab gets it once its turn
ends. The text says the branch merged and that no reply is needed: an agent
with nothing waiting on the merge acknowledges it and says nothing, and one
holding a step until the merge takes that step and reports it.

It is sent exactly once per merge. `updateEnvironment` sets the backend-private
`prMergeNoticePendingUrl` in the same write that records `prState: "merged"`
(and drops it if the PR is replaced or reopened); the PR monitor's terminal
follow-up (`resumeTerminalEffects`) sends the notices and clears it. Each tab's
mail request id comes from the environment, tab and PR, so a retry after a
crash replays rather than resends. A completion receipt saved with each mailbox
outlives mail retention; retries never re-admit a pruned successful notice.
Retryable failures (including mailbox capacity) leave terminal repair unsettled
for the monitor’s bounded backoff. Admission checks the current merge identity
and deletion intent after asynchronous preparation, before publishing mail. A merge recorded before the marker existed
is never announced, an environment being deleted after its merge (Merge &
Cleanup, or a delete) is skipped, and build pipeline workers are left to their
pipeline. Turning agent messaging off drops a pending notice.

## The Merge PR button

While the pull request is open the action bar shows one **Merge PR** button
beside the separate **Auto-merge** toggle. Its label never changes (except
"Merging..." while a merge runs); its colour says where the PR stands:

- **Green**: GitHub reports the PR can be merged.
- **Green with a spinner**: GitHub is still computing mergeability
  (`hasMergeConflicts` is `null`). The button stays clickable.
- **Red**: the PR has merge conflicts.

Hovering, focusing or pressing the Merge PR button warms the dialog's code.
A click opens the Merge PR dialog (`MergePrDialog`). Under its heading, and in
the confirmation for a branch that is not the project's target, it names the
pull request by number and title (`MergePullRequestLink`). That line is a link
to the pull request's page on GitHub, which always opens in the browser and
leaves the dialog open. The link is rebuilt from the parsed URL, and a URL that
is not a github.com pull request is shown as plain text. The title comes from the PR monitor (`prTitle`, read by
the lookup that reads the PR's state, so it costs no extra GitHub request) and
is left out until the monitor has it. The dialog offers these actions:

- **Merge PR** and **Merge & Cleanup** merge now. Both are disabled, with the
  reason shown, while GitHub is still checking, when the PR has conflicts, while
  the environment is not running, or during a merge.
- **Resolve** launches conflict resolution with the action default (below);
  **Choose agent…** opens its configure dialog. Resolve is disabled once GitHub
  reports no conflicts.
- **Auto-merge & Cleanup** is always offered: it arms auto-merge with cleanup
  (see [Auto-merge](#auto-merge)), so the PR merges when ready, conflicts are
  resolved as needed, and the environment is deleted afterwards.

Right-click, long-press or `⌘⇧U` on the button still opens the Resolve
configure dialog directly while conflicts are possible (conflicts or still
checking). There is no separate Resolve or "Checking mergeability" button.

## Resolve launches

The Merge PR dialog's Resolve option, the Resolve configure dialog and the
`⌘⇧U` shortcut request `pr.resolve` through `start_git_workflow`. It calls `launch_native_agent_job` with `tabReuse`. The backend, not the renderer,
chooses the tab (`native-agent/job-tab-reuse.ts`), because it owns the layout, the
session and the queue:

- A Resolve tab is one whose job recorded the completion action. Every job launch
  with a `completionAction` writes it to the tab as `jobCompletionAction`. A title
  is not evidence: tabs can be renamed, and any tab can be called "Resolve".
- Of several, the session updated last is the one considered. If it cannot take a
  prompt, the button opens a new tab; it does not fall back to an older one.
- An idle tab gets the prompt straight away, under the same exactly-once dispatch
  as a new launch. A provider refusal opens a new tab. An `unknown` outcome does
  not, because the prompt may be running.
- A running or blocked tab, or one with prompts already waiting, gets it through
  the durable prompt queue, so it runs when that work ends and overtakes nothing.
  It never steers or interrupts. Repeated submissions with the same request key join the original run. As with
  any queued prompt, a draft holds delivery only while its composer has focus
  in the active tab and environment.
- `NativeAgentService.promptReadiness` answers `unavailable` for a missing
  session, a tab being closed, a parked dispatch or queue, and a provider session
  that is gone. A failed session with an ordinary backlog is also unavailable,
  because its queue cannot recover a terminal provider error. An empty failed
  session takes the next prompt directly, as it would from the composer.
  Unavailable existing tabs or provider refusals normally open a new tab.
- With no Resolve tab open, a build pipeline's own Resolve Conflicts session is
  reopened as the Resolve tab before anything else
  (`native-agent/job-pipeline-resolve.ts`): the newest `resolve-conflicts`
  session of a `complete` or `failed` pipeline in the environment, not one still
  running, on an enabled agent the launch may reuse. Its provider session is
  adopted under a new tab with the completion action, so the prompt continues
  that conversation instead of starting another. A session the provider no
  longer has, or an adoption failure, leaves the launch to open a new tab.
  If adoption succeeded but the resend is unavailable or rejected, the launch
  reports rejection and keeps that tab for inspection and retry; it does not
  open a duplicate beside it.
- A plain toolbar or operator CLI press reuses the open Resolve tab whatever
  its agent (`any-agent`), keeping that tab's model, and follows an identical
  earlier request instead of queuing it again. Choosing the agent, model,
  reasoning or speed in the dialog reuses only a tab of that agent
  (`same-agent`) with that selection. The operation tracks the actual tab,
  the selection that tab runs and any queued dispatch. One Resolve runs per
  environment at a time, across clients.
- The tab limit stops Resolve only when no Resolve tab is open. If the open one
  turns out unusable on a full tab bar, the new tab is refused with the limit error.

The PR refresh needs nothing specific to reuse. Arming is per environment and
stays armed while GitHub reports conflicts, and an accepted dispatch records
`working`, so the turn that follows has its own completion edge whether it came
from a new tab, a resend or the queue. A queued prompt can run after the turn
before it already cleared the conflicts. That disarms the refresh, and only the
regular PR poll sees the extra turn, which is fine because there is no stale
conflict state left to clear.

Delegated Control MCP credentials always get a fresh tab. Auto-merge and
a coordinator's `resolve_conflicts` for a worker can reuse any enabled
Resolve agent. Older tabs without the completion marker are ineligible.

## Ready to merge

An environment whose pull request waits only for the user to merge it has a
shimmering name in this machine's sidebar row, search results, and the mobile
title, which is the only title that names the
environment. The desktop title bar names only the project, so it has nothing
to shimmer. One rule decides "ready" for every surface:
`evaluatePrMergeReadiness` in `packages/protocol/src/pr-merge-readiness.ts`.

Ready means all of:

- The PR is `open`, and `mergeable` reported no conflicts.
- GitHub's merge state is `clean` (`mergeStateStatus` `CLEAN` or `HAS_HOOKS`,
  not a draft). GitHub derives it from branch protection, so it already covers
  required reviews, required checks and an up-to-date base. `unstable` (a
  non-required check failing or still running) is not ready while
  Settings → Version control → Auto-merge → **Require checks to pass** is on
  (the default). Off, GitHub's checks do not decide, and the Merge PR
  button and PR views show the failing check themselves.
- While that setting is off, the environment's own build pipeline or Multi Review
  is not still working and did not fail (`prPipelineResult`,
  [merge decisions](merge-decisions.md)). A pull request none of them tested is
  ready.
- While that setting is on and the monitor has a check rollup, nothing in it is
  failing or pending.
- The credential Orkestrator merges with is not known to lack push, maintain
  or admin on the repository (`viewerCanMerge`, below). An unknown permission
  does not block.
- The reading is fresh. For this machine: the PR monitor mirror is `current`,
  the backend has answered a check for this exact PR since polling last started
  or resumed (the first answered check is announced once for this), the latest
  check did not fail (a rate-limited poll shortly after a confirmed reading
  does not count as failing; see below), both monitor and environment report
  no conflicts, and the environment can be polled (local, or a running container). The monitor half
  of that is `isPrReadingConfirmedByMonitor`. For another machine: the machine
  is connected, its summaries are `current`, and the summary carries
  `prMonitorConfirmed`, which the leaf computes with the same
  `isPrReadingConfirmedByMonitor` against its own monitor. Transport freshness
  alone cannot establish PR-reading freshness, so a leaf that predates the
  field never shimmers on a command node.

The PR monitor already asks `gh` for `mergeStateStatus,isDraft` in its normal
lookup, so readiness costs no extra GitHub request. It persists the result as
`prMergeability` on the environment, in the viewer's vocabulary above. Storage
clears it whenever `prUrl` changes. Node summaries relay `prState`,
`prHasMergeConflicts` and `prMergeability`, so a command node can display a
leaf's last persisted PR state, and which pull request it is as `prRef`
([Environments of an open pull request](#environments-of-an-open-pull-request)),
never the PR URL.

An unknown `--json` field makes the whole `gh` lookup fail, so every `gh` the
monitor runs must accept `mergeStateStatus` and `isDraft`, including the one
inside the container image (Debian's apt `gh`, unpinned; 2.46.0 lists both).
The same lookup reads `title`, for the Merge PR dialog.
The `mergeStateStatus` mapping (`mergeabilityFromMergeStateStatus`) is pinned
by fixture tests. Live GitHub has confirmed `DIRTY` and `UNSTABLE` (with a
non-required failing check); merged PRs return `UNKNOWN`, which is not ready.

### When GitHub rate-limits the monitor

Every `gh` call the monitor makes draws on the GitHub user's budget (5,000
GraphQL points an hour, shared by every token, app, agent and machine signed
in as that user), so a busy account can run it dry. The monitor batches open
PRs into one query per credential and polls quiet PRs every two minutes to
spend less (`commands/pr-monitor-batch.ts`). A container's PRs join the
host's batch when the host's credential can read them, and otherwise one batch
per container that runs in that container with its own credential, so a
container with several open PRs shares a normal poll phase, allowing one batch
`docker exec` per poll round once its membership is warm. Interactive refreshes
request fresh readings. Container polls give host settings and the host query
one second to answer before falling back. A batch selects check contexts (up
to a page of 100 per PR) only for members due a rollup: the PR whose caller
asked for one, and others whose last rollup reading is at least 50 seconds old
(the one-minute rollup interval less the ten seconds a shared reading stays
usable). A round with no member due a rollup selects none, and a reading
without contexts never answers a rollup request. A GraphQL field error leaves its
alias’s rollup unavailable, so the container can read the requested checks
with its own credential.
Cold permission and required-check lookups can add their own reads. Container
credential rotation clears readings and exclusions for that container. When GitHub still refuses:

- The refused scope (the host's local `gh` credential, or one container)
  cools down. With no retry timing from `gh` the cooldown is two minutes,
  doubling for each further rate limit in a row up to 30 minutes; a check that
  GitHub answers resets it. User refreshes and pending intents still ask for
  their own credential. A container skips a rate-limited host batch during
  its cooldown and continues with the container credential.
- Checks already queued for a detection slot when the limit arrives wait out
  the cooldown instead of asking, and the held checks resume spread over 30 s
  rather than all at once, so one refusal does not become a burst.
- A refused poll does not withdraw a reading GitHub confirmed in the last 15
  minutes (`rateLimitGraceMs` in `git/pr-monitor-policy.ts`): a refusal is not
  evidence that the PR changed, so the green and red names stay. Past the
  grace, the deferred refusals count as failed checks and the reading is no
  longer confirmed until GitHub answers again. Ordinary failures count at
  once. Auto-merge is unaffected: it already requires a reading started in
  the last 60 s.

### When GitHub cannot be reached

A check that times out, or whose output names a network failure (`gh`'s
"error connecting to api.github.com", a DNS or TLS failure), holds the
background checks of its network scope: the local environments whose PRs are
on the same GitHub host (they share the host's network), or that one container's
PRs on that host. The host is part of the scope because a GitHub Enterprise
host can be down while github.com answers; an environment with no PR URL yet
has a scope of its own. The hold is 30 s, doubling for each further such
failure in a row up to five minutes (`networkHoldMs` in
`git/pr-monitor-policy.ts`), and works like the rate-limit cooldown above: queued
checks and agent-completion wakes wait it out, held checks resume spread over
30 s, and user refreshes and pending intents still ask. A rate limit met during
a hold keeps its own cooldown and does not lengthen the hold. A check that
started after the hold began and that GitHub answers ends it at once, and the
checks the hold had already put off resume then (with the same jitter, still
waiting out any rate-limit cooldown) instead of at its old deadline; a check
already in flight when the outage was found does not end it. Without the hold,
every monitored environment found an outage (a laptop waking from sleep, say)
on its own, and each attempt counted as a failed `pr-detection` job.

A finished environment (its PR merged or closed) keeps a slow branch discovery
so a replacement PR on the same branch, or the old one reopened, is still
found. Its period starts at 5 min and doubles for each hour since the monitor
settled the PR, to at most 40 min (`terminalDiscoveryInterval` in
`git/pr-monitor-policy.ts`). Local finished environments on one GitHub host
fall due on one grid (`terminalDiscoveryScheduleGroup`). An aliased
`gh api graphql` lists checkout branches whose own deadlines fall within the
reading window (`commands/pr-branch-discovery-batch.ts`). A branch with a fresh
reading or a live query uses that result. Ambiguous checkouts, omitted branches,
failed queries and explicit refreshes use the ordinary `gh pr list`. Rate
limits and timeouts from the query reach the monitor's cooldown as before.
Container environments are not batched here and keep their own discovery, at
the same lengthening period (network-bytes 2029).

An environment without a pull request is not polled: the end of an agent's turn
looks once. The exception is one whose newest build pipeline stopped (failed or
paused) in its pull request step, for example because the machine's GitHub
sign-in had expired (`environmentsAwaitingPullRequest`). Nothing else would
notice a pull request that a person opens from its branch afterwards, so the
monitor looks for one (`awaiting-pr`): after 1 min, the period doubling for each
hour in which nothing happened, to at most 15 min. A check that fails is tried
again after at most 5 min, however long ago the build was, and each one reads the sign-in anew, so a renewed
sign-in needs no restart. Clients hear of the search only once it finds
something. A reused branch can also list a pull request that merged or closed
before this build. It is this build's only when its last commit is the one the
checkout is on; otherwise it is ignored, because its merge would close the
ticket, and the search goes on. It ends with the pull request, or when the pipeline runs again. A
cancelled build and one that only pushes its branch are not searched for.

While the pull request or conflict step runs, it records its own verified
reading and the monitor's is not applied. Once the pipeline stopped there, the
monitor's is.

When `gh` in a container cannot list its branch's pull requests, the host's `gh`
is asked about the same branch of the project's repository. The container may
have no sign-in, or one the host has renewed since. A rate limit is waited out
instead.

An environment stops being monitored as soon as its deletion begins, when the
tombstone is written, not when its record is removed: the steps in between take
its worktree and container apart, and a check run against what was left failed.

### Merge permission

The `gh pr view/list --json` lookup has no viewer permission field, so the
monitor asks `gh api --hostname github.com repos/{owner}/{repo} --jq
.permissions` through the environment's own runner (host `gh` in the worktree,
or `gh` inside the container), the credential Merge uses. "May merge" is push,
maintain or admin, as in `loadViewerIdentity`. `PrViewerPermissionCache`
(`apps/backend/src/core/git/pr-viewer-permission.ts`) keeps one answer per
credential scope (the host login, or one container) and repository for an hour,
so an open PR costs at most one extra request per repository per hour. A failed
lookup is unknown and is retried after ten minutes. A merge that fails with a
permission-shaped error (`HTTP 403`, "does not have the correct permissions")
clears that entry, so the next check asks again. The answer is runtime monitor
state (`viewerCanMerge` on the monitor entry), not persisted.

Push access does not prove a ruleset lets this user merge, and a revoked
permission keeps the shimmer for up to an hour.

### Relayed monitor health

`get_environment_snapshots` with `includePrMonitorHealth: true`
(`NODE_SUMMARY_ENVIRONMENT_READ_ARGS`, sent by the command node's summary
reads) adds `prMonitorConfirmed` and `prViewerCanMerge` to each environment
from the node's announced monitor state. That form is never answered
`unchanged`, because the environment manifest revision does not cover runtime
state. When the monitor-side inputs change (first answered check, a failing
check, recovery, a different PR, conflicts, permission, removal) the node
announces a content-free `environment-pr-health` resource change for the
environment and its project; the command node re-reads that project's
summaries. Inputs on the environment record announce themselves when written.
Reconnects and the 60 s summary reconcile cover a missed hint. The hint and the
node summary never hold the PR URL; the summary has its owner, repository and
number as `prRef`
([Environments of an open pull request](#environments-of-an-open-pull-request)).

With confirmation relayed, another machine's rows show both the green ready
and the red conflicts signal in the remote sidebar; search and the mobile
title show ready.

### Name shimmer colours

The same names shimmer in one of three colours, chosen by
`environmentNameSignal` (`apps/web/src/lib/environment-name-signal.ts`):

- **Yellow** (`.needs-answer-name`): the agent is `waiting` on the user, the
  state that also pulses the row's status marker yellow. It outranks both pull
  request colours, because the agent stays blocked until answered. Remote
  sidebar rows show it from the leaf's live relayed activity.
- **Red** (`.merge-conflicts-name`): `evaluatePrMergeReadiness` reports
  `conflicts`. Freshness is the same as for ready, except that monitor and
  environment must both report conflicts, so a stale reading shows no red.
  Another machine's rows show it once the leaf confirms the reading.
- **Green** (`.merge-ready-name`): ready to merge, as above.

The effect is the shared `.text-shimmer` utility (`apps/web/src/index.css`)
with each signal's colours (`EnvironmentNameShimmer`). The name keeps its own
colour and bands pass over it without a pause, the next entering as the last
one leaves. Under `prefers-reduced-motion` the name
holds the band's colour still and a small icon appears (merge, merge conflict,
or question). Under forced colours the sweep is removed. The row's
`aria-describedby` reads "Ready to merge", "Merge conflicts to resolve" or
"Waiting for your answer", and so does its hover card.

## Auto-merge

The **Auto-merge** toggle in the action bar's PR section (shown while the PR
is open; the ticket view's pull request bar has the same toggle) and the
**Auto-merge & Cleanup** option of the Merge PR dialog (also offered from the
ticket view's Merge button) set the environment's
durable `autoMerge` flag through `set_environment_auto_merge`. While the flag is on, the sidebar row shows a
white merge icon to the right of the environment name. Turning it off stores an
explicit `false`, because renderers merge environment records field by field.

The merging is done by the backend, not the renderer, so it keeps working with
no window open and resumes after a restart. `PrAutoMergeController`
(`apps/backend/src/core/git/pr-auto-merge.ts`) subscribes to the PR monitor's
in-process events and re-evaluates an environment on each announced reading.
Switching the toggle on asks the monitor for a fresh check, and only a reading
that started after the switch can authorize the first action. A merge is
pinned to the head the check rollup was read for, so a monitor check woken by a
user refresh or an agent completion always reads the rollup, even inside the
one-minute rollup throttle. Otherwise the refresh that turning auto-merge on
requests would publish no head, and a PR that was already ready would wait up
to a minute for the next throttled read. `decideAutoMerge` uses
`evaluatePrMergeReadiness` with the same freshness rule as the green shimmer
(`isPrReadingConfirmedByMonitor`):

- **Ready**: it runs `merge_environment_pr` exactly as the Merge PR button does
  (squash, delete the branch). The Merge PR dialog also
  offers Auto-merge & Cleanup, which deletes the environment after confirmed
  merge (including a merge performed externally). Closed PRs do not trigger cleanup.
  Automatic cleanup stays in `autoMergeCleanup` until confirmation, then
  becomes `cleanupAfterMergeRequestedAt` for recovery; failed or pending
  attempts do not create a manual cleanup request. Turning auto-merge off or
  turning plain Auto-merge on with the toggle withdraws automatic cleanup. Independent manual
  Merge & Cleanup requests remain durable. Options cannot change during a merge.
- **Conflicts**: it launches the Resolve agent through `launch_native_agent_job`
  with the `resolve` action default, the PR's base branch, and the
  `refresh-pr-after-agent-completion` completion action, without taking focus.
  That action arms `prRecheckAfterAgentCompletionArmedAt`, which the monitor
  clears only once GitHub stops reporting conflicts. While it is armed no
  second Resolve is launched. The controller records a durable completion
  time once the Resolve has ended: on the completion edge of a confirmed
  automatic turn, or, for any Resolve including one pressed by hand, once
  every open Resolve tab has settled (`resolveTabsSettled` in
  `git/pr-auto-merge-resolve-settled.ts`: nothing queued, in flight, unconfirmed
  or still running). Work resuming in a Resolve tab restarts the settle window.
  A conflict reading must start at least 30 seconds after completion. Before
  retrying, the controller checks the outcome of the turn the token waits on
  (`resolveOutcomeRequestId`, set by every claim and kept when auto-merge is
  turned off and on, until the token is consumed or replaced), including Stop
  markers. A usage-limit resend carries the same work, so the latest request
  of that lineage answers. Without a recorded outcome, one provider status
  read settles it (`NativeAgentService.sessionTurnOutcome`) and records it; a
  read still in progress waits for the next reading. An interrupted, failed
  or unconfirmed turn turns auto-merge off with an explanation. A token armed
  without a request, by an older client, is judged by its settled tabs alone.
  A pending question holds the turn open. The controller then independently
  reads the open PR again. It compares the head and base commits the monitor's
  PR detection reported (`detectedHeadSha`, `baseSha`), which a throttled or
  failed check-rollup read does not withhold; while either is missing it says
  so in the auto-merge error rather than waiting silently. If the fresh read
  disagrees on conflicts, the PR, the base branch or either commit, or the
  monitor publishes a newer reading before the token is consumed, the
  controller waits for a new monitor reading without consuming the attempt.

  A Resolve launch that fails before dispatch rolls back the token and puts
  back the request identity its claim replaced, so the Resolve that owned the
  earlier token still answers for it.

  The conversation that ran the previous attempt
  (`autoMergeResolveLastRequestId`) receives a numbered follow-up explaining
  which remote commits changed, and is preferred over other open Resolve
  tabs. Any other conversation, or a new tab, gets the complete instructions.
  Two consecutive attempts
  that each leave both commits unchanged stop the loop. The three-attempt
  counter resets when both commits move. For older records missing a starting
  base, a changed head still resets it. Ten consecutive conflicting episodes
  stop even a moving target. A clean reading or re-enabling auto-merge resets
  both counters.
- **Merge refused because a branch moved** ("Base branch was modified",
  HTTP 405): a race between the reading and the merge, not a failure. No error
  is recorded and the retry delay does not grow: the merge is tried again after
  the base delay (`PR_AUTO_MERGE_RETRY_BASE_MS`), and a reading that finds
  conflicts the new base brought launches Resolve at once.
- **Merge held because a check only just finished**, with checks required: a job
  that depends on it may not be listed yet. `merge_environment_pr` reads the checks
  once more right before an automatic merge (`commands/merge-checks.ts`) and refuses
  until [the short wait](merge-decisions.md#after-the-last-finished-check) is over. No
  error is recorded, and the merge is tried again after the base delay.
- **Base read again last.** GitHub's merge request pins the head commit, not the
  base branch. So after an automatic merge has read the checks or the reviews, it
  reads the pull request's base once more, and a pull request that points at
  another branch by then is not merged.
- **Anything else** (stale, mergeability unknown, draft, blocked, behind,
  no merge permission, and checks pending or failing when checks are
  required): it waits for the next reading.

The auto-merge toggle names what auto-merge is waiting for, evaluated by the
same rule (`describeAutoMergeHold` in `apps/web/src/lib/pr-merge-readiness.ts`),
in its tooltip. When the wait will not end without someone acting (failed
checks while checks are required, blocked, behind, draft, no merge
permission), the Merge PR dialog also shows a note under Auto-merge & Cleanup
before the user chooses, and choosing it shows a warning toast instead of the
success toast. Waits that end on their own (checks running, GitHub still
computing, Resolve fixing conflicts) stay in the tooltip, except the tests that run before a merge.
Those have a line of their own under the action bar, in the phone's tools menu and in the ticket view's
pull request bar, with their progress or the reason they are on hold
([what a person sees](merge-decisions.md#what-a-person-sees)).

A recorded auto-merge error (`autoMergeError`) shows in the desktop action bar
as a red warning triangle before the toggle (`AutoMergeErrorStatus` in `AutoMergeErrorButton.tsx`).
Clicking it opens the whole message, which stays under the triangle as the
toolbar changes. Tab leaves the message for the toolbar, and a click into an
iframe keeps its focus there. A hidden live region announces the error once. The phone layout shows the message as text on its own row, and the
ticket view's toggle shows it in its tooltip.

Settings → Version control → Auto-merge → **Require checks to pass**
(`global.autoMergeRequireChecks`, on when absent) decides whether GitHub's
checks or the pipeline's own results decide a merge, for auto-merge and
coordinators alike ([merge decisions](merge-decisions.md)). On, every check has
to pass, with a short wait after the last one finished. Off, an `unstable` PR and a failing or pending check rollup count as
ready, and before the merge `PrAutoMergeController` asks the merge decision
service, which may run affected tests first, unless every GitHub check of the commit
[passed already](merge-decisions.md#when-githubs-checks-spare-a-run). Checks required by branch
protection always block, because GitHub reports them as `blocked`, and a
reviewer's outstanding change request refuses the merge. The
setting is per machine and is read on every decision, so a change applies at
the next monitor reading. The green shimmer follows the same setting, so a
green name means auto-merge would merge it, after those tests when some are
needed. Another machine's row follows that machine's setting, relayed as
`prRequireChecks`; for a machine that predates the field, this machine's
setting stands in.

A failed merge or launch is retried after 60 s, doubling up to 15 minutes. A
successful attempt also holds the same PR for 60 s, because a merge GitHub has
accepted but not completed still reads as open and clean. Coordinators cannot
call `set_environment_auto_merge`, as they cannot call `merge_environment_pr`.

After an initial detail-load failure, the fallback also shows an **Open on
GitHub** notification action. This remains clickable when a web browser blocks
an automatic popup after user activation expires. Terminal fallbacks retain the
complete clicked URL, including its path, query and fragment. Reopening a failed
PR waits for the new activation load before deciding whether to fall back.

The project Pull requests page retains its saved main-area tabs. To create one
explicitly, select a PR in the right pane and use **Open pane PR in main area**
in the project's PR tab bar. Ordinary list and transcript links continue to open
the right pane.
