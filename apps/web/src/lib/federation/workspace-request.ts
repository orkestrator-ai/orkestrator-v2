import type { UnreadFailure } from "@orkestrator/protocol/attention-list";
import type { NodeSelection } from "@/lib/node-scope/window-scope";
import type { ProjectBoardTab } from "@/stores/uiStore";

/**
 * What the window asks another node's workspace to show when it opens it
 * (`openMachineWorkspace`): a selection, board navigation, work to open, or
 * one of the node's dialogs. The window keeps the latest request per node
 * (`remoteWorkspaceStore.requests`) and the node's `NodeWorkspaceHost`
 * applies it on the node's scope once that scope has what it needs.
 */

/**
 * Explicit board navigation overrides a node's default project landing tab.
 * Any of the project page's tabs, so switching machines from the project page
 * (`ProjectMachineSwitcher`) lands on the tab it was on.
 */
export type WorkspaceBoardTab = ProjectBoardTab;

/**
 * A dialog of the node, opened over what the request selects: the project's
 * for the project dialogs, the environment's for its settings.
 * `environment-rebuild` is the environment's settings on its Container
 * section, where Rebuild (keep work) is.
 */
export const WORKSPACE_DIALOGS = [
  "repository-settings",
  "delete-project",
  "environment-settings",
  "environment-rebuild",
] as const;

export type WorkspaceDialog = (typeof WORKSPACE_DIALOGS)[number];

/** Work on one node, opened where it runs. */
export type WorkspaceWorkTarget =
  /** Resolve the finished result from the owning node's environment and layout. */
  | { type: "unread-result"; projectId: string; environmentId: string }
  /**
   * What failed, in a selected environment: the failed tab with its error in
   * view, the build or the review. The failures are those shown where it was
   * clicked, because opening the environment clears one that no tab owns.
   */
  | {
      type: "failure";
      projectId: string;
      environmentId: string;
      failures: readonly UnreadFailure[];
      /**
       * The environment's `lastActivityAt` when its whole row was clicked:
       * every failure up to then was, also a review's, which no row names.
       * Absent for one alert or notification.
       */
      seenAt?: string;
      /** As a worker tab's: move the keyboard to the failed tab's composer. */
      focusComposer?: true;
    }
  /** A worker environment, at the delegated tab when known. */
  | {
      type: "worker-tab";
      projectId: string;
      environmentId: string;
      tabId?: string;
      interactionId?: string;
      /** Move the keyboard to the tab's composer (`requestComposerFocus`). */
      focusComposer?: true;
      /**
       * A transcript link asked: only navigate, drop the tab when the user
       * goes elsewhere, and say so when the environment has no such tab.
       */
      link?: true;
    }
  /** A build pipeline's tab; the environment may not exist yet. */
  | { type: "build"; projectId: string; pipelineId: string; environmentId?: string }
  | { type: "review"; projectId: string; environmentId: string; workflowId: string }
  | { type: "graph-run"; projectId: string; environmentId: string; runId: string; title?: string };

/**
 * A link in a transcript asked for this environment. Its text is untrusted, so
 * it only navigates: it never starts the environment, and when its machine does
 * not confirm the environment the window returns to `previous` rather than
 * showing something the link did not name.
 */
export interface WorkspaceLinkOrigin {
  /** What the window showed when the link was clicked. */
  previous: NodeSelection | null;
  /**
   * Run once the machine confirmed the environment and it is on show. Never
   * run when the link is refused or another navigation replaces it.
   */
  onOpened?: () => void;
}

/** What the window asks another node's workspace to show. */
export interface WorkspaceRequest {
  projectId?: string;
  environmentId?: string;
  boardTab?: WorkspaceBoardTab;
  /**
   * The tab a project with no last tab of its own opens on, where a sidebar
   * entry's grouping calls for one. Unlike `boardTab` it never overrides the
   * tab the project was last left on.
   */
  landingTab?: WorkspaceBoardTab;
  /** Open a file view in the selected environment. */
  filesPanelTab?: "changes" | "all-files";
  /** Work in the selected environment. */
  workTarget?: WorkspaceWorkTarget;
  /** Open the node's Add Project dialog. */
  addProject?: true;
  /** Open one of the node's dialogs for the selected project or environment. */
  dialog?: WorkspaceDialog;
  /** Set when a transcript link asked for `environmentId`. */
  link?: WorkspaceLinkOrigin;
}
