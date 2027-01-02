import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";

const SOURCE_ROOT = import.meta.dir;
const PROTOCOL_ROOT = resolve(SOURCE_ROOT, "../../../packages/protocol");
const PROTOCOL_PACKAGE = "@orkestrator/protocol/";
const PROTOCOL_EXPORTS = (
  JSON.parse(readFileSync(join(PROTOCOL_ROOT, "package.json"), "utf8")) as {
    exports: Record<string, string>;
  }
).exports;
// `main.tsx` loads `renderer-entry.tsx` unconditionally, so that import is part of startup too.
const ENTRIES = ["main.tsx", "renderer-entry.tsx"];
const SOURCE_EXTENSIONS = [".ts", ".tsx"];

/** Each must load on demand; one static import from the startup graph puts it back in the bundle. */
const ON_DEMAND_MODULES = [
  "components/chat/AgentModelPicker.tsx",
  // The toolbar and workspace, which a phone's first screen does not show.
  "components/layout/ActionBar.view.tsx",
  "components/terminal/TerminalContainer.view.tsx",
  // Window-level observers that load just after first paint.
  "components/layout/AlertObserver.tsx",
  "components/docker/ContainerHostReachabilityNotice.tsx",
  "components/HostUpdateBanner.tsx",
  "components/agent-mail/AgentMailFullNotice.tsx",
  "components/BackendVersionReminder.tsx",
  "components/federation/CoordinatorAccountSwitchNotices.tsx",
  // Reads the SSH prompts still open when it mounts.
  "components/settings/machines/NodeSshPromptDialog.tsx",
  // The approval dialogs read what is pending when they mount.
  "components/federation/FileTransfersDialog.tsx",
  "components/federation/NodeActionRequestsDialog.tsx",
  "components/federation/RemoteShellApprovalDialog.tsx",
  "components/chat/MessageMarkdown.tsx",
  "components/chat/NativeMessage.tsx",
  "components/chat/native-message-search.ts",
  "components/chat/rich/ArtifactLiveHost.tsx",
  "components/chat/rich/TestListBlock.tsx",
  "lib/chat/test-list-view.ts",
  "../../../packages/protocol/src/test-list-block.ts",
  // Its store and live-session client show nothing until an artifact is opened.
  "components/chat/rich/LazyArtifactLiveHost.tsx",
  "stores/artifactLiveHostStore.ts",
  "lib/chat/artifact-requests.ts",
  "../../../packages/protocol/src/artifact-frame-channel.ts",
  "components/command-palette/useCommandPalette.ts",
  // Shell features behind a trigger, preloaded when idle (plan item 3003).
  "components/bug-report/BugReportSheet.tsx",
  "components/debug-build/DebugBuildDialog.tsx",
  // Only the expanded sidebar needs the carousel and per-machine CPU reads.
  "components/federation/MachineTiles.tsx",
  "components/federation/ProjectCopyDialog.tsx",
  // Shown only once another machine is chosen as the command node.
  "components/federation/CommandHandoverDialog.tsx",
  // Sidebar and row dialogs shown only once their action is chosen.
  "components/projects/AddToFolderDialog.tsx",
  "components/sidebar/BulkRestartDialog.tsx",
  "components/RestartBackendDialog.tsx",
  // Classifies a failed design-file open; the open loads it only on failure.
  "lib/design-failure.ts",
  // Node action review dialogs show only while such a request is pending.
  "components/federation/AgentsMdApprovalDialog.tsx",
  "components/federation/DeletionRequestsDialog.tsx",
  "components/federation/MachineRestartApprovalDialog.tsx",
  "components/federation/RootChangesApprovalDialog.tsx",
  "components/federation/WorkerQuestionApprovalDialog.tsx",
  "../../../packages/protocol/src/agents-md-orkestrator.ts",
  // Checks an answer that only a machine's settings dialog asks for.
  "../../../packages/protocol/src/contract/domains/nodes/diagnostics-bounds.ts",
  // The action request watcher and its row parsers (the worker question and
  // project-home message checks) load just after first paint; the dialog
  // still parses every pending row before offering it.
  "lib/portal/action-requests.ts",
  // Lists and answers those requests, over a contract nothing else here calls.
  "lib/portal/action-request-calls.ts",
  "../../../packages/protocol/src/contract/domains/node-mail/index.ts",
  "lib/portal/action-request-rows.ts",
  "lib/portal/deletion-requests.ts",
  "lib/portal/deletion-slots.ts",
  "components/files-panel/FilesPanel.tsx",
  "components/github/GitHubCliSetup.tsx",
  "components/host-path/HostPathPickerDialog.tsx",
  "components/layout/shell-features.ts",
  "hooks/useFilesPanel.ts",
  "components/design/DesignWorkspaceDialog.tsx",
  "components/environments/CreateEnvironmentDialog.tsx",
  "components/environments/CreateEnvironmentFlowDialog.tsx",
  "components/graph-launch/GraphLaunchDialog.tsx",
  // The title bar shows the trigger; the popover and its panels load on first use (2011).
  "components/layout/AgentInfoButton.panels.tsx",
  "components/layout/AgentInfoPopover.tsx",
  "components/layout/MergePrDialog.tsx",
  "components/layout/NonTargetBranchConfirmation.tsx",
  "components/layout/OpenFileSearchDialog.tsx",
  "components/launch/AgentLaunchDialog.tsx",
  // Confirmation dialogs behind a menu choice share the shell features' chunk.
  "components/RestartBackendDialog.tsx",
  "components/projects/AddToFolderDialog.tsx",
  "components/projects/DeleteProjectDialog.tsx",
  "components/sidebar/BulkRestartDialog.tsx",
  // Add project and its GitHub picker share the shell features' lazy chunk.
  "components/projects/AddProjectDialog.tsx",
  "components/projects/GitHubRepositoryPicker.tsx",
  "components/native-agent/AgentNativeTab.tsx",
  "components/projects/ProjectWorkspace.tsx",
  "components/pull-requests/PullRequestView.tsx",
  "components/review/MultiReviewLaunchDialog.tsx",
  "components/review/ReviewLaunchDialog.tsx",
  "components/settings/HostUpdatesPanel.tsx",
  "components/sidebar/ProjectSearchBar.tsx",
  "components/terminal/PersistentTerminal.tsx",
  // Tab-action recovery and the tab-action client load on first render or first use.
  "components/terminal/TabActionRecoveryObserver.tsx",
  "hooks/useTabActionRecovery.ts",
  "lib/tab-actions.ts",
  "hooks/useVirtuosoScrollState.ts",
  "lib/agent-handoff.ts",
  "../../../packages/protocol/src/agent-handoff.ts",
  // The goal loop's rules; startup reads only `native-agent-goal-platforms.ts`.
  "../../../packages/protocol/src/native-agent-goal.ts",
  // Scheduled-job time rules; a prompt dispatch loads them for the zone (`hostTimeZone`).
  "../../../packages/protocol/src/schedule-time.ts",
  "lib/chat/native-message-adapters.ts",
  // The workflow prompt facade and the PR prompt builder; the terminal imports
  // only the Orkestrator-script prompt, by path.
  "prompts/index.ts",
  "../../../packages/protocol/src/pr-prompt.ts",
  // The message on opening an environment with unread work loads with the first one.
  "components/environments/environmentUnreadToast.tsx",
  "lib/agent-tab-name.ts",
  // Start, stop, restart and fork on another machine load with the first one.
  "lib/federation/federated-lifecycle.ts",
  // Following a deletion on another machine loads with the first one.
  "components/federation/delete-federated-environment.ts",
  "components/federation/deletion-toast.tsx",
  "../../../packages/protocol/src/environment-deletion-follow.ts",
  // Rehydrates owner-recorded environment work once a list has arrived.
  "lib/portal/environment-work-observer.ts",
  "lib/terminal-xterm.ts",
  // Shell code imports stores and hooks by path: each barrel holds feature
  // stores (the graph designer, pull requests) and hooks the shell never uses.
  "stores/index.ts",
  "hooks/index.ts",
  // Contract domains first paint never calls; their bindings load them on the first call.
  "../../../packages/protocol/src/contract/domains/coordinator/index.ts",
  "../../../packages/protocol/src/contract/domains/graphs/index.ts",
  "../../../packages/protocol/src/contract/domains/files/index.ts",
  "../../../packages/protocol/src/contract/domains/mcp/index.ts",
  "../../../packages/protocol/src/contract/domains/multi-review/index.ts",
  "../../../packages/protocol/src/contract/domains/pipelines/index.ts",
  "../../../packages/protocol/src/contract/domains/pull-requests/index.ts",
  "../../../packages/protocol/src/contract/domains/rich-interactions/index.ts",
  "../../../packages/protocol/src/contract/domains/ticket-sync/index.ts",
  "../../../packages/protocol/src/contract/domains/transcripts/index.ts",
  "../../../packages/protocol/src/contract/domains/web-annotations/index.ts",
  // The design client and its domain load when a design surface is first used;
  // the file tree and the delete dialog's notice reach them dynamically.
  "lib/design-client.ts",
  // The pull request viewer's client: its store and components import it by
  // path, so the `@/lib/backend` barrel leaves it out.
  "lib/backend/github-pull-requests.ts",
  "../../../packages/protocol/src/contract/domains/design/index.ts",
  // The aggregate events barrel names every domain's events: shell code
  // imports the one domain's `events` it listens to (plan item 3003). The
  // annotation and MCP vocabularies are only reached through features.
  "../../../packages/protocol/src/contract/domains/events.ts",
  "../../../packages/protocol/src/web-annotations.ts",
  "../../../packages/protocol/src/mcp-management.ts",
  // The usage limit rules (and the account switch rules they read) load with
  // the native tab, or with the first resume command.
  "../../../packages/protocol/src/usage-limit-resume.ts",
  "../../../packages/protocol/src/agent-account-auto-switch.ts",
  // Push topics only the Multi Review views and an expanded tool row subscribe to.
  "../../../packages/protocol/src/push-review-transcript-topic.ts",
  "../../../packages/protocol/src/push-tool-output-topic.ts",
  // Only the backend writes a mail carrier; the renderer reads one back.
  "../../../packages/protocol/src/agent-mail-carrier.ts",
  // Only Settings names a provider's tool, and only a backend reads an updater's report.
  "../../../packages/protocol/src/agent-tools.ts",
  "../../../packages/protocol/src/host-updater-report.ts",
  // The log vocabulary: renderer code logs through `lib/logger.ts`, which
  // registers its areas after first paint (plan item 2011).
  "../../../packages/protocol/src/logger.ts",
  "../../../packages/protocol/src/log-vocabulary/index.ts",
  "../../../packages/protocol/src/log-vocabulary/renderer.ts",
];
const ON_DEMAND_PACKAGES = ["@xterm/", "dompurify", "marked", "react-markdown", "react-virtuoso"];

/**
 * The startup graph's size: every statically reachable source module of this
 * app and of `@orkestrator/protocol` (packages are named, not walked). Source
 * bytes are a proxy for shipped bytes, measured in a second with no build;
 * the shipped figure is `scripts/startup-closure.ts` over a manifest build.
 * Plan items 2003 and 2011 measured both (their Notes have the figures):
 * lower the budget when a change shrinks the graph, and never raise it to
 * admit a feature module that could load on demand. 2011 left 946 modules and
 * 8,096,561 source bytes. UI-performance 2005 raised the bytes by 15,000 for
 * the boot reads' conditional list revisions, which run before anything could
 * load (about 20 KB; its sealed list cache, `list-cache.ts`, loads on demand).
 * UI-performance 3003 took the main line's graph from 953 modules and
 * 8,147,009 bytes to 890 and 7,590,273. Merged with 3003, this branch's
 * graph measures 895 modules and 7,701,134 bytes, so the budget is set from
 * that figure with the same headroom 3003 kept (about 10 modules and 70 KB).
 * The renderer startup graph on main at 61b2fec95 measures 902 modules and
 * 7,747,878 bytes. The budget is that figure plus a
 * margin of one module and 2,122 bytes (the bytes rounded up to the next
 * 10,000), so it no longer hides growth behind the earlier headroom.
 * Main at e1da71f8d measured 896 modules and 7,750,581 bytes, already past
 * that. Network-bytes 2037 adds the same-tick read batcher (2 modules, about
 * 16 KB), which batches the boot reads themselves and so cannot load on
 * demand: 898 modules and 7,766,947 bytes, the bytes rounded up as before.
 * That figure predated its rebase: merged, main at 09413166a measured 898
 * modules and 7,775,173 bytes (`native-agent.ts`, `node-transport.ts` and
 * `native-agent-goal.ts` grew in the releases it was rebased onto). Moving
 * `GOAL_QUALIFIED_PLATFORMS` into `native-agent-goal-platforms.ts` took the
 * 47 KB goal module off the startup path: 898 modules and 7,728,069 bytes,
 * under the unchanged budget. Main at f28007861 (owner-managed environment
 * work) measured 904 modules; loading its rehydration observer on demand
 * left 903 modules and 7,757,074 bytes, again under the unchanged budget.
 * Main at ca0709c07 measured 904 modules and 7,776,742 bytes: reviewed-prompt
 * tab actions put the native-sessions `tab-actions.ts` contract on the eager
 * domain's command list. Loading `schedule-time.ts` (about 19 KB), which
 * prompt dispatch needs only for `hostTimeZone`, on first send left 903
 * modules and 7,758,209 bytes under the unchanged budget. Main at f4f3297a4
 * measured 900 modules and 7,783,340 bytes: the environment-open timing
 * (`open-timing.ts`, about 16 KB with its protocol module) is called by the
 * transport clients from the first selection, so it cannot load on demand.
 * Loading the Add project dialog and its GitHub picker (about 42 KB) with
 * the on-demand shell features left 896 modules and 7,737,519 bytes under
 * the unchanged budget.
 * With the Orkestrator navbar branch, main at f4f3297a4 measured 901 modules
 * and 7,786,364 bytes, over the bytes. Loading the three node action review
 * dialogs (AGENTS.md, root changes, worker question) and their protocol
 * modules when a request of that kind is pending left 895 modules and
 * 7,709,184 bytes. Merged with main's on-demand Add project dialog, the
 * graph measures 888 modules and 7,645,002 bytes; the budget is that figure
 * plus one module, the bytes rounded up to the next 10,000. That figure
 * includes the terminal importing its one prompt builder by path: through
 * the `prompts` facade, which also pulls in the 17 KB PR prompt, the graph
 * measures 891 modules and 7,663,363 bytes.
 * Loading the design client and its contract domain (about 52 KB, reached
 * eagerly from the file tree's design-file open and the delete dialog's
 * design notice) on first use, merged with main at 319aa7682, left 884
 * modules and 7,607,251 bytes; the budget is that figure plus one module, the
 * bytes rounded up to the next 10,000.
 * The approval popup branch watches every node's pending action requests from
 * startup and checks each row before a review dialog can show it
 * (`lib/portal/action-requests.ts`, `action-request-rows.ts` and the worker
 * question and project-home message parsers, about 27 KB). Merged with main
 * at 0a567fb42, the graph measures 888 modules and 7,640,701 bytes; the budget
 * is that figure plus one module, the bytes rounded up to the next 10,000.
 * The coordinator account-switch grant read its platform list from the whole
 * 49 KB `agent-accounts.ts`; moving that list into
 * `agent-account-platforms.ts` took the accounts module off the startup path
 * (measured with the home-delegation branch it was repaired on, on main at
 * 319aa7682: 888 modules and 7,609,902 bytes).
 * Main at 689ae27c2 measured 892 modules and 7,658,724 bytes, over both: the
 * alert observer and its store, the action-request watcher and the bulk and
 * backend restart dialogs had joined the graph. Loading the Add to folder,
 * Restart selected and Restart backend dialogs when first chosen, and the
 * design failure classifier only when a design-file open fails, left 887
 * modules and 7,644,410 bytes with the Orkestrator row totals branch it was
 * repaired on; the budget is that figure plus one module, the bytes rounded
 * up to the next 10,000.
 * The batch deletion branch separately loaded the action request watcher and its
 * row parsers after first paint (about 28 KB in four modules, for one 0.6 KB
 * key module), measuring 889 modules and 7,633,868 bytes on main at
 * 689ae27c2. Merged with main at 0c4e608fa (both repairs), the graph measures
 * 879 modules and 7,605,976 bytes, under the unchanged budget.
 * Loading the sidebar's machine tiles on demand (`MachineTiles.tsx`, dnd-kit's
 * sortable presets and the per-machine CPU reads) leaves two small modules on
 * the startup path: `LazyMachineTiles.tsx`, the boundary and the placeholder
 * that reserves the row, and `machine-tile-row.ts`, the row layout the
 * placeholder shares with the live tiles. The budget is main's, unchanged:
 * the merged branch passes it, but its exact figures were not recorded.
 * The inline question dismissal branch separately loaded the delete project
 * and the coordinator's restart backend confirmations with the on-demand
 * shell features (`LazyConfirmationDialogs.tsx`). Merged with main at
 * ce24f806a, the graph measures 879 modules and 7,600,383 bytes, and merged
 * again with main at 716407c83 (with the machine tiles change), 878 modules
 * and 7,590,840 bytes, both under the unchanged budget.
 * The Orkestrator project status branch measured 884 modules and 7,652,917
 * bytes, over the byte budget. Moving the mail carrier's wording, which only
 * the backend writes, into `agent-mail-carrier.ts` left 884 modules and
 * 7,644,410 bytes, under the unchanged budget.
 * Main at 27af89592 was over both again. The alerts filter branch, measuring
 * 890 modules and 7,692,791 bytes there, loads the alert observer and the
 * container reachability notice just after first paint (about 49 KB): each
 * reads its state when it mounts, and the alerts pane reads as loading until
 * then. That left 887 modules and 7,644,400 bytes, under the unchanged budget.
 * Main at 27af89592 measured 886 modules and 7,652,431 bytes, over the byte
 * budget. Loading the command handover dialog (11 KB) on its first request
 * left 886 modules and 7,642,980 bytes, under the unchanged budget: its
 * wrapper, `LazyCommandHandoverDialog.tsx`, takes its place in the count.
 * The failing-checks branch merged with main at a98e479ee measured 888
 * modules and 7,654,008 bytes. Taking the pull request viewer's client
 * (13 KB) out of the `@/lib/backend` barrel left 887 modules and 7,641,315
 * bytes, under the unchanged budget.
 * The usage limit resume branch, on the same main, separately measured 888
 * modules and 7,698,348 bytes. Loading the coordinator and pull-request
 * contract domains with their first call, as the other feature domains do,
 * left 872 modules and 7,553,872 bytes. Merged with main at a98e479ee (both
 * repairs), the graph measures 873 modules and 7,550,241 bytes, under the
 * unchanged budget.
 * The alerts filter branch merged with main at 45e7ebdc5 (all of these
 * repairs) measures 874 modules and 7,542,210 bytes, under the unchanged
 * budget.
 * The failing-checks branch merged with main at 5351339ce (all of these
 * repairs) measures 875 modules and 7,545,414 bytes, under the unchanged
 * budget.
 * Main at ef4a1752a measured 890 modules and 7,654,906 bytes, over both.
 * Loading the host update banner just after first paint (it renders nothing
 * and reads the update job when it mounts) left 887 modules and 7,644,705
 * bytes with the steer recovery branch it was repaired on, under the
 * unchanged budget.
 * Main at ab6d099b4 measured 890 modules and 7,654,906 bytes, over both.
 * Loading the host update banner (three modules, about 11 KB), which renders
 * nothing and reads the update when it mounts, just after first paint left 887
 * modules and 7,644,518 bytes, under the unchanged budget.
 * Main at ab6d099b4 was over both; the branch it was repaired on measured 890
 * modules and 7,654,906 bytes. Loading the usage limit rules (44 KB with the
 * account switch rules they read) on the first resume command left 888 modules
 * and about 7,611,000 bytes, under the unchanged budget.
 * The nightly test fixes branch merged with main at 7b3a69fa8 (both repairs)
 * measures 885 modules and 7,600,838 bytes, under the unchanged budget.
 * The steer recovery branch merged with main at e38669f24 (both repairs)
 * measures 885 modules and 7,601,025 bytes, under the unchanged budget.
 * The inline transcript branch on main at d3980183a measured 887 modules and
 * 7,651,964 bytes, over the bytes. Moving the `review-transcript` and
 * `tool-output` push topics' key formats out of `push-events.ts`, which the
 * transport loads at startup, left 887 modules and 7,646,843 bytes, under the
 * unchanged budget.
 * Main at d3980183a measured 887 modules and 7,645,944 bytes. The merge check
 * policy branch on it measured 887 modules and 7,653,394 bytes, over the byte
 * budget. Loading the backend version reminder and the approval dialogs (node
 * action requests and remote shells, about 40 KB together) just after first
 * paint left 881 modules and 7,613,971 bytes, under the unchanged budget: each
 * reads its state when it mounts and shows nothing until that read answers.
 * The inline transcript branch merged with main at 0a2ffb764 (both changes)
 * measures 881 modules and 7,616,526 bytes, under the unchanged budget.
 * Loading the toolbar and workspace on demand (network-bytes ticket 3005) left
 * 796 modules and 6,877,308 bytes, so both budgets went down.
 * The machine setup branch merged with main at 5f1b83e42 (797 modules and
 * 6,930,914 bytes) measures 798 modules and 6,931,006 bytes, under the
 * unchanged budget: the nodes domain gained the setup part, and the bounds of
 * an answer (`diagnostics-bounds.ts`) load with Settings instead.
 * Merged with main at 33c825cf4 (the inline transcript branch), the graph
 * measures 796 modules and 6,877,923 bytes, under the lowered budget.
 * The provider recovery branch on main at bb403120e measured 805 modules and
 * 6,955,517 bytes, over the bytes. Its own additions stay: they check the build
 * records the stores read at startup. Loading the coordinator account switch
 * notices and the SSH prompt of this node's tunnels (about 8 KB) with the
 * window's observers left 802 modules and 6,947,745 bytes, under the unchanged
 * budget: the prompt reads what is open when it mounts, and a switch stays
 * listed in Settings.
 * The stop reasons branch on main at eedb54fee measured 805 modules and
 * 6,954,396 bytes, over the bytes. Loading the message on opening an
 * environment with unread work, and the tab naming it reads (about 13 KB),
 * with the first such message left 801 modules and 6,941,842 bytes, under the
 * unchanged budget.
 * The machine link repair branch measured 804 modules and 6,950,992 bytes,
 * over the bytes: its command joins the nodes domain, which the portal reads
 * from the start. Loading the MCP management contract domain (17 KB), which
 * only Settings and the graph designer call, with its first call left 799
 * modules and 6,934,333 bytes, under the unchanged budget.
 * Merged with main at 0e5b1300b, which measures 804 modules and 6,943,082
 * bytes, the stop reasons branch measured 802 modules and 6,952,373 bytes,
 * over the bytes. Its own additions stay: they word the sidebar's first rows
 * and catch notifications from the first event. Loading the interactive
 * artifact host's store (87 KB in five modules with its wrapper), which only
 * an opened artifact uses, with the window's observers just after first paint
 * left 797 modules and 6,865,386 bytes, under the unchanged budget.
 * The provider tool install branch merged with main at 6afb9fca7 (804 modules
 * and 6,948,850 bytes) measured 804 modules and 6,950,103 bytes, over the
 * bytes. Moving the restart rule that only Settings reads into
 * `agent-tools.ts`, and the check of an updater's report, which only a backend
 * runs, into `host-updater-report.ts` left 804 modules and 6,946,563 bytes,
 * under the unchanged budget.
 * The branch that follows a deletion on another machine measured 804 modules
 * and 6,951,105 bytes, over the bytes. Loading start, stop, restart and fork on
 * another machine (`federated-lifecycle.ts`) with the first one left 804
 * modules and 6,949,268 bytes, under the unchanged budget.
 * The branch counting merge instructions sent during a turn measured 804
 * modules and 6,951,507 bytes, over the bytes. Moving what a coordinator
 * conversation stores about them, which is types only, out of `coordinator.ts`
 * took 2,881 bytes off the graph, under the unchanged budget.
 * The branch naming what blocks a Fix report measured 804 modules and 6,969,489
 * bytes, over the bytes: checking a stored review pulled in all the handling of
 * refused reports. Keeping the one check it needs in `excused-failures.ts` left
 * 804 modules and 6,945,027 bytes, under the unchanged budget.
 * The branch that shows agents the exact report formats measured 801 modules
 * and 6,965,397 bytes, over the bytes. Keeping the validation plan's schema,
 * its hints and its refusal error in `review-validation-plan.ts`, which only
 * a backend reads, and trimming comments left 800 modules and 6,949,964
 * bytes, under the unchanged budget.
 * Main at d87c24b5b measured 799 modules and 6,946,626 bytes, 3,374 bytes
 * under. Moving the calls that list and answer action requests out of
 * `portal-store.ts` into `action-request-calls.ts`, which only the approval
 * dialogs import, took them and the `node-mail` contract (30 KB) off the
 * startup path: 795 modules and 6,915,000 bytes, under the unchanged budget.
 * Merged with main at d9e39125f it measures 795 modules and 6,914,163 bytes.
 * The branch that keeps early tabs, merged with main at 1f263547f, measures
 * 795 modules and 6,918,133 bytes, under the unchanged budget.
 * The exact report formats branch merged with main at 229fc3ad6 measures 797
 * modules and 6,931,867 bytes.
 * Merged with main at ad5a36fce (both changes) it measures 797 modules and
 * 6,933,253 bytes.
 */
const STARTUP_BUDGET = { modules: 810, sourceBytes: 6_950_000 };

const tsTranspiler = new Bun.Transpiler({ loader: "ts" });
const tsxTranspiler = new Bun.Transpiler({ loader: "tsx" });

function existingSource(base: string): string | null {
  const candidates = [
    base,
    ...SOURCE_EXTENSIONS.map((extension) => base + extension),
    ...SOURCE_EXTENSIONS.map((extension) => join(base, "index" + extension)),
    // Protocol sources import each other as `./module.js`.
    ...(base.endsWith(".js")
      ? SOURCE_EXTENSIONS.map((extension) => base.slice(0, -3) + extension)
      : []),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate) && statSync(candidate).isFile()) return candidate;
  }
  return null;
}

function resolveSource(specifier: string, importer: string): string | null {
  if (specifier.startsWith(PROTOCOL_PACKAGE)) {
    const target = PROTOCOL_EXPORTS[`./${specifier.slice(PROTOCOL_PACKAGE.length)}`];
    return target ? existingSource(join(PROTOCOL_ROOT, target)) : null;
  }
  const base = specifier.startsWith("@/")
    ? join(SOURCE_ROOT, specifier.slice(2))
    : specifier.startsWith(".")
      ? resolve(dirname(importer), specifier)
      : null;
  return base ? existingSource(base) : null;
}

/** Statically reachable modules and packages, each with the import that first reached it. */
function staticGraph(entries: readonly string[]): {
  importedBy: Map<string, string | null>;
  packages: Map<string, string>;
} {
  const importedBy = new Map<string, string | null>();
  const packages = new Map<string, string>();
  const queue = entries.map((entry) => join(SOURCE_ROOT, entry));
  for (const entry of queue) importedBy.set(entry, null);
  for (const file of queue) {
    if (!SOURCE_EXTENSIONS.some((extension) => file.endsWith(extension))) continue;
    // `scan` drops type-only imports, as the bundler does; dynamic imports are a separate kind.
    const transpiler = file.endsWith(".tsx") ? tsxTranspiler : tsTranspiler;
    const imports = transpiler.scan(readFileSync(file, "utf8")).imports;
    for (const { path, kind } of imports) {
      if (kind !== "import-statement") continue;
      const target = resolveSource(path, file);
      if (target) {
        if (!importedBy.has(target)) {
          importedBy.set(target, file);
          queue.push(target);
        }
      } else if (!path.startsWith(".") && !path.startsWith("@/") && !packages.has(path)) {
        packages.set(path, file);
      }
    }
  }
  return { importedBy, packages };
}

function importChain(importedBy: Map<string, string | null>, file: string): string {
  const chain: string[] = [];
  for (let current: string | null | undefined = file; current; current = importedBy.get(current)) {
    chain.unshift(relative(SOURCE_ROOT, current));
  }
  return chain.join(" -> ");
}

/** The graph's size, with its largest modules and the import that reached each. */
function startupGraphSize(importedBy: Map<string, string | null>): {
  modules: number;
  sourceBytes: number;
  largest: string[];
} {
  const sized = [...importedBy.keys()]
    .filter((file) => SOURCE_EXTENSIONS.some((extension) => file.endsWith(extension)))
    .map((file) => ({ file, bytes: statSync(file).size }));
  return {
    modules: sized.length,
    sourceBytes: sized.reduce((sum, { bytes }) => sum + bytes, 0),
    largest: sized
      .sort((a, b) => b.bytes - a.bytes)
      .slice(0, 15)
      .map(({ file, bytes }) => `${bytes} ${importChain(importedBy, file)}`),
  };
}

describe("renderer startup closure (WEB-9)", () => {
  const { importedBy, packages } = staticGraph(ENTRIES);

  test("walks the real startup graph", () => {
    expect(importedBy.size).toBeGreaterThan(500);
    expect(importedBy.has(join(SOURCE_ROOT, "components/layout/AppShell.tsx"))).toBe(true);
    expect(importedBy.has(join(PROTOCOL_ROOT, "src/logger-core.ts"))).toBe(true);
    expect(packages.has("react-dom/client")).toBe(true);
  });

  test("keeps on-demand modules out of the startup graph", () => {
    const reached = ON_DEMAND_MODULES.map((module) => join(SOURCE_ROOT, module))
      .filter((file) => importedBy.has(file))
      .map((file) => importChain(importedBy, file));
    expect(reached).toEqual([]);
  });

  // A failed load of the watcher must leave remote shell approvals working.
  test("loads remote shell approvals without the action request watcher", () => {
    const observers = staticGraph(["components/layout/window-observers.ts"]).importedBy;
    const dialog = join(SOURCE_ROOT, "components/federation/RemoteShellApprovalDialog.tsx");
    expect(observers.has(dialog)).toBe(true);
    const reached = ["lib/portal/action-requests.ts", "lib/portal/action-request-calls.ts"]
      .map((module) => join(SOURCE_ROOT, module))
      .filter((file) => observers.has(file))
      .map((file) => importChain(observers, file));
    expect(reached).toEqual([]);
  });

  test("keeps on-demand packages out of the startup graph", () => {
    const reached = [...packages]
      .filter(([name]) =>
        ON_DEMAND_PACKAGES.some(
          (entry) => name === entry || name.startsWith(entry.endsWith("/") ? entry : `${entry}/`),
        ),
      )
      .map(([name, importer]) => `${importChain(importedBy, importer)} -> ${name}`);
    expect(reached).toEqual([]);
  });

  // Plan item 2003 (U-2): the closure grew from 2.55 MB to 4.01 MB with every
  // pin above passing. A module over the budget fails here with the largest
  // modules and the import that pulled each one in.
  test("stays within its module and source-byte budget", () => {
    const size = startupGraphSize(importedBy);
    const over =
      size.modules > STARTUP_BUDGET.modules || size.sourceBytes > STARTUP_BUDGET.sourceBytes;
    expect(
      over
        ? {
            budget: STARTUP_BUDGET,
            modules: size.modules,
            sourceBytes: size.sourceBytes,
            largest: size.largest,
          }
        : null,
    ).toBeNull();
  });
});
