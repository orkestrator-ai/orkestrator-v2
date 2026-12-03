import type { WorkspaceAttachment } from "@/components/chat/NativeAttachmentMenu";
// Context for sharing terminal functionality across components
import { createContext, useContext, useCallback, useMemo, useState, ReactNode } from "react";
import { MAX_TABS_PER_ENVIRONMENT } from "@orkestrator/protocol/pane-layout";

// Terminal-specific tab types
// `cursor` and `antigravity` name a platform's tab but are always created
// native: neither has a terminal mode.
export type TerminalTabType =
  "plain" | "claude" | "opencode" | "codex" | "cursor" | "grok" | "pi" | "antigravity" | "root";
export type CreatableTabType =
  | TerminalTabType
  | "agent-native"
  | "auto-pipeline"
  | "browser"
  | "design-canvas"
  | "graph-designer"
  | "graph-run"
  | "key-information"
  | "multi-review"
  | "pull-request";
export type AgentLaunchModeOverride = "cli" | "native" | "tmux";

// All tab types including file viewer and native agent tabs
export type TabType =
  | TerminalTabType
  | "auto-pipeline"
  | "browser"
  | "design-canvas"
  | "graph-designer"
  | "graph-run"
  | "file"
  | "agent-native"
  | "claude-tmux"
  | "claude-build"
  | "key-information"
  | "multi-review"
  | "pull-request";

// Maximum number of tabs allowed, counted as the tab bar shows them
// (`countTabsTowardLimit`: an agent embedded in a design is not a tab of its own).
export const MAX_TABS = MAX_TABS_PER_ENVIRONMENT;

// Options for creating a tab
export interface CreateTabOptions {
  canvasId?: string;
  /**
   * Design canvas placement: an adjacent split (default) or a tab in the
   * current pane. A split falls back to the current pane at maximum depth.
   */
  designPlacement?: "split" | "current";
  /** Caller-owned ID used to bind durable backend work to the tab before it mounts. */
  tabId?: string;
  /**
   * Open this native agent directly inside the given design canvas tab.
   * The design's embedded agent shares its tab slot.
   */
  embedIn?: string;
  /** Focus an existing caller-owned tab instead of treating its id as a collision. */
  activateExistingTab?: boolean;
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
  /** Hide schema-constrained machine datasets while retaining transcript commentary. */
  hideStructuredOutput?: boolean;
  /** Optional one-shot agent launch mode that overrides repository/global defaults. */
  agentLaunchMode?: AgentLaunchModeOverride;
  /** Bind a native tab to the selected provider even without an opening prompt. */
  lockNativePlatform?: boolean;
  /** Optional one-shot model selection for this agent tab. */
  initialAgentModel?: string;
  /** Optional one-shot reasoning effort or provider variant for this agent tab. */
  initialReasoningEffort?: string;
  /** One-shot Build/Plan selection applied when the agent tab is locked. */
  initialConversationMode?: "build" | "plan";
  /** One-shot Fast/Normal selection applied when the agent tab is locked. */
  initialFastMode?: boolean;
  /** Initial backend-local address for browser tabs. */
  initialUrl?: string;
  /** The pull request a `pull-request` tab shows, and the view to open on. */
  pullRequest?: import("@/types/paneLayout").PullRequestTabData;
  /** The template a Graphs designer tab opens on (one designer tab per environment). */
  graphTemplate?: import("@orkestrator/protocol/graphs/library").GraphTemplateRef;
  /**
   * The source agent tab an `auto-pipeline` tab drafts from (one tab per
   * source; opening it again focuses that tab).
   */
  autoPipeline?: import("@/types/paneLayout").AutoPipelineTabData;
  /** The run a `graph-run` tab shows (one tab per run; opening it again focuses that tab). */
  graphRun?: import("@/types/paneLayout").GraphRunTabData;
  /**
   * The build pipeline whose key information or notes a `key-information` tab
   * shows (one tab per pipeline and view; opening it again focuses that tab).
   */
  keyInformation?: import("@/types/paneLayout").KeyInformationTabData;
  /** Existing authoritative workflow opened by a Multi Review tab. */
  multiReviewId?: string;
  /** Reviewer transcript opened inside an existing Multi Review workflow. */
  multiReviewReviewerId?: string;
  /**
   * With {@link multiReviewId} naming a build pipeline: the review pass the
   * Multi Review tab shows, out of that pipeline's record.
   */
  multiReviewPipelinePass?: string;
  /** Existing native provider session opened from a backend-owned workflow. */
  resumeSessionId?: string;
  /** Refuse to replace a missing resume target with a fresh empty session. */
  requireExistingResumeSession?: boolean;
}

// Options for creating a file tab
export interface CreateFileTabOptions {
  /** Whether to show diff view instead of regular file view */
  isDiff?: boolean;
  /** Git status of the file (M=modified, A=added, D=deleted, ?=untracked) */
  gitStatus?: string;
  /** One-based source location to reveal after opening the file. */
  lineNumber?: number;
  columnNumber?: number;
  /** Open a backend-rendered change diff (historical identity or live row). */
  changeDiff?: import("@/types/paneLayout").ChangeDiffTarget;
}

interface TerminalContextValue {
  // Terminal write function
  terminalWrite: ((data: string) => Promise<void>) | null;
  setTerminalWrite: (write: ((data: string) => Promise<void>) | null) => void;

  // PR URL detection from terminal output
  lastPrUrl: string | null;
  setLastPrUrl: (url: string | null) => void;

  // Tab management
  /**
   * Attempts to present a tab and reports whether it was created or an allowed
   * existing tab was activated. Callers that create durable state for a new tab
   * use `false` to roll that state back when presentation is unavailable.
   */
  createTab: ((type: CreatableTabType, options?: CreateTabOptions) => boolean) | null;
  setCreateTab: (
    fn: ((type: CreatableTabType, options?: CreateTabOptions) => boolean) | null,
  ) => void;
  /** Selects a tab of the active pane by 0-based index; `LAST_TAB_INDEX` is the last. */
  selectTab: ((index: number) => void) | null;
  setSelectTab: (fn: ((index: number) => void) | null) => void;
  closeActiveTab: (() => void) | null;
  setCloseActiveTab: (fn: (() => void) | null) => void;
  tabCount: number;
  setTabCount: (count: number) => void;

  // File tab management
  createFileTab: ((filePath: string, options?: CreateFileTabOptions) => void) | null;
  setCreateFileTab: (
    fn: ((filePath: string, options?: CreateFileTabOptions) => void) | null,
  ) => void;
  openFilePaths: string[];
  setOpenFilePaths: (paths: string[]) => void;
}

const TerminalContext = createContext<TerminalContextValue | null>(null);

interface TerminalProviderProps {
  children: ReactNode;
}

export function TerminalProvider({ children }: TerminalProviderProps) {
  const [terminalWrite, setTerminalWriteState] = useState<((data: string) => Promise<void>) | null>(
    null,
  );
  const [lastPrUrl, setLastPrUrl] = useState<string | null>(null);
  const [createTabFn, setCreateTabFn] = useState<
    ((type: CreatableTabType, options?: CreateTabOptions) => boolean) | null
  >(null);
  const [selectTabFn, setSelectTabFn] = useState<((index: number) => void) | null>(null);
  const [closeActiveTabFn, setCloseActiveTabFn] = useState<(() => void) | null>(null);
  const [tabCount, setTabCount] = useState(0);
  const [createFileTabFn, setCreateFileTabFn] = useState<
    ((filePath: string, options?: CreateFileTabOptions) => void) | null
  >(null);
  const [openFilePaths, setOpenFilePaths] = useState<string[]>([]);

  // Note: The setters below use the pattern `setState(() => fn)` instead of `setState(fn)`.
  // This is intentional - when storing functions in React state, passing the function directly
  // to setState would cause React to interpret it as a state updater function (like setState(prev => ...)).
  // Wrapping it in an arrow function `() => fn` ensures React treats it as the new state value.
  const setTerminalWrite = useCallback((write: ((data: string) => Promise<void>) | null) => {
    setTerminalWriteState(() => write);
  }, []);

  const setCreateTab = useCallback(
    (fn: ((type: CreatableTabType, options?: CreateTabOptions) => boolean) | null) => {
      setCreateTabFn(() => fn);
    },
    [],
  );

  const setSelectTab = useCallback((fn: ((index: number) => void) | null) => {
    setSelectTabFn(() => fn);
  }, []);

  const setCloseActiveTab = useCallback((fn: (() => void) | null) => {
    setCloseActiveTabFn(() => fn);
  }, []);

  const setCreateFileTab = useCallback(
    (fn: ((filePath: string, options?: CreateFileTabOptions) => void) | null) => {
      setCreateFileTabFn(() => fn);
    },
    [],
  );

  // Memoized so a re-render of the provider's parent (App re-renders on every
  // environment-store write) does not hand consumers a brand-new context value
  // when none of the terminal state actually changed. The registered functions
  // and state values are the dependencies; the setters are all stable.
  const value = useMemo<TerminalContextValue>(
    () => ({
      terminalWrite,
      setTerminalWrite,
      lastPrUrl,
      setLastPrUrl,
      createTab: createTabFn,
      setCreateTab,
      selectTab: selectTabFn,
      setSelectTab,
      closeActiveTab: closeActiveTabFn,
      setCloseActiveTab,
      tabCount,
      setTabCount,
      createFileTab: createFileTabFn,
      setCreateFileTab,
      openFilePaths,
      setOpenFilePaths,
    }),
    [
      terminalWrite,
      setTerminalWrite,
      lastPrUrl,
      createTabFn,
      setCreateTab,
      selectTabFn,
      setSelectTab,
      closeActiveTabFn,
      setCloseActiveTab,
      tabCount,
      createFileTabFn,
      setCreateFileTab,
      openFilePaths,
    ],
  );

  return <TerminalContext.Provider value={value}>{children}</TerminalContext.Provider>;
}

export function useTerminalContext(): TerminalContextValue {
  const context = useContext(TerminalContext);
  if (!context) {
    throw new Error("useTerminalContext must be used within a TerminalProvider");
  }
  return context;
}

export function useOptionalTerminalContext(): TerminalContextValue | null {
  return useContext(TerminalContext);
}
