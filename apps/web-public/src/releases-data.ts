/**
 * Plain-language summaries of recent Orkestrator releases, shown on the
 * website's Releases page (`/releases`). The page renders this file as-is and
 * never calls the GitHub API.
 *
 * Adding the next release
 * -----------------------
 * 1. Read the published notes: `gh release list --limit 6` for the tag and
 *    date, then `gh release view <tag>`. When the notes are empty or thin,
 *    read the history instead: `git log --oneline <previous-tag>..<tag>` and
 *    `gh pr view <number>` for the changes users would notice.
 * 2. Add an entry at the TOP of `RELEASES` (newest first) and delete the last
 *    one, so the list keeps exactly five releases.
 * 3. Write for users, not developers. Sort each change into `new`, `improved`
 *    or `fixed`; leave a group empty (`[]`) when nothing fits and the page
 *    omits it. Merge related changes into one line. Never include pull
 *    request numbers (`#1234`), internal to-do or flake ids, file paths,
 *    function names or test-only and CI-only work.
 * 4. `date` is the GitHub publish date (UTC, `YYYY-MM-DD`). `channel` follows
 *    the release kind: a release marked Latest is `stable`, a `-beta` tag is
 *    `beta`, an `-alpha` tag is `unstable`.
 * 5. Run `bun test src/ReleasesPage.test.tsx` from `apps/web-public`; it checks
 *    the order, the count, the links and the wording rules above.
 *
 * The same steps are in docs/development/releasing.md ("Website release
 * summaries").
 */

export type ReleaseChannel = "stable" | "beta" | "unstable";

export interface ReleaseSummary {
  /** Version without the leading `v`, as GitHub names the release. */
  version: string;
  /** Git tag the release was published from. */
  tag: string;
  /** GitHub publish date, UTC, `YYYY-MM-DD`. */
  date: string;
  channel: ReleaseChannel;
  /** One optional sentence of context shown under the version. */
  intro?: string;
  new: string[];
  improved: string[];
  fixed: string[];
}

export const RELEASES_REPOSITORY_URL = "https://github.com/orkestrator-ai/orkestrator-v2";

export function releaseNotesUrl(release: Pick<ReleaseSummary, "tag">): string {
  return `${RELEASES_REPOSITORY_URL}/releases/tag/${release.tag}`;
}

export const RELEASES: readonly ReleaseSummary[] = [
  {
    version: "2.44.0",
    tag: "v2.44.0",
    date: "2027-01-01",
    channel: "stable",
    intro:
      "The first Stable release since 2.40.0, bringing four weeks of Beta changes to everyone; its first start upgrades your database, which older versions cannot open afterwards.",
    new: [
      "One Orkestrator conversation covers all your projects and machines. Ask what is running, how far each build is and what waits for you, or have it pass work to a project's coordinator.",
      "An Alerts tab gathers questions, signed-out accounts, failures and finished work from all your machines. Failures say in plain words what went wrong.",
      "Charts and interactive pages appear directly in an agent's reply.",
      "Agents read your project notes, which now keep a version history and sync between your machines.",
      "When a usage limit stops a Claude or Codex tab, you can choose to continue the work once the limit resets.",
      "Fix with agent on a pull request starts an environment that already has the logs of the failed checks. You can also re-run only the jobs that failed.",
      "Coordinators can work through a whole spec or set of tickets, and can merge pull requests if you allow it. Merging is off by default.",
      "Kanban tickets have numbers and six priority levels.",
      "Experimental: run an Orkestrator worker in Docker and add it as a machine.",
    ],
    improved: [
      "Build pipelines and Multi Review now review and fix first, then run only the tests a change needs, and show how many passed, failed or were skipped. To run everything before each review again, choose Full validation before every review in the project's settings.",
      "The window opens while the app is still starting, clicks and tab switches respond at once, and much less is sent over the network.",
      "Files and folders of any size can be copied between machines, and a copy carries on after an interruption.",
      "A message sent to a working Claude agent waits for its current step. Interrupt and send stops the step at once.",
      "The sidebar lists projects by most recent use. Choose Manual in the sort menu to keep your own order.",
      "Every bundled agent moves to a newer release, including Claude Code 2.1.354, Codex 0.179.0, OpenCode 2.6.6 and Pi 1.11.0.",
      "Update all your connected machines together: some work with a machine on an older version is refused or runs the old way.",
      "If you run Orkestrator as a standalone service set up with 2.40.0 or older, this update needs one manual step because it requires Bun 1.5.0. The full release notes explain it.",
    ],
    fixed: [
      "Creating an environment no longer replaces files that Git tracks with an older copy from the project folder.",
      "Discarding changes affects only the exact changes you previewed, not an edit made afterwards.",
      "Transcripts keep your place while messages change height, also in Safari.",
      "Retry and Restart recover queued messages.",
      "A very long Codex conversation can no longer stop Orkestrator from starting.",
      "Slow machines are no longer reported as unreachable.",
      "The Arch Linux package installs again.",
    ],
  },
  {
    version: "2.43.12-beta",
    tag: "v2.43.12-beta",
    date: "2026-12-31",
    channel: "beta",
    intro: "Changes since 2.43.11-beta.",
    new: [
      "When you let coordinators merge on request, one message can approve up to 20 pull requests, or all those reported ready in the conversation.",
      "Approving a coordinator's update to the project's agent instructions can also merge it. A second button opens the pull request without merging.",
      "The pull request panel shows which environments a pull request belongs to and opens them.",
    ],
    improved: [
      "A message from a worker that needs you is shown straight away instead of waiting for its turn to end.",
      "The merge window names and links the pull request you are about to merge.",
      "A build's list of tests is one compact line in the chat that opens to show the details.",
      "Tests that a machine cannot run, for example because a program is missing, are reported as gaps instead of failures to fix.",
    ],
    fixed: [
      "Transcripts keep your place while messages change height, and stay at the latest message when you are following it.",
      "Automatic merges wait for dependent checks and keep the base branch you approved.",
      "Creating an environment no longer replaces files that Git tracks with an older copy from the project folder.",
      "Restricted containers reach allowed sites at their current addresses, and still start when GitHub's hourly limit is used up.",
      "Terminal sessions are kept when the machine is very busy.",
      "Stopping a Codex turn keeps its last message and error.",
      "Finished one-time timers no longer count towards the limit of 50 schedules.",
    ],
  },
  {
    version: "2.43.11-beta",
    tag: "v2.43.11-beta",
    date: "2026-12-30",
    channel: "beta",
    intro: "Changes since 2.43.10-beta.",
    new: [
      "Files and folders of any size can be copied between machines. A copy carries on after a lost connection or a restart, and takes the direct route between the two machines when there is one. Every machine involved needs this version.",
      "File transfers in the General settings shows each copy's progress, lets you cancel or continue it, and can limit the speed.",
      "Coordinators can show pictures in their replies, such as screenshots and design previews.",
      "Copying a project to another machine lets you browse for the folder instead of typing its path.",
    ],
    improved: [
      "Failures say what went wrong in the same plain words everywhere, and clicking one opens the tab, build or review that failed.",
      "Work cut off by an app update or a restart says so instead of looking like a failure.",
      "Agents get your project notes again when you change them and after their context is compacted.",
      "The project Notes tab has a reading view and a version history, and says when the notes were last saved.",
    ],
    fixed: [
      "Saving project notes no longer discards an unsaved draft.",
      "A failure mark clears once the same work succeeds.",
      "Failed or lost Claude, Codex, Pi and OpenCode turns show their real error.",
      "Deleting an environment no longer stops at folders with blocked permissions, and keeps volumes mounted inside its worktree.",
      "A test runner that hangs is noticed after two minutes and recovered from.",
      "Messages between agents are no longer refused when their store fills up; old settled ones make room.",
    ],
  },
  {
    version: "2.43.10-beta",
    tag: "v2.43.10-beta",
    date: "2026-12-28",
    channel: "beta",
    intro: "Changes since 2.43.9-beta.",
    new: [
      "Project notes are shared with coordinators and the agents they start. Notes keep earlier versions you can compare and restore, and sync between your connected machines.",
      "Coordinators keep working through a spec or set of tickets until it is done.",
      "A build pipeline or Multi Review can decide a merge from its own results instead of waiting for GitHub's checks. Turn off Require checks to pass in the auto-merge settings to use it.",
    ],
    improved: [
      "Opening an environment for the first time needs fewer than half the requests, so it is faster on slow connections.",
      "Replies stream with less traffic and no longer build up a long backlog on a slow connection.",
      "Phones download less when they first open the web interface.",
      "Builds can pick only the tests a change needs in Rust and Python projects too, and run the tests a ticket asks for on the final commit.",
    ],
    fixed: [
      "A message sent to Codex while it is working keeps its place in the conversation.",
      "A conversation still in memory shows straight away when its agent server is stopped.",
      "Opening a finished build's Notes in the sidebar shows those notes, not an older unread result.",
    ],
  },
  {
    version: "2.43.9-beta",
    tag: "v2.43.9-beta",
    date: "2026-12-25",
    channel: "beta",
    intro: "Changes since 2.43.8-beta.",
    new: [
      "When coordinators ask to delete environments, one popup lists every request from all your connected machines, with each environment's project, machine and warnings, and you can approve them together.",
      "Builds and Multi Review show how many tests passed, failed and were skipped. If no tests ran, the step is grey and says why.",
      "Test results are kept for 90 days after an environment is deleted. Find them under Test results on the ticket.",
    ],
    improved: [],
    fixed: [
      "Approving the deletion of an environment is refused if its name, project or warnings have changed since you were asked.",
      "A build's pull request states the final test results once, without earlier warnings that those results settled.",
    ],
  },
];
