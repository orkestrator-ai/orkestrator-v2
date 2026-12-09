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
    version: "2.40.0",
    tag: "v2.40.0",
    date: "2026-12-04",
    channel: "stable",
    intro: "The first Stable release since 2.36.1, bringing a month of Beta changes to everyone.",
    new: [
      "Antigravity joins the agent platforms you can chat with, and OpenCode 2 is now the only OpenCode line.",
      "A Cmd/Ctrl-K command palette, searchable Settings and an Agent Capabilities page for skills, plugins, MCP servers and commands across agents and machines.",
      "Another machine's workspace opens directly in your window, and its work keeps running when you switch between machines.",
      "Linear boards with drag ordering, attachments and a Build button, and per-project scheduling.",
      "Trusted HTTP requests can use an approved credential without revealing its value to the agent. An approved command can read the credential it receives.",
      "Build pipeline stages can hand slow checks to the pipeline, and review tries to fix failures that already happen on the base branch.",
    ],
    improved: [
      "Every bundled agent moves to a newer release, including Claude Code 2.1.335, Codex 0.173.0, OpenCode 2.4.4 and Pi 1.8.0.",
      "A simpler sidebar with one repository list, machine tiles and new sort orders.",
      "A build pipeline merges and resolves conflicts before it opens a pull request.",
      "Native sessions start much faster, and the backend stays responsive over long sessions.",
      "Signing in again carries a refused Claude turn on without you resending it.",
    ],
    fixed: [
      "A message you typed while a tab's opening prompt was waiting is no longer cleared.",
      "Transcripts keep your reading position through restarts and machine switches.",
      "Terminals stay responsive under load and keep their history during output bursts.",
    ],
  },
  {
    version: "2.40.0-beta",
    tag: "v2.40.0-beta",
    date: "2026-12-03",
    channel: "beta",
    intro: "Changes since 2.39.16-beta.",
    new: [
      "Every bundled agent moves to a newer release: Claude Code 2.1.335, Codex 0.173.0, OpenCode 2.4.4, Grok Build 1.0.100, Pi 1.8.0, Cursor 1.5.3 and Antigravity 1.5.23.",
      "A validation command waiting for capacity in Review has a Run button that starts it straight away.",
      "A pipeline built from a ticket shows an Open ticket button in its notes tab.",
      "Linear ticket comments can be posted with Cmd/Ctrl+Enter.",
    ],
    improved: [
      "Review tries to fix failures that already happen on the base branch by default, and a fix counts only with passing evidence.",
      "A request to use a credential raises a needs-your-input alert with a sound and desktop notification.",
    ],
    fixed: [
      "A message you typed while a tab's opening prompt was waiting is no longer cleared when that prompt is accepted.",
      "The workspace menu in the Files panel opens anywhere below the file list.",
      "Deleting an environment shown from another machine names that machine in the confirmation.",
      "A build started from a GitHub issue retries its completion comment instead of losing it.",
      "System sleeps are no longer reported as stalls.",
    ],
  },
  {
    version: "2.39.16-beta",
    tag: "v2.39.16-beta",
    date: "2026-12-02",
    channel: "beta",
    intro: "Changes since 2.39.15-beta.",
    new: [
      "The main coordinator can read GitHub issues, pull requests and Actions runs, and make small changes such as comments, labels and re-runs on the project's own repository, without launching a worker.",
    ],
    improved: [
      "Each environment can hold up to 20 tabs, and an agent inside a design canvas no longer takes a tab slot.",
      "Starting a build from a Kanban ticket keeps you on the board while the build sets up.",
      "A failed build shows a short error in its header, with a button to open and copy the full error.",
      "Copying a table or chart pastes cell for cell into Google Sheets, Excel and Numbers.",
      "Terminals on another machine respond faster to typing and stream their output more efficiently.",
      "A new design tab with an empty brief no longer sends an automatic opening prompt; the design guidance goes with your first message instead.",
    ],
    fixed: [
      "Compacting a Codex conversation finishes again on Codex 0.169.0 instead of hanging for five minutes and failing.",
      "Claude now always asks before running a tool that a project rule says must be confirmed, even when approvals are off.",
      "Resuming a conversation that is already open in another tab no longer binds both tabs to it.",
      "Logging out or shutting down the computer closes Orkestrator cleanly.",
      "Timers on one-line task and agent headers line up with the title.",
    ],
  },
  {
    version: "2.39.15-beta",
    tag: "v2.39.15-beta",
    date: "2026-11-27",
    channel: "beta",
    intro: "Changes since 2.39.14-beta.",
    new: [
      "Right-click a ticket on the Kanban board, or a card or row on the Linear board, to open, build or delete it. Deleting a Linear issue moves it to Linear's trash, where it can be restored for 30 days.",
      "An opt-in Review setting lets Address Findings also fix test failures that were already on the base branch, each in its own labelled commit.",
      "Skills given to a single session now reach Pi sessions too.",
    ],
    improved: [
      "Pressing Retry on a failed coordinator turn shows the new turn straight away. A retry that is declined or fails leaves the original turn as it was.",
    ],
    fixed: [
      "Agent sessions start much faster: launching no longer waits on agent plugin lists, which could add 20 to 40 seconds on some machines.",
    ],
  },
  {
    version: "2.39.14-beta",
    tag: "v2.39.14-beta",
    date: "2026-11-25",
    channel: "beta",
    intro: "Changes since 2.39.13-beta.",
    new: [],
    improved: [
      "Choosing another machine in the New Environment dialog keeps the same dialog and your form open; only the new environment is created on that machine.",
      "Opening the New Environment dialog for a project on another machine no longer moves the window.",
    ],
    fixed: [
      "Builds of Linear issues on a machine without its own Linear key still get their merged label and completion comment: your command node writes them with its own key. Comments that cannot be posted straight away are retried.",
      "A build whose pull request merges while its conflicts are being resolved now completes.",
      "Rebuilding a container no longer risks an unexpected failure while it copies a large workspace.",
      "Dragging a card on the Linear board keeps scrolling at the edge while the pointer is over a gap between cards.",
      "A project you have just opened no longer closes when an older list of environments arrives late.",
      "Installing a project's system packages in a restricted container tries again when Debian's package archive cannot be reached.",
    ],
  },
];
