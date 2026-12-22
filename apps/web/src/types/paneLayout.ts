import type { WorkspaceAttachment } from "@/components/chat/NativeAttachmentMenu";
import type { TabType } from "@/contexts";
import type { AgentPlatform } from "@orkestrator/protocol/agent-platforms";
import type {
  GitHubPullRequestRef,
  GitHubPullRequestViewTab,
} from "@orkestrator/protocol/github-pull-requests";
import type { GraphTemplateRef } from "@orkestrator/protocol/graphs/library";
import type { ReviewTestCoverageMode } from "@orkestrator/protocol/review-test-coverage";
import {
  isNativeAgentTabData,
  type NativeAgentTabData as ProtocolNativeAgentTabData,
} from "@orkestrator/protocol/native-agent";
export {
  LEGACY_PANE_LAYOUT_VERSION,
  PANE_LAYOUT_VERSION,
  PROVIDER_NATIVE_PANE_LAYOUT_VERSION,
} from "@orkestrator/protocol/pane-layout";

/**
 * Version 2 makes pane and tab selection authoritative in the shared layout.
 * Version 1 records used canonical first-pane/first-tab pointers and kept the
 * user's real selection in renderer-local storage.
 */
export type { PersistedPaneLayout } from "@orkestrator/protocol/contract/domains/native-sessions";

export interface PersistedPaneLayoutInput {
  version: number;
  containerId: string | null;
  activePaneId: string;
  root: PaneNode;
}

// Git file status for diff context
export type GitFileStatus = "M" | "A" | "D" | "?" | "R" | "C";

// Valid git status values for type guard
const VALID_GIT_STATUSES: readonly string[] = ["M", "A", "D", "?", "R", "C"];

/** Type guard to validate if a string is a valid GitFileStatus */
export function isGitFileStatus(value: unknown): value is GitFileStatus {
  return typeof value === "string" && VALID_GIT_STATUSES.includes(value);
}

// File data for file viewer tabs
export interface FileTabData {
  filePath: string;
  /** Latest one-based source location requested by a transcript link. */
  lineNumber?: number;
  columnNumber?: number;
  /** Changes on every navigation so repeated clicks reveal the location again. */
  navigationRequestId?: number;
  /** Container ID (for containerized environments) */
  containerId?: string;
  /** Worktree path (for local environments) */
  worktreePath?: string;
  /** Whether this is a local environment */
  isLocalEnvironment?: boolean;
  language?: string;
  // Diff-related fields
  /** Whether to show diff view instead of regular file view */
  isDiff?: boolean;
  /** Git status of the file (M=modified, A=added, D=deleted, ?=untracked) */
  gitStatus?: GitFileStatus;
  /** Target branch for comparison (e.g., "main") */
  baseBranch?: string;
  /**
   * Backend change-tracking target for a diff tab
   * (docs/architecture/change-tracking.md). When present the tab renders
   * backend hunks for exactly this identity instead of comparing files.
   */
  changeDiff?: ChangeDiffTarget;
}

/**
 * What a diff tab shows. A historical target names an immutable diff
 * identity and never re-reads today's file; a live target names a row (or
 * path) of an environment projection and is re-resolved when its content
 * changes.
 */
export type ChangeDiffTarget =
  | { kind: "historical"; diffIdentityId: string; title: string }
  | {
      kind: "live";
      resourceKey: string;
      /** Opaque row path id from a projection row, or… */
      pathId?: string;
      /** …a plain path (worktree-relative or absolute); the backend resolves it. */
      path?: string;
      rowId?: string;
      revision?: number;
      title: string;
    };

// Data for Claude tmux chat tabs (CLI driven under tmux, native-style UI)
export interface ClaudeTmuxData {
  /** Container ID for the environment (undefined for local environments) */
  containerId?: string;
  /** Environment ID */
  environmentId: string;
  /** Whether this is a local environment (no container) */
  isLocal?: boolean;
}

/** Canonical provider-neutral data for every native agent tab. */
export type NativeAgentData = ProtocolNativeAgentTabData;

// Data for build pipeline tabs
export interface BuildTabData {
  /** Environment ID */
  environmentId: string;
  /** Build pipeline ID (links to buildPipelineStore) */
  pipelineId: string;
  /** Source ticket ID used by the build pipeline */
  taskId: string;
  /** Whether this is a local environment (no container) */
  isLocal?: boolean;
}

/**
 * A build pipeline's key information read as a tab rather than the build
 * tab's floating panel. Only the pipeline id is kept; the brief itself is
 * read from the pipeline record, so the tab follows every update.
 */
export interface KeyInformationTabData {
  environmentId: string;
  pipelineId: string;
  /** The Notes step's reading: the brief led by what needs a look. */
  view?: "notes";
  /** Backend completion publication; manual Notes openings do not request focus. */
  completionPublished?: true;
  /** Identity of the successful completion that published this tab. */
  completionRevision?: number;
}

export interface MultiReviewTabData {
  environmentId: string;
  workflowId: string;
  /** Opens the read-only provider transcript for one reviewer when present. */
  reviewerId?: string;
  /**
   * A build pipeline's review pass shown as a Multi Review: `workflowId` is
   * then the pipeline's id, and the view reads the pipeline record.
   */
  pipelinePass?: string;
  isLocal?: boolean;
}

/**
 * The Graphs designer tab ("Graphs", D17). Only the template shown is kept
 * here; the library, the template and its compile result are re-read from
 * the backend when the tab mounts.
 */
export interface GraphDesignerTabData {
  selected?: GraphTemplateRef;
}

/**
 * A graph run tab ("Graph run" or the run's name, item 211). Only the run id
 * is kept, with the name it was opened under for the tab title; the run is
 * re-read from the backend when the tab mounts.
 */
export interface GraphRunTabData {
  runId: string;
  title?: string;
}

/**
 * An Auto-pipeline tab: drafting, reviewing and confirming the ticket that
 * promotes one finished agent tab's work into a build pipeline. Only the source
 * tab is kept; the draft, its edits and any promotion are read back from the
 * backend when the tab mounts.
 */
export interface AutoPipelineTabData {
  /** The interactive agent tab whose finished work is being promoted. */
  sourceTabId: string;
  /** The source tab's name when the tab was opened, for the tab title. */
  sourceLabel?: string;
}

// Data for in-app GitHub pull request tabs
export interface PullRequestTabData {
  ref: GitHubPullRequestRef;
  view?: GitHubPullRequestViewTab;
  /** Last known title, for the tab label before the view loads. */
  title?: string;
  /** Bumped when the tab is opened again, so its view re-applies `view`. */
  openRequest?: number;
}

// Data for backend-local browser preview tabs
export interface BrowserTabData {
  /** User-facing backend-local URL. An empty string opens the browser start screen. */
  url: string;
  /** Identity of the URL write, retained through layout acknowledgements. */
  navigationRequestId?: string;
  /**
   * Durable navigation history for the iframe preview. A native (Electron)
   * preview keeps its history in Chromium, so `BrowserTab` neither maintains
   * nor reads this there; see `boundBrowserHistory` for the shared bounds.
   */
  history?: string[];
  historyIndex?: number;
  /**
   * Web annotation panel view preferences only. Annotation content, captures,
   * and request state live in the backend and are never stored here.
   */
  annotationPanel?: BrowserAnnotationPanelState;
}

/** `component`: shared-component groups (`operations.componentGroups`). */
export type BrowserAnnotationScope = "page" | "all" | "component";
export type BrowserAnnotationStateFilter = "open" | "resolved" | "all";

export interface BrowserAnnotationPanelFilter {
  scope: BrowserAnnotationScope;
  state: BrowserAnnotationStateFilter;
  destinationTabId?: string;
  importedOnly?: boolean;
  /** Also list archived (read-only) threads. */
  includeArchived?: boolean;
  /** The component group open in the Components scope. */
  componentKey?: string;
}

export interface BrowserAnnotationPanelState {
  open: boolean;
  selectedAnnotationId?: string | null;
  filter?: BrowserAnnotationPanelFilter;
  /** Panel column width in CSS pixels. */
  width?: number;
}

export const BROWSER_ANNOTATION_PANEL_WIDTH = Object.freeze({ min: 280, max: 640, initial: 360 });

/** Bound untrusted persisted panel preferences; returns undefined when absent/invalid. */
export function sanitizeBrowserAnnotationPanelState(
  value: unknown,
): BrowserAnnotationPanelState | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  if (typeof record.open !== "boolean") return undefined;
  const result: BrowserAnnotationPanelState = { open: record.open };
  if (
    typeof record.selectedAnnotationId === "string" &&
    record.selectedAnnotationId.length > 0 &&
    record.selectedAnnotationId.length <= 200
  ) {
    result.selectedAnnotationId = record.selectedAnnotationId;
  }
  if (typeof record.width === "number" && Number.isFinite(record.width)) {
    result.width = Math.round(
      Math.min(
        BROWSER_ANNOTATION_PANEL_WIDTH.max,
        Math.max(BROWSER_ANNOTATION_PANEL_WIDTH.min, record.width),
      ),
    );
  }
  const filter = record.filter;
  if (filter && typeof filter === "object" && !Array.isArray(filter)) {
    const raw = filter as Record<string, unknown>;
    const scope = raw.scope === "all" || raw.scope === "component" ? raw.scope : "page";
    const state = raw.state === "resolved" || raw.state === "all" ? raw.state : "open";
    result.filter = {
      scope,
      state,
      ...(typeof raw.destinationTabId === "string" &&
      raw.destinationTabId.length > 0 &&
      raw.destinationTabId.length <= 200
        ? { destinationTabId: raw.destinationTabId }
        : {}),
      ...(raw.importedOnly === true ? { importedOnly: true } : {}),
      ...(raw.includeArchived === true ? { includeArchived: true } : {}),
      ...(scope === "component" &&
      typeof raw.componentKey === "string" &&
      /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/u.test(raw.componentKey)
        ? { componentKey: raw.componentKey }
        : {}),
    };
  }
  return result;
}

/** Which edge of the design tab its agent panel is docked to. */
export type DesignAgentDock = "left" | "right" | "top" | "bottom";
export const DESIGN_AGENT_DOCKS: readonly DesignAgentDock[] = ["left", "right", "top", "bottom"];

/** The design tab's agent panel: where it sits, whether it shows, how big it is. */
export interface DesignAgentPanelState {
  dock: DesignAgentDock;
  open: boolean;
  /** Percentage of the design tab along the dock's axis. */
  size?: number;
}

export interface DesignCanvasTabData {
  canvasId: string;
  /**
   * Absent until the user moves, resizes, shows or hides the panel: it is
   * docked left and shows when the design has an agent in it.
   */
  agentPanel?: DesignAgentPanelState;
}

// Tab information stored in pane leaves
export interface TabInfo {
  id: string;
  type: TabType;
  fileData?: FileTabData;
  /** Data for claude-tmux tabs */
  claudeTmuxData?: ClaudeTmuxData;
  /** The only native-agent identity. `platform: undefined` is unassigned. */
  nativeAgentData?: NativeAgentData;
  /** Data for claude-build tabs */
  buildTabData?: BuildTabData;
  /** Data for a build pipeline's key information tab. */
  keyInformationTabData?: KeyInformationTabData;
  /** Data for backend-owned Multi Review tabs. */
  multiReviewTabData?: MultiReviewTabData;
  /** Data for browser tabs */
  browserData?: BrowserTabData;
  /** Data for pull request tabs */
  pullRequestData?: PullRequestTabData;
  designCanvasData?: DesignCanvasTabData;
  /**
   * The design canvas tab this agent tab is shown inside. An embedded tab
   * stays an ordinary tab of the same pane (the backend, agent mail and tab
   * teardown all find it there), but the tab bar hides it and its host
   * renders it as the design's agent panel.
   */
  embeddedIn?: string;
  /** Data for the Graphs designer tab. */
  graphDesignerData?: GraphDesignerTabData;
  /** Data for a graph run tab. */
  graphRunData?: GraphRunTabData;
  /** Data for an Auto-pipeline tab. */
  autoPipelineData?: AutoPipelineTabData;
  /** Initial prompt to send to agent (only for claude/opencode tabs) */
  initialPrompt?: string;
  /** Renderer-local snapshot of the opening prompt's staged files. */
  initialPromptAttachments?: readonly WorkspaceAttachment[];
  /** Initial commands to execute (only for plain terminal tabs) */
  initialCommands?: string[];
  /** Optional tab chrome title; the tab number is appended by the tab bar. */
  displayTitle?: string;
  /** True when the tab was launched from the review workflow. */
  isReviewTab?: boolean;
  /** The test coverage mode a single review started with, recorded by the backend. */
  reviewTestCoverage?: ReviewTestCoverageMode;
  /**
   * Backend-recorded job this tab runs. Identifies the Resolve tab the action
   * bar reuses, because `displayTitle` can be renamed to anything.
   */
  jobCompletionAction?: "refresh-pr-after-agent-completion";
  /** Presentation-only: structured result datasets are not transcript commentary. */
  hideStructuredOutput?: boolean;
  /**
   * One-shot provider preselect for an unlocked native tab.
   *
   * Distinct from `nativeAgentData.platform`, which is reserved for a
   * committed assignment. The unassigned composer seeds its draft from this
   * field and still lets the user switch providers before the first send.
   */
  initialAgentPlatform?: AgentPlatform;
  /** One-shot model selected when the agent tab was created. */
  initialAgentModel?: string;
  /** One-shot reasoning effort or provider variant selected at creation. */
  initialReasoningEffort?: string;
  /** One-shot Build/Plan selection applied when the agent tab is locked. */
  initialConversationMode?: "build" | "plan";
  /** One-shot fast-mode selection applied when the agent tab is locked. */
  initialFastMode?: boolean;
  /** One-shot execution profile applied before the opening prompt is sent. */
  initialExecutionProfileId?: string;
  /**
   * Durable provider-to-provider conversation handoff rendered ahead of this
   * tab's native transcript. The pane layout stores only this small reference;
   * the sensitive transcript lives in backend handoff storage. Kept after the
   * first destination prompt so transferred history stays visible.
   */
  agentHandoffId?: string;
  /**
   * A handoff this tab has already dispatched. Set on the first destination
   * prompt so a remount cannot prepend the bootstrap a second time, and kept
   * after the snapshot is detached (resume of another session) so that prompt
   * stays hidden rather than rendering as a raw JSON blob.
   */
  consumedAgentHandoffId?: string;
  /** Whether this tab runs setup scripts (used to track completion) */
  isSetupTab?: boolean;
  /** Backend owns PTY creation and bootstrap; the renderer may only attach. */
  backendManagedTerminal?: boolean;
  /** Backend one-shot setup focus decision; retained across renderer saves. */
  setupHandoffConsumed?: boolean;
  /** Exact backend-owned PTY identity to attach to. */
  backendTerminalSessionId?: string;
}

/** Validate the one canonical identity before it reaches the adapter registry. */
export function getNativeAgentData(tab: TabInfo): NativeAgentData | null {
  return tab.type === "agent-native" && isNativeAgentTabData(tab.nativeAgentData)
    ? tab.nativeAgentData
    : null;
}

// A leaf pane contains tabs and content
export interface PaneLeaf {
  kind: "leaf";
  id: string;
  tabs: TabInfo[];
  activeTabId: string | null;
}

// A split pane contains exactly two children (either leaves or nested splits)
export interface PaneSplit {
  kind: "split";
  id: string;
  direction: "horizontal" | "vertical";
  children: [PaneNode, PaneNode]; // Always exactly 2 children
  sizes: [number, number]; // Percentages (should sum to 100)
  depth: number; // Track nesting depth (max 9)
}

// A pane node is either a leaf or a split
export type PaneNode = PaneLeaf | PaneSplit;

// Direction for edge drop zones
export type EdgeDirection = "left" | "right" | "top" | "bottom";

// Droppable ID types for drag-and-drop
export type DroppableId =
  | `tabbar:${string}` // For tab reorder/move within tabbar
  | `edge:${string}:${EdgeDirection}`; // For edge drops to create splits

// Draggable ID type for tabs
export type DraggableTabId = `tab:${string}:pane:${string}`;

// Helper type guards
export function isPaneLeaf(node: PaneNode): node is PaneLeaf {
  return node.kind === "leaf";
}

export function isPaneSplit(node: PaneNode): node is PaneSplit {
  return node.kind === "split";
}

// Helper to parse draggable tab ID
export function parseDraggableTabId(id: string): { tabId: string; paneId: string } | null {
  const match = id.match(/^tab:(.+):pane:(.+)$/);
  if (!match) return null;
  return { tabId: match[1]!, paneId: match[2]! };
}

// Helper to parse edge droppable ID
export function parseEdgeDroppableId(
  id: string,
): { paneId: string; direction: EdgeDirection } | null {
  const match = id.match(/^edge:(.+):(left|right|top|bottom)$/);
  if (!match) return null;
  return { paneId: match[1]!, direction: match[2] as EdgeDirection };
}

// Helper to create IDs
export function createDraggableTabId(tabId: string, paneId: string): DraggableTabId {
  return `tab:${tabId}:pane:${paneId}`;
}

/**
 * The element id of a pane tab, which its pane's panel is labelled by. Pane and
 * tab ids repeat across environments, and an IDREF cannot contain whitespace.
 */
export function createPaneTabElementId(
  environmentId: string | undefined,
  paneId: string,
  tabId: string,
): string {
  return ["pane-tab", environmentId ?? "", paneId, tabId]
    .map((part) => encodeURIComponent(part))
    .join(":");
}

export function createEdgeDroppableId(paneId: string, direction: EdgeDirection): DroppableId {
  return `edge:${paneId}:${direction}`;
}

export function createTabbarDroppableId(paneId: string): DroppableId {
  return `tabbar:${paneId}`;
}

// Maximum nesting depth for splits
export const MAX_SPLIT_DEPTH = 9;
