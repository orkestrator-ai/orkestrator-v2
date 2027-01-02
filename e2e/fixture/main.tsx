import { configStore } from "../../apps/web/src/stores/configStore";
import {
  StatusReadabilityFixture,
  installStatusReadabilityFixture,
} from "./StatusReadabilityFixture";
import { TicketViewsFixture, installTicketViewsFixture } from "./TicketViewsFixture";
import { TabStylesFixture, installTabStylesFixture } from "./TabStylesFixture";
import { DesignAgentDockFixture } from "./DesignAgentDockFixture";
import { LinearBoardDragFixture } from "./LinearBoardDragFixture";
import { LinearBoardAssigneesFixture } from "./LinearBoardAssigneesFixture";
import { LinearBoardLabelsFixture } from "./LinearBoardLabelsFixture";
import { installLinearCommentFixture, LinearCommentFixture } from "./LinearCommentFixture";
import { EndedAgentFixture } from "./EndedAgentFixture";
import { SessionHistoryControlsFixture } from "./SessionHistoryControlsFixture";
import {
  QueuedAttachmentTranscript,
  readQueuedAttachmentTranscript,
  recordQueuedAttachmentSteer,
} from "./queued-attachment-transcript";
import { CoordinatorPlanDecisionFixture } from "./CoordinatorPlanDecisionFixture";
import { CursorPlanCardFixture } from "./CursorPlanCardFixture";
import { NativeDockNoticeFixture } from "./NativeDockNoticeFixture";
import { AutoPipelineFixture, installAutoPipelineFixture } from "./AutoPipelineFixture";
import {
  CoordinatorActionsTranscriptFixture,
  CoordinatorActionsFixture,
} from "./CoordinatorActionsFixture";
import { SchedulerStatusFixture } from "./SchedulerStatusFixture";
import { FocusVisibilityFixture } from "./FocusVisibilityFixture";
import { PinnedScrollFixture } from "./PinnedScrollFixture";
import { SidebarMotionFixture } from "../../apps/web/src/test/SidebarMotionFixture";
import { HtmlPreviewFixture } from "./HtmlPreviewFixture";
import { SuborkGroupFixture } from "./SuborkGroupFixture";
import { HoverWashesFixture, installHoverWashesFixture } from "./HoverWashesFixture";
import { ProjectHomeMessageApprovalFixture } from "./ProjectHomeMessageApprovalFixture";
import { ProjectCopyFixture } from "./ProjectCopyFixture";
import { WorkerQuestionApprovalFixture } from "./WorkerQuestionApprovalFixture";
import {
  installNodeActionRequestsFixture,
  NodeActionRequestsFixture,
} from "./NodeActionRequestsFixture";
import { DiffBaseFixture, installDiffBaseFixture } from "./DiffBaseFixture";
import { FilesEmptySpaceFixture, installFilesEmptySpaceFixture } from "./FilesEmptySpaceFixture";
import { FileSyncFixture, installFileSyncFixture } from "./FileSyncFixture";
import { NativeResumeSessionFixture } from "./NativeResumeSessionFixture";
import { PiLaunchDefaultsFixture } from "./PiLaunchDefaultsFixture";
import { AgentAccountStatusFixture } from "./AgentAccountStatusFixture";
import { EnvironmentStatusMarkerFixture } from "./EnvironmentStatusMarkerFixture";
import { AlertsPaneFixture, installAlertsPaneFixture } from "./AlertsPaneFixture";
import { EnvironmentAttentionFixture } from "./EnvironmentAttentionFixture";
import { RepositoryEnvironmentListFixture } from "../../apps/web/src/test/RepositoryEnvironmentListFixture";
import { ProjectSearchMachinesFixture } from "../../apps/web/src/test/ProjectSearchMachinesFixture";
import { CommandPaletteHistoryFixture } from "./CommandPaletteHistoryFixture";
import { RemoteEnvironmentRowsFixture } from "../../apps/web/src/test/RemoteEnvironmentRowsFixture";
import { NativeAttachmentsFixture } from "./NativeAttachmentsFixture";
import { CursorScreenRecordingFixture } from "./CursorScreenRecordingFixture";
import { NativeMessageSpacingFixture } from "./NativeMessageSpacingFixture";
import { ChangeTrackingFixture, installChangeTrackingFixture } from "./changeTracking";
import { StructuredReviewLayoutFixture } from "./StructuredReviewLayoutFixture";
import { AnnotationDestinationLayoutFixture } from "./AnnotationDestinationLayoutFixture";
import {
  AnnotationComponentGroupsFixture,
  installAnnotationComponentGroupsFixture,
} from "./AnnotationComponentGroupsFixture";
import { RichInteractionReviewFixture } from "./RichInteractionReviewFixture";
import { ClaudeInteractionsFixture } from "./ClaudeInteractionsFixture";
import { RememberRulePanelFixture } from "./RememberRulePanelFixture";
import {
  AgentLaunchDialog,
  type AgentLaunchSelection,
} from "../../apps/web/src/components/launch/AgentLaunchDialog";
import { OpenCodePipelineTranscriptFixture } from "./OpenCodePipelineTranscriptFixture";
import { TmuxComposeFocusFixture, installTmuxComposeFocusFixture } from "./TmuxComposeFocusFixture";
import { AgentUsageFixture } from "./AgentUsageFixture";
import { AddProjectDialogFixture } from "./AddProjectDialogFixture";
import { BackgroundTaskOutcomeFixture } from "./BackgroundTaskOutcomeFixture";
import { WorkflowAgentsFixture } from "./WorkflowAgentsFixture";
import { CodexSubagentCardsFixture } from "./CodexSubagentCardsFixture";
import { MachinesSettingsFixture } from "./MachinesSettingsFixture";
import { DesignCanvasFixture, installDesignCanvasFixture } from "./DesignCanvasFixture";
import { DesignAgentLinksFixture, installDesignAgentLinksFixture } from "./DesignAgentLinksFixture";
import { MenuPlacementFixture } from "./MenuPlacementFixture";
import { HomeMentionDockFixture } from "./HomeMentionDockFixture";
import { KeyboardShortcutsDialog } from "@/components/layout/KeyboardShortcutsDialog";
import { ComposerIconPickersFixture } from "./ComposerIconPickersFixture";
import { AcknowledgeActionsFixture } from "./AcknowledgeActionsFixture";
import { ComposerNarrowToolsFixture } from "./ComposerNarrowToolsFixture";
import { FeaturesComposeFixture, TerminalComposeFixture } from "./ComposeFramesFixture";
import { QueuedPromptEditFixture } from "./QueuedPromptEditFixture";
import { ReadCoordinatorFixture } from "./ReadCoordinatorFixture";
import { CoordinatorPaneTreeFixture } from "./CoordinatorPaneTreeFixture";
import { StreamingTranscriptFixture } from "./StreamingTranscriptFixture";
import { FullscreenSettingsFixture } from "./FullscreenSettingsFixture";
import { SelfImprovementSettingsFixture } from "./SelfImprovementSettingsFixture";
import { SettingsMachineFixture } from "./SettingsMachineFixture";
import { GlobalSettingsFixture } from "./GlobalSettingsFixture";
import { CapabilitiesFixture } from "./CapabilitiesFixture";
import { SettingsSearchFixture } from "./SettingsSearchFixture";
import { GitHubCliSetupFixture } from "./GitHubCliSetupFixture";
import { AgentsMdApprovalFixture } from "./AgentsMdApprovalFixture";
import { GraphRunFlowFixture } from "./GraphRunFlowFixture";
import { KeyInformationTabFixture } from "./KeyInformationTabFixture";
import { MultiReviewFlowFixture } from "./MultiReviewFlowFixture";
import { ReviewValidationTestsFixture } from "./ReviewValidationTestsFixture";
import { DeliveryPolicyFixture } from "./DeliveryPolicyFixture";
import { TicketViewFixture } from "./TicketViewFixture";
import { PipelineFlowFixture } from "./PipelineFlowFixture";
import { ProjectReviewSettingsFixture } from "./ProjectReviewSettingsFixture";
import { Virtuoso, type VirtuosoHandle } from "react-virtuoso";
import { StrictMode, Suspense, lazy, createRef, useEffect, useRef, useState } from "react";
import { renderFixtureRoot } from "./render-fixture-root";
import {
  CommandNodeScopeProvider,
  WindowScopeProvider,
} from "../../apps/web/src/lib/node-scope/providers";
import { DndContext } from "@dnd-kit/core";
import { SortableContext } from "@dnd-kit/sortable";
import "../../apps/web/src/index.css";
import { DesignLaunchButton } from "../../apps/web/src/components/design/DesignLaunchButton";
import {
  CreateEnvironmentDialog,
  type ClaudeOptions,
} from "../../apps/web/src/components/environments/CreateEnvironmentDialog";
import { BrowserTab } from "../../apps/web/src/components/browser/BrowserTab";
import { formatPreviewServiceUri } from "@orkestrator/protocol/preview-services";
import {
  FIXTURE_BACKEND_INSTANCE_ID,
  FIXTURE_ENVIRONMENT_ID,
  FIXTURE_SERVICE_ID,
  fixturePreviewCapabilities,
  fixturePreviewSnapshot,
} from "@orkestrator/protocol/testing/preview-contract-fixtures";
import { NativeComposeBar } from "../../apps/web/src/components/chat/NativeComposeBar";
import type { NativeComposeWaitingMessage } from "../../apps/web/src/components/chat/QueuedPromptStack";
import { QueuedPromptsDialog } from "../../apps/web/src/components/chat/QueuedPromptsDialog";
import { AgentThinkingIndicator } from "../../apps/web/src/components/chat/AgentThinkingIndicator";
import { NativeChatShell } from "../../apps/web/src/components/chat/NativeChatShell";
import { MessageShell } from "../../apps/web/src/components/chat/MessageShell";
import { MentionableInput } from "../../apps/web/src/components/chat/MentionableInput";
import { AgentModelPicker } from "../../apps/web/src/components/chat/AgentModelPicker";
import type { MentionableInputRef } from "../../apps/web/src/components/chat/MentionableInput";
import {
  COMPOSE_MAX_INPUT_HEIGHT,
  COMPOSE_MIN_INPUT_HEIGHT,
} from "../../apps/web/src/components/chat/compose-metrics";
import { DiffViewerTab } from "../../apps/web/src/components/terminal/DiffViewerTab";
import {
  addedFileDiffBody,
  diffFixtureObjectId,
  diffFixtureResourceKey,
  liveDiffFixtureBody,
  type DiffFixtureStatus,
} from "./diffViewerBackend";
import { TiptapMarkdownEditor } from "../../apps/web/src/components/markdown/TiptapMarkdownEditor";
import { MonacoConflictFixture } from "./MonacoConflictFixture";
import { MonacoFileEditor } from "../../apps/web/src/components/terminal/MonacoFileEditor";
import { ChangedFileItem } from "../../apps/web/src/components/files-panel/ChangedFileItem";
import { installKeepAwakeFixture, KeepAwakeFixture } from "./KeepAwakeFixture";
import { MobileAppShellLayout } from "../../apps/web/src/components/layout/MobileAppShellLayout";
import {
  PullRequestCheckStatus,
  PullRequestCheckStatusAnnouncement,
} from "../../apps/web/src/components/layout/PullRequestCheckStatus";
import { SystemUsageIndicator } from "../../apps/web/src/components/layout/SystemUsageIndicator";
import { TAB_STRIP_CLASS } from "../../apps/web/src/components/pane-layout/TabShell";
import { ProjectSearchBar } from "../../apps/web/src/components/sidebar/ProjectSearchBar";
import { SortableProjectFolder } from "../../apps/web/src/components/sidebar/SortableProjectFolder";
import { SortableProjectGroup } from "../../apps/web/src/components/sidebar/SortableProjectGroup";
import { Button } from "../../apps/web/src/components/ui/button";
import { cn } from "../../apps/web/src/lib/utils";
import {
  projectFolderDragId,
  resolveSortProjectFolder,
} from "../../apps/web/src/lib/project-folders";
import { useEnvironmentStore } from "../../apps/web/src/stores/environmentStore";
import { useProjectStore } from "../../apps/web/src/stores";
import { usePaneLayoutStore } from "../../apps/web/src/stores/paneLayoutStore";
import type { Project } from "../../apps/web/src/types";
import {
  ReviewLaunchDialog,
  type ReviewLaunchSelection,
  type ReviewModelCatalog,
} from "../../apps/web/src/components/review/ReviewLaunchDialog";
import {
  MultiReviewLaunchDialog,
  type MultiReviewLaunchSelection,
} from "../../apps/web/src/components/review/MultiReviewLaunchDialog";
import { MultiReviewTab } from "../../apps/web/src/components/review/MultiReviewTab";
import { MultiReviewDefaultsEditor } from "../../apps/web/src/components/settings/agent/MultiReviewDefaultsEditor";
import { ReviewValidationStatus } from "../../apps/web/src/components/review/ReviewValidationStatus";
import { BuildChatTab } from "../../apps/web/src/components/build-pipeline/BuildChatTab";
import {
  useBuildPipelineStore,
  type BuildPipeline,
} from "../../apps/web/src/stores/buildPipelineStore";
import { useMultiReviewStore } from "../../apps/web/src/stores/multiReviewStore";
import type { GitFileChange } from "../../apps/web/src/lib/backend";
import type { MultiReviewWorkflow } from "@orkestrator/protocol/multi-review";
import { buildInitialPromptWithAttachmentReferences } from "@orkestrator/protocol/initial-prompt-attachments";
import {
  attachmentsSteerByPath,
  queuedPromptSteerable,
  queuedSteerNote,
  RETURNING_TO_QUEUE_NOTE,
  waitingInterruptNotice,
} from "../../apps/web/src/components/native-agent/auto-steer";
import { queuedPromptAttachments } from "../../apps/web/src/lib/chat/queued-prompt-text";
import type { AgentSettingsTier } from "@orkestrator/protocol/agent-settings";
import type { ReviewValidationRun } from "@orkestrator/protocol/review-workflow";
import { useVirtuosoScrollState } from "../../apps/web/src/hooks/useVirtuosoScrollState";
import { appCommandStore } from "../../apps/web/src/test/app-command-store";

const PullRequestCodeFixture = lazy(async () => ({
  default: (await import("./PullRequestCodeFixture")).PullRequestCodeFixture,
}));
const PullRequestMergeMenuFixture = lazy(async () => ({
  default: (await import("./PullRequestMergeMenuFixture")).PullRequestMergeMenuFixture,
}));
const PullRequestFailedChecksFixture = lazy(async () => {
  const fixture = await import("./PullRequestFailedChecksFixture");
  fixture.installPullRequestFailedChecksFixture();
  return { default: fixture.PullRequestFailedChecksFixture };
});
const PullRequestEnvironmentsFixture = lazy(async () => ({
  default: (await import("./PullRequestEnvironmentsFixture")).PullRequestEnvironmentsFixture,
}));
const PullRequestNotFoundFixture = lazy(async () => ({
  default: (await import("./PullRequestNotFoundFixture")).PullRequestNotFoundFixture,
}));
const MarkdownEditorDiagramFixture = lazy(async () => ({
  default: (await import("./MarkdownEditorDiagramFixture")).MarkdownEditorDiagramFixture,
}));
const RichBlockNoticesFixture = lazy(async () => ({
  default: (await import("./RichBlockNoticesFixture")).RichBlockNoticesFixture,
}));
const TestListBlockFixture = lazy(async () => ({
  default: (await import("./TestListBlockFixture")).TestListBlockFixture,
}));
const ExpandedViewersFixture = lazy(async () => ({
  default: (await import("./ExpandedViewersFixture")).ExpandedViewersFixture,
}));
const CodeHighlightingFixture = lazy(async () => ({
  default: (await import("./CodeHighlightingFixture")).CodeHighlightingFixture,
}));

const DataSavingGatewayFixture = lazy(async () => ({
  default: (await import("./DataSavingGatewayFixture")).DataSavingGatewayFixture,
}));

const SidebarDragFixture = lazy(async () => ({
  default: (await import("../../apps/web/src/test/SidebarDragFixture")).SidebarDragFixture,
}));

const EnvironmentLinksFixture = lazy(async () => ({
  default: (await import("./EnvironmentLinksFixture")).EnvironmentLinksFixture,
}));

const RichTranscriptPerfFixture = lazy(async () => ({
  default: (await import("./RichTranscriptPerfFixture")).RichTranscriptPerfFixture,
}));

const StaticHtmlArtifactFixture = lazy(async () => ({
  default: (await import("./StaticHtmlArtifactFixture")).StaticHtmlArtifactFixture,
}));

const ProjectSearchScalePerfFixture = lazy(async () => ({
  default: (await import("./ProjectSearchScalePerfFixture")).ProjectSearchScalePerfFixture,
}));

const DesignLibraryPerfFixture = lazy(async () => ({
  default: (await import("./DesignLibraryPerfFixture")).DesignLibraryPerfFixture,
}));

const TranscriptListRendersFixture = lazy(async () => ({
  default: (await import("./TranscriptListRendersFixture")).TranscriptListRendersFixture,
}));
const TranscriptPagingFixture = lazy(async () => ({
  default: (await import("./TranscriptPagingFixture")).TranscriptPagingFixture,
}));

const DesignAgentDraftFixture = lazy(async () => ({
  default: (await import("./DesignAgentDraftFixture")).DesignAgentDraftFixture,
}));

const NativeHeldSendFixture = lazy(async () => ({
  default: (await import("./NativeHeldSendFixture")).NativeHeldSendFixture,
}));

const TerminalCornerToolbarFixture = lazy(async () => ({
  default: (await import("./TerminalCornerToolbarFixture")).TerminalCornerToolbarFixture,
}));

const TerminalFindFixture = lazy(async () => ({
  default: (await import("./TerminalFindFixture")).TerminalFindFixture,
}));

const TerminalImagePasteFixture = lazy(async () => ({
  default: (await import("./TerminalImagePasteFixture")).TerminalImagePasteFixture,
}));
const TerminalLinksFixture = lazy(async () => ({
  default: (await import("./TerminalLinksFixture")).TerminalLinksFixture,
}));

const ProjectNavigationFixture = lazy(async () => ({
  default: (await import("./ProjectNavigationFixture")).ProjectNavigationFixture,
}));

const ProjectNotesFixture = lazy(async () => ({
  default: (await import("./ProjectNotesFixture")).ProjectNotesFixture,
}));

const CoordinatorExplanationsFixture = lazy(async () => ({
  default: (await import("./CoordinatorExplanationsFixture")).CoordinatorExplanationsFixture,
}));
const CoordinatorActivityFixture = lazy(async () => ({
  default: (await import("./CoordinatorActivityFixture")).CoordinatorActivityFixture,
}));
const TabLaunchOverrideFixture = lazy(async () => ({
  default: (await import("./TabLaunchOverrideFixture")).TabLaunchOverrideFixture,
}));

const PipelineWorkerMailFixture = lazy(async () => ({
  default: (await import("./PipelineWorkerMailFixture")).PipelineWorkerMailFixture,
}));
const FocusHairlineFixture = lazy(async () => {
  const fixture = await import("./FocusHairlineFixture");
  fixture.installFocusHairlineFixture();
  return { default: fixture.FocusHairlineFixture };
});
const ProviderFailureFixture = lazy(async () => ({
  default: (await import("./ProviderFailureFixture")).ProviderFailureFixture,
}));
const MailTilesFixture = lazy(async () => ({
  default: (await import("./MailTilesFixture")).MailTilesFixture,
}));
const TmuxMailTilesFixture = lazy(async () => {
  const fixture = await import("./TmuxMailTilesFixture");
  fixture.installTmuxMailTilesFixture();
  return { default: fixture.TmuxMailTilesFixture };
});

const CloseRetentionFixture = lazy(async () => ({
  default: (await import("./CloseRetentionFixture")).CloseRetentionFixture,
}));
const PaneBreakpointFixture = lazy(async () => ({
  default: (await import("./PaneBreakpointFixture")).PaneBreakpointFixture,
}));
const StartupShapeFixture = lazy(async () => ({
  default: (await import("./StartupShapeFixture")).StartupShapeFixture,
}));
const SetupRecoveryFixture = lazy(async () => ({
  default: (await import("./SetupRecoveryFixture")).SetupRecoveryFixture,
}));

const CoordinatorUserMessageFixture = lazy(async () => ({
  default: (await import("./CoordinatorUserMessageFixture")).CoordinatorUserMessageFixture,
}));
const CoordinatorStandingInstructionFixture = lazy(async () => ({
  default: (await import("./CoordinatorStandingInstructionFixture"))
    .CoordinatorStandingInstructionFixture,
}));
const FloatingNoticesFixture = lazy(async () => ({
  default: (await import("./FloatingNoticesFixture")).FloatingNoticesFixture,
}));
const AutoMergeErrorFixture = lazy(async () => ({
  default: (await import("./AutoMergeErrorFixture")).AutoMergeErrorFixture,
}));
const ToolbarTooltipClearanceFixture = lazy(async () => ({
  default: (await import("./ToolbarTooltipClearanceFixture")).ToolbarTooltipClearanceFixture,
}));
const EnvironmentNetworkPolicyFixture = lazy(async () => ({
  default: (await import("./EnvironmentNetworkPolicyFixture")).EnvironmentNetworkPolicyFixture,
}));
const EnvironmentSettingsDrawerFixture = lazy(async () => ({
  default: (await import("./EnvironmentSettingsDrawerFixture")).EnvironmentSettingsDrawerFixture,
}));
const SidebarActivityProbeFixture = lazy(async () => ({
  default: (await import("./SidebarActivityProbeFixture")).SidebarActivityProbeFixture,
}));

declare global {
  interface Window {
    lastCreateEnvironmentOptions?: ClaudeOptions;
  }
}

const KeyboardShortcutsFixture = lazy(() =>
  import("./KeyboardShortcutsFixture").then((module) => ({
    default: module.KeyboardShortcutsFixture,
  })),
);

function assertFixtureArgs(
  command: string,
  actual: Record<string, unknown> | undefined,
  expected: Record<string, unknown>,
) {
  const actualEntries = Object.entries(actual ?? {}).sort(([left], [right]) =>
    left.localeCompare(right),
  );
  const expectedEntries = Object.entries(expected).sort(([left], [right]) =>
    left.localeCompare(right),
  );

  if (JSON.stringify(actualEntries) !== JSON.stringify(expectedEntries)) {
    throw new Error(`Unexpected arguments for fixture command: ${command}`);
  }
}

function CreateEnvironmentFixture() {
  const [open, setOpen] = useState(true);

  return (
    <main className="min-h-screen bg-background p-4 text-foreground">
      <button type="button" onClick={() => setOpen(true)}>
        Reopen dialog
      </button>
      <CreateEnvironmentDialog
        open={open}
        onOpenChange={setOpen}
        projectId={
          window.location.search.includes("launchBase=") ? "launch-base-fixture" : undefined
        }
        onCreate={async (options) => {
          window.lastCreateEnvironmentOptions = options;
        }}
        defaultPortMappings={[{ containerPort: 3000, hostPort: 3000, protocol: "tcp" }]}
      />
    </main>
  );
}

function installLaunchBaseFixture(state: string) {
  window.orkestrator = {
    invoke: async <T,>(command: string, args?: { retry?: boolean }) => {
      if (command !== "get_project_base_branch_tip") throw new Error(`Unknown command: ${command}`);
      if (state === "resolving") return new Promise<T>(() => {});
      if (state === "unavailable") {
        return {
          branch: "main",
          commit: null,
          launchEligible: false,
          unavailableReason: "The project's origin remote is missing",
        } as T;
      }
      const fresh = state === "fresh" || args?.retry;
      return {
        branch: "main",
        ref: state === "local" ? "main" : "origin/main",
        commit: (fresh ? "a1" : "c3").repeat(20),
        launchEligible: true,
        fetched: fresh === true,
        ...(state === "stale" && !fresh ? { fetchError: "Remote unavailable" } : {}),
      } as T;
    },
  } as Window["orkestrator"];
}

/** Installed before the fixture renders. */
function installDesignLaunchFixture() {
  // A healthy protocol-v2 backend with an empty design library.
  const capabilities = {
    protocolVersion: 2,
    responseVersion: 1,
    snapshot: true,
    operations: true,
    sync: true,
    save: true,
    history: true,
    lifecycle: true,
    rendererHealth: true,
    library: true,
    batch: true,
    sessions: true,
    validation: true,
    hierarchyPaging: true,
  };
  const ok = <T,>(value: unknown) => ({ ok: true, value }) as T;
  window.orkestrator = {
    invoke: async <T,>(command: string, args?: unknown) => {
      if (command === "write_local_file")
        return `/tmp/design-fixture/${(args as { filePath: string }).filePath}` as T;
      if (command === "design_action") return [] as T;
      if (command === "design_get_launch")
        return { installationId: "fixture", namespace: "ns", operations: [], more: false } as T;
      if (command === "design_capabilities") return ok<T>(capabilities);
      if (command === "design_readiness")
        return ok<T>({
          capabilities,
          storage: { available: true, canvases: 0, limit: 256 },
          renderer: {
            state: "ready",
            ready: true,
            message: "Design renderer is ready",
            queued: 0,
            running: 0,
            generation: 1,
            executableConfigured: false,
          },
        });
      if (command === "design_library")
        return ok<T>({
          entries: [],
          total: 0,
          quota: {
            live: 0,
            liveLimit: 256,
            deleted: 0,
            deletedLimit: 32,
            deletedBytes: 0,
            deletedBytesLimit: 128 * 1024 * 1024,
          },
        });
      throw new Error(`Unknown backend command: ${command}`);
    },
  } as Window["orkestrator"];
}

function DesignLaunchFixture() {
  useEffect(() => {
    appCommandStore(usePaneLayoutStore.def).getState().initialize(null, "design-fixture");
    appCommandStore(useEnvironmentStore.def).setState({
      environments: [
        {
          id: "design-fixture",
          environmentType: "local",
          status: "running",
          containerId: null,
          worktreePath: "/tmp/design-fixture",
        } as import("../../apps/web/src/types").Environment,
      ],
    });
    appCommandStore(usePaneLayoutStore.def).setState((state) => ({
      hydration: new Map(state.hydration).set("design-fixture", "done"),
    }));
  }, []);

  return (
    <main className="min-h-screen bg-background p-4 text-foreground">
      <DesignLaunchButton
        environmentId="design-fixture"
        disabled={false}
        tabCount={0}
        createTab={() => true}
      />
    </main>
  );
}

function installBrowserServiceFixture() {
  window.orkestrator = {
    invoke: async <T,>(command: string) => {
      if (command === "get_preview_capabilities") return fixturePreviewCapabilities() as T;
      if (command === "get_preview_services") return fixturePreviewSnapshot() as T;
      throw new Error(`Unknown backend command: ${command}`);
    },
  } as Window["orkestrator"];
}

function BrowserFixture({ service }: { service: boolean }) {
  const empty = new URLSearchParams(window.location.search).has("empty");
  const url = service
    ? formatPreviewServiceUri({
        backendInstanceId: FIXTURE_BACKEND_INSTANCE_ID,
        environmentId: FIXTURE_ENVIRONMENT_ID,
        serviceId: FIXTURE_SERVICE_ID,
        path: "/",
      })
    : empty
      ? ""
      : "http://localhost:3000/";

  return (
    <main className="min-h-screen bg-muted p-4 text-foreground">
      <section
        data-testid="browser-pane"
        className="relative h-[36rem] max-w-full border border-border"
        style={{ width: "400px" }}
      >
        <BrowserTab
          tabId="browser-fixture"
          environmentId={service ? FIXTURE_ENVIRONMENT_ID : "fixture-environment"}
          data={{ url }}
          isActive
        />
      </section>
    </main>
  );
}

const sortableFolderProjects: Project[] = [
  {
    id: "project-zulu",
    name: "Zulu",
    gitUrl: "https://example.invalid/zulu.git",
    localPath: null,
    addedAt: "2024-01-01T00:00:00.000Z",
    order: 0,
    folder: "Work",
  },
  {
    id: "project-alpha",
    name: "Alpha",
    gitUrl: "https://example.invalid/alpha.git",
    localPath: null,
    addedAt: "2024-01-01T00:00:00.000Z",
    order: 1,
    folder: "Work",
  },
];

const sortableTopLevelProject: Project = {
  ...sortableFolderProjects[0]!,
  id: "project-standalone",
  name: "Standalone",
  folder: null,
};

function SortableFolderProjectRow({ project }: { project: Project }) {
  return (
    <SortableProjectGroup
      project={project}
      workingIds={new Set()}
      environments={[]}
      isCollapsed={false}
      isSelected={false}
      selectedEnvironmentId={null}
      onToggleCollapse={() => {}}
      onSelectProject={() => {}}
      onOpenBoard={() => {}}
      onSelectEnvironment={() => {}}
      onOpenSettings={() => {}}
      onDeleteEnvironment={() => {}}
      onStartEnvironment={() => {}}
      onStopEnvironment={() => {}}
      onRestartEnvironment={() => {}}
      onCreateEnvironment={() => {}}
    />
  );
}

function SortableProjectFolderFixture() {
  const [projects, setProjects] = useState(sortableFolderProjects);

  const sortProjects = () => {
    const arrangement = resolveSortProjectFolder(projects, "Work");
    if (!arrangement) return;
    const byId = new Map(projects.map((project) => [project.id, project]));
    setProjects(
      arrangement.projectIds.flatMap((projectId, order) => {
        const project = byId.get(projectId);
        return project ? [{ ...project, order }] : [];
      }),
    );
  };

  return (
    <main className="min-h-screen bg-background p-4 text-foreground">
      <DndContext>
        <SortableContext items={[sortableTopLevelProject.id, projectFolderDragId("Work")]}>
          <SortableFolderProjectRow project={sortableTopLevelProject} />
          <SortableProjectFolder
            name="Work"
            projectCount={projects.length}
            isCollapsed={false}
            onToggleCollapse={() => {}}
            onRename={() => {}}
            onSort={sortProjects}
            onUngroup={() => {}}
          >
            <SortableContext items={projects.map((project) => project.id)}>
              <ol aria-label="Work projects">
                {projects.map((project) => (
                  <li key={project.id} data-project-id={project.id}>
                    <SortableFolderProjectRow project={project} />
                  </li>
                ))}
              </ol>
            </SortableContext>
          </SortableProjectFolder>
        </SortableContext>
      </DndContext>
    </main>
  );
}

const queuedComposePrompts = Array.from({ length: 123 }, (_, index) => ({
  id: `queued-${index + 1}`,
  text:
    index === 0
      ? "Also run the focused regression for the hook fix and report typecheck and build results"
      : `Queued prompt ${index + 1}`,
}));

const queuedShotPath = "/workspace/.orkestrator/attachments/7f3c/header-spacing.png";
/**
 * Queued prompts as a native tab queues them while a turn runs (`?attachment-queue`):
 * one whose screenshot is named by path in its text, one whose file is not, and
 * plain text. Steer and the row note come from the tab's own rules.
 */
const attachmentQueuePrompts: Array<{ id: string; text: string; attachments?: unknown[] }> = [
  {
    id: "queued-shot",
    text: buildInitialPromptWithAttachmentReferences(
      "Match the header spacing in this screenshot",
      [{ name: "header-spacing.png", path: queuedShotPath }],
    ),
    attachments: [{ type: "image", path: queuedShotPath, filename: "header-spacing.png" }],
  },
  {
    id: "queued-notes",
    text: "Read the release notes before changing the copy",
    attachments: [{ type: "file", path: "/workspace/notes/release.md", filename: "release.md" }],
  },
  { id: "queued-plain", text: "Then run the focused tests" },
];

/**
 * A running Claude turn (`?interrupt`): two queued prompts and two unread
 * steers. Interrupting for the second is never confirmed, so it keeps waiting.
 * With `&returning`, the first was already withdrawn for the second.
 */
const interruptQueuePrompts: typeof attachmentQueuePrompts = [
  { id: "queued-schema", text: "Use the new schema for the export instead of the old one" },
  { id: "queued-docs", text: "Then update the docs" },
];
const interruptWaiting = [
  {
    id: "steer-waiting",
    text: "Check the staging logs before you change anything else",
    note: "Waiting for Claude's current step",
  },
  {
    id: "steer-unconfirmed",
    text: "Then compare them with production",
    note: "Waiting for Claude's current step",
  },
];

/**
 * The native composer as an agent tab assembles it: `NativeComposeBar` owns the
 * layout and the secondary controls, while the primary slot carries whatever
 * the agent contributes — here the unified `AgentModelPicker`.
 */
function NativeComposeFixture() {
  const [fastModeEnabled, setFastModeEnabled] = useState(false);
  const [sentCount, setSentCount] = useState(0);
  const [nextCount, setNextCount] = useState(0);
  const [queueOpen, setQueueOpen] = useState(false);
  const attachmentQueue = new URLSearchParams(window.location.search).has("attachment-queue");
  const interruptible = new URLSearchParams(window.location.search).has("interrupt");
  const [interrupted, setInterrupted] = useState<string[]>([]);
  const returning = new URLSearchParams(window.location.search).has("returning");
  const [waiting, setWaiting] = useState<readonly NativeComposeWaitingMessage[]>(() =>
    interruptWaiting.map((message, index) =>
      returning && index === 0 ? { ...message, note: RETURNING_TO_QUEUE_NOTE } : message,
    ),
  );
  const interruptForWaiting = async (id: string) => {
    await new Promise((resolve) => setTimeout(resolve, 100));
    setInterrupted((current) => [...current, id]);
    const notice = waitingInterruptNotice(
      {
        outcome: "applied",
        reading: "waiting",
        ...(id === "steer-waiting" ? { interrupted: true } : {}),
      },
      "Claude",
    );
    setWaiting((current) =>
      "problem" in notice
        ? current.map((message) => (message.id === id ? { ...message, ...notice } : message))
        : current.filter((message) => message.id !== id),
    );
  };
  const [delivered, setDelivered] = useState(() =>
    attachmentQueue ? readQueuedAttachmentTranscript() : [],
  );
  const [queued, setQueued] = useState<typeof attachmentQueuePrompts>(() =>
    attachmentQueue
      ? attachmentQueuePrompts.filter(
          (prompt) => !delivered.some((message) => message.id === prompt.id),
        )
      : interruptible
        ? interruptQueuePrompts
        : queuedComposePrompts,
  );
  const [steered, setSteered] = useState<string[]>([]);
  const [text, setText] = useState("");
  const [steeringAvailable, setSteeringAvailable] = useState(true);
  const nonSteerableHead = new URLSearchParams(window.location.search).has("non-steerable-head");
  const dropQueued = (id: string) =>
    setQueued((current) => current.filter((prompt) => prompt.id !== id));
  const inputRef = useRef<MentionableInputRef | null>(null);
  const inputContainerRef = useRef<HTMLDivElement | null>(null);

  return (
    <main className="min-h-screen bg-background pt-4 text-foreground">
      <section data-testid="native-compose-fixture" className="w-full">
        <NativeComposeBar
          attachments={
            new URLSearchParams(window.location.search).has("images")
              ? ["first", "second"].map((name) => ({
                  id: name,
                  type: "image" as const,
                  name: `${name}.svg`,
                  path: `/${name}.svg`,
                  previewUrl: `data:image/svg+xml,${encodeURIComponent(
                    `<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64"><rect width="64" height="64" fill="${name === "first" ? "blue" : "red"}"/></svg>`,
                  )}`,
                }))
              : []
          }
          onRemoveAttachment={() => {}}
          inputRef={inputRef}
          inputContainerRef={inputContainerRef}
          text={text}
          mentions={[]}
          onTextAndMentionsChange={(nextText) => setText(nextText)}
          onCursorPositionChange={() => {}}
          onKeyDown={() => {}}
          placeholder="Send a message"
          isLoading={new URLSearchParams(window.location.search).has("running")}
          queue={{
            length: queued.length,
            onOpen: () => setQueueOpen(true),
            ...(interruptible
              ? {
                  waiting: waiting.map((message) => ({
                    ...message,
                    onInterrupt:
                      steeringAvailable && message.note !== RETURNING_TO_QUEUE_NOTE
                        ? () => interruptForWaiting(message.id)
                        : undefined,
                  })),
                }
              : {}),
            items: queued.map((prompt) => {
              const attachments = queuedPromptAttachments(prompt);
              const steerable =
                queuedPromptSteerable(prompt) && !(nonSteerableHead && prompt.id === "queued-1");
              const note = attachmentQueue
                ? queuedSteerNote({
                    running: steeringAvailable,
                    providerSteers: true,
                    parked: false,
                    steerable,
                    attachmentCount: attachments.length,
                    attachmentsReferencedByPath: attachmentsSteerByPath(
                      prompt.text,
                      prompt.attachments,
                    ),
                    command: false,
                    label: "Codex",
                  })
                : undefined;
              return {
                id: prompt.id,
                text: prompt.text,
                ...(attachments.length > 0 ? { attachments } : {}),
                ...(note ? { note } : {}),
                onSteer:
                  steeringAvailable && steerable
                    ? () => {
                        if (attachmentQueue) setDelivered(recordQueuedAttachmentSteer(prompt));
                        setSteered((current) => [...current, prompt.id]);
                        dropQueued(prompt.id);
                      }
                    : undefined,
                onInterrupt:
                  interruptible && steeringAvailable
                    ? () => {
                        setInterrupted((current) => [...current, prompt.id]);
                        dropQueued(prompt.id);
                      }
                    : undefined,
                onEdit: () => {
                  setText(prompt.text);
                  dropQueued(prompt.id);
                  inputRef.current?.focusAtEnd(prompt.text);
                },
                onRemove: () => dropQueued(prompt.id),
              };
            }),
          }}
          showAddressAll
          onAddressAll={async () => setSentCount((count) => count + 1)}
          onSend={async () => setSentCount((count) => count + 1)}
          onSendAndGoToNext={() => setNextCount((count) => count + 1)}
          onInterruptAndSend={
            interruptible && text.trim()
              ? () => setInterrupted((current) => [...current, "draft"])
              : undefined
          }
          onStop={async () => {}}
          primaryControls={
            <AgentModelPicker
              models={[
                {
                  platform: "codex",
                  id: "long-model",
                  label: "A deliberately long Codex model name for narrow viewport coverage",
                },
              ]}
              enabledPlatforms={["codex"]}
              selectedPlatform="codex"
              selectedModelId="long-model"
              selectedModelLabel="A deliberately long Codex model name for narrow viewport coverage"
              onModelChange={() => {}}
              reasoningOptions={[
                { id: "medium", label: "Medium" },
                { id: "high", label: "High" },
              ]}
              selectedReasoningId="high"
              selectedReasoningLabel="High"
              onReasoningChange={() => {}}
              fastModeEnabled={fastModeEnabled}
              fastModeAvailable
              onFastModeChange={setFastModeEnabled}
            />
          }
        />
        {attachmentQueue ? <QueuedAttachmentTranscript messages={delivered} /> : null}
        <output data-testid="native-send-count">{sentCount}</output>
        <output data-testid="native-send-next-count">{nextCount}</output>
        <output data-testid="native-steered">{steered.join(",")}</output>
        <output data-testid="native-interrupted">{interrupted.join(",")}</output>
        <button onClick={() => setSteeringAvailable(false)}>Finish turn</button>
        <button onClick={() => setQueued([])}>Drain queue</button>
        <button onClick={() => dropQueued("queued-1")}>Externally remove head</button>
      </section>
      <QueuedPromptsDialog
        open={queueOpen}
        onOpenChange={setQueueOpen}
        messages={queued}
        onEdit={() => {}}
        onMove={() => {}}
        onRemove={() => {}}
        onSteer={(prompt) => {
          setSteered((current) => [...current, prompt.id]);
          dropQueued(prompt.id);
        }}
        onInterrupt={
          interruptible
            ? (prompt) => setInterrupted((current) => [...current, prompt.id])
            : undefined
        }
      />
    </main>
  );
}

const agentPickerModels = Array.from({ length: 8 }, (_, index) => ({
  platform: "codex" as const,
  id: `fixture-model-${index + 1}`,
  label: `Fixture model ${index + 1}`,
  description: `Description for fixture model ${index + 1}`,
}));

const agentPickerReasoningOptions = Array.from({ length: 12 }, (_, index) => ({
  id: `fixture-effort-${index + 1}`,
  label: `Fixture effort ${index + 1}`,
  description: `A detailed explanation for fixture reasoning effort ${index + 1}`,
}));

function AgentModelPickerFixture() {
  const [modelId, setModelId] = useState(agentPickerModels[0]!.id);
  const [reasoningId, setReasoningId] = useState(agentPickerReasoningOptions[0]!.id);
  const [fastMode, setFastMode] = useState(false);
  const model = agentPickerModels.find((entry) => entry.id === modelId)!;
  const reasoning = agentPickerReasoningOptions.find((entry) => entry.id === reasoningId)!;

  return (
    <main className="h-screen overflow-hidden bg-background p-4 text-foreground">
      <AgentModelPicker
        models={agentPickerModels}
        enabledPlatforms={["codex"]}
        selectedPlatform="codex"
        selectedModelId={modelId}
        selectedModelLabel={model.label}
        onModelChange={setModelId}
        reasoningOptions={agentPickerReasoningOptions}
        selectedReasoningId={reasoningId}
        selectedReasoningLabel={reasoning.label}
        onReasoningChange={setReasoningId}
        fastModeEnabled={fastMode}
        fastModeAvailable
        onFastModeChange={setFastMode}
      />
    </main>
  );
}

const reviewModelCatalog = {
  claude: [
    {
      id: "claude-sonnet",
      name: "Claude Sonnet",
      description: "Balanced reviews for everyday code changes",
      reasoningEfforts: ["low", "high"],
    },
  ],
  codex: [
    {
      id: "codex-review",
      name: "Codex Review",
      description: "Detailed code review with repository context",
      reasoningEfforts: ["medium", "high"],
    },
  ],
  opencode: [
    {
      id: "provider/opencode-review",
      name: "OpenCode Review",
      description: "Provider-managed review model",
      reasoningEfforts: ["fast", "deep"],
    },
  ],
} satisfies ReviewModelCatalog;

function AgentLaunchDialogFixture() {
  const [open, setOpen] = useState(true);
  const [selection, setSelection] = useState<AgentLaunchSelection | null>(null);
  return (
    <main className="min-h-screen bg-background p-4 text-foreground">
      <button type="button" onClick={() => setOpen(true)}>
        Reopen PR dialog
      </button>
      <output data-testid="pr-launch-selection">{selection?.targetBranch ?? ""}</output>
      <AgentLaunchDialog
        open={open}
        onOpenChange={setOpen}
        defaultAgent="claude"
        catalog={reviewModelCatalog}
        enabledAgents={["claude", "codex", "opencode"]}
        targetBranch="main"
        editableTargetBranch
        targetBranchSuggestions={["main", "release/2.0", "develop"]}
        onConfirm={(nextSelection) => {
          setSelection(nextSelection);
          setOpen(false);
        }}
      />
    </main>
  );
}

function ReviewLaunchDialogFixture() {
  const [open, setOpen] = useState(true);
  const [selection, setSelection] = useState<ReviewLaunchSelection | null>(null);

  return (
    <main className="min-h-screen bg-background p-4 text-foreground">
      <button type="button" onClick={() => setOpen(true)}>
        Reopen review dialog
      </button>
      <output data-testid="review-launch-selection">
        {selection
          ? `${selection.tabType}|${selection.model}|${selection.reasoningEffort ?? "default"}`
          : ""}
      </output>
      <ReviewLaunchDialog
        open={open}
        onOpenChange={setOpen}
        defaultTabType="claude"
        catalog={reviewModelCatalog}
        onConfirm={(nextSelection) => {
          setSelection(nextSelection);
          setOpen(false);
        }}
      />
    </main>
  );
}

function MultiReviewLaunchDialogFixture() {
  const [open, setOpen] = useState(true);

  return (
    <main className="min-h-screen bg-background p-4 text-foreground">
      <button type="button" onClick={() => setOpen(true)}>
        Reopen Multi Review dialog
      </button>
      <MultiReviewLaunchDialog
        open={open}
        onOpenChange={setOpen}
        defaultAgent="claude"
        catalog={reviewModelCatalog}
        onConfirm={() => setOpen(false)}
      />
    </main>
  );
}

function MultiReviewAutoFixFixture() {
  const [draft, setDraft] = useState<AgentSettingsTier>({});
  const [saved, setSaved] = useState<AgentSettingsTier>({});
  const [dialogOpen, setDialogOpen] = useState(false);
  const [selection, setSelection] = useState<MultiReviewLaunchSelection>();
  const [consolidated, setConsolidated] = useState(false);
  const [fixed, setFixed] = useState(false);
  const [prOpened, setPrOpened] = useState(false);

  return (
    <main className="min-h-screen bg-background p-4 text-foreground">
      <h1>Review settings</h1>
      <MultiReviewDefaultsEditor
        tier={draft}
        onChange={setDraft}
        tiers={{ global: draft }}
        canInherit={false}
        enabledPlatforms={["claude", "codex"]}
        catalog={reviewModelCatalog}
      />
      <button type="button" onClick={() => setSaved(draft)}>
        Save settings
      </button>
      <button type="button" onClick={() => setDialogOpen(true)}>
        Configure Multi Review
      </button>
      <MultiReviewLaunchDialog
        open={dialogOpen}
        onOpenChange={setDialogOpen}
        defaultAutoAddressFindings={saved.multiReview?.autoFix}
        defaultAutoPr={saved.multiReview?.autoPr}
        defaultAgent="claude"
        catalog={reviewModelCatalog}
        onConfirm={(nextSelection) => {
          setSelection(nextSelection);
          setDialogOpen(false);
        }}
      />
      {selection && (
        <button type="button" onClick={() => setConsolidated(true)}>
          Complete consolidation
        </button>
      )}
      {consolidated && selection?.autoFix && <div role="tab">Address Findings</div>}
      {consolidated && selection?.autoFix && (
        <button type="button" onClick={() => setFixed(true)}>
          Complete fix
        </button>
      )}
      {fixed && selection?.autoPr && (
        <button type="button" onClick={() => setPrOpened(true)}>
          Create PR
        </button>
      )}
      {prOpened && <div role="tab">PR</div>}
    </main>
  );
}

const multiReviewOverviewError = `Provider failure: ${"unbroken-session-token/".repeat(256)}`;
const multiReviewOverviewWorkflow: MultiReviewWorkflow = {
  version: 1,
  controller: "backend",
  id: "multi-review-overview-fixture",
  environmentId: "fixture-environment",
  projectId: "fixture-project",
  targetBranch: "main",
  phase: "failed",
  reviewers: [
    {
      id: "long-error-reviewer",
      agent: "claude",
      model: "opus",
      status: "failed",
      providerSessionId: "long-error-session",
      error: multiReviewOverviewError,
    },
    {
      id: "short-error-reviewer",
      agent: "codex",
      model: "gpt-5.6",
      status: "failed",
      providerSessionId: "short-error-session",
      error: "The reviewer session no longer exists",
    },
  ],
  addressFindingsModel: { agent: "codex", model: "gpt-5.6", reasoningEffort: "high" },
  error: "No reviewer produced a valid report",
  createdAt: "2026-09-07T00:00:00.000Z",
  updatedAt: "2026-09-07T00:00:00.000Z",
  backendRevision: 1,
};

function MultiReviewOverviewFixture() {
  useEffect(() => {
    appCommandStore(useMultiReviewStore.def)
      .getState()
      .replaceWorkflow(multiReviewOverviewWorkflow);
    return () =>
      appCommandStore(useMultiReviewStore.def)
        .getState()
        .removeWorkflow(multiReviewOverviewWorkflow.id);
  }, []);

  return (
    <main className="h-screen bg-background text-foreground">
      <MultiReviewTab
        data={{
          environmentId: multiReviewOverviewWorkflow.environmentId,
          workflowId: multiReviewOverviewWorkflow.id,
          isLocal: true,
        }}
        isActive
        hydrateWorkflow={async () => multiReviewOverviewWorkflow}
      />
    </main>
  );
}

const multiReviewRunningTileWorkflow: MultiReviewWorkflow = {
  version: 1,
  controller: "backend",
  id: "multi-review-running-tile-fixture",
  environmentId: "fixture-environment",
  projectId: "fixture-project",
  targetBranch: "main",
  phase: "reviewing",
  reviewers: [
    {
      id: "tool-mode-preparing-reviewer",
      agent: "claude",
      model: "opus",
      status: "running",
      providerSessionId: "tool-mode-preparing-session",
      resultTransport: "tool-v1",
      resultSubmission: "preparing",
      startedAt: "2026-09-07T00:00:00.000Z",
    },
    {
      id: "tool-mode-correcting-reviewer",
      agent: "codex",
      model: "gpt-5.6",
      status: "running",
      providerSessionId: "tool-mode-correcting-session",
      resultTransport: "tool-v1",
      resultSubmission: "correcting",
      startedAt: "2026-09-07T00:00:00.000Z",
    },
  ],
  addressFindingsModel: { agent: "codex", model: "gpt-5.6", reasoningEffort: "high" },
  createdAt: "2026-09-07T00:00:00.000Z",
  updatedAt: "2026-09-07T00:00:00.000Z",
  backendRevision: 1,
};

function MultiReviewRunningTileFixture() {
  useEffect(() => {
    appCommandStore(useMultiReviewStore.def)
      .getState()
      .replaceWorkflow(multiReviewRunningTileWorkflow);
    return () =>
      appCommandStore(useMultiReviewStore.def)
        .getState()
        .removeWorkflow(multiReviewRunningTileWorkflow.id);
  }, []);

  return (
    <main className="h-screen bg-background text-foreground">
      <MultiReviewTab
        data={{
          environmentId: multiReviewRunningTileWorkflow.environmentId,
          workflowId: multiReviewRunningTileWorkflow.id,
          isLocal: true,
        }}
        isActive
        hydrateWorkflow={async () => multiReviewRunningTileWorkflow}
      />
    </main>
  );
}

function GlobalStylesFixture() {
  const twelveLineDraft = Array.from({ length: 12 }, (_, index) => `Line ${index + 1}`).join("\n");
  const thirteenLineDraft = `${twelveLineDraft}\nLine 13`;

  return (
    <main className="min-h-screen bg-background p-4 text-foreground">
      <AgentThinkingIndicator agentName="Codex" />
      <section data-testid="agent-connecting-shell" className="h-64">
        <NativeChatShell
          agentLabel="Codex"
          platform="codex"
          agentExpansionScope="fixture-connecting"
          isActive
          connectionState="connecting"
          onRetry={() => {}}
          messages={[]}
          isLoading={false}
          elapsedSeconds={null}
          finalElapsedSeconds={null}
          centerCompose={false}
          composer={<textarea aria-label="Prompt" />}
          isAtBottom
          scrollToBottom={() => {}}
          scrollProps={{
            followOutput: () => false,
            atBottomStateChange: () => {},
            atBottomThreshold: 100,
            restoreStateFrom: undefined,
          }}
          virtuosoRef={createRef<VirtuosoHandle>()}
        />
      </section>
      <div data-testid="chat-status-row" className="chat-status-row">
        <span data-testid="chat-status-content">Completed</span>
      </div>
      <section data-testid="assistant-message-shell">
        <MessageShell
          isUser={false}
          authorLabel="Assistant"
          timestampLabel="1:00 PM"
          actions={
            <button data-testid="assistant-message-action" type="button">
              Copy
            </button>
          }
        >
          <p>Assistant message</p>
        </MessageShell>
      </section>
      <section data-testid="user-message-shell">
        <MessageShell
          isUser={true}
          authorLabel="You"
          timestampLabel="1:01 PM"
          onUserLongPress={() => undefined}
          actions={
            <button data-testid="user-message-action" type="button">
              Fork
            </button>
          }
        >
          <p>User message</p>
        </MessageShell>
      </section>
      <div data-testid="sidebar-glass" className="sidebar-glass">
        Sidebar
      </div>
      <div data-testid="panel-surface" className="panel-surface">
        Panel
      </div>
      <div data-testid="drag-region" data-backend-drag-region>
        Drag region
      </div>
      <div data-testid="no-select" className="no-select">
        No selection
      </div>
      <div data-testid="terminal-container" className="terminal-container">
        <div data-testid="xterm" className="xterm" style={{ height: "120px", width: "220px" }}>
          <div
            data-testid="xterm-viewport"
            className="xterm-viewport"
            style={{ overflowY: "scroll" }}
          >
            <div style={{ height: "240px" }} />
          </div>
          <div data-testid="xterm-screen" className="xterm-screen">
            <canvas data-testid="xterm-canvas" />
          </div>
          <div data-testid="xterm-scrollable" className="xterm-scrollable-element" />
        </div>
      </div>
      <div data-testid="scroll-host" className="h-20 w-20 overflow-scroll">
        <div className="h-40 w-40" />
      </div>
      <div data-mobile-toolbar>
        <button data-testid="mobile-toolbar-button" type="button">
          Tool
        </button>
      </div>
      <div className="mobile-sidebar">
        <div data-testid="mobile-sidebar-header" data-sidebar-header>
          Mobile sidebar
        </div>
      </div>
      <input data-testid="mobile-input" aria-label="Mobile input" />
      <textarea data-testid="mobile-textarea" aria-label="Mobile textarea" />
      <select data-testid="mobile-select" aria-label="Mobile select">
        <option>Value</option>
      </select>
      <div className="w-80">
        <div data-testid="native-compose-twelve-lines">
          <MentionableInput
            value={twelveLineDraft}
            mentions={[]}
            onChange={() => {}}
            minHeight={COMPOSE_MIN_INPUT_HEIGHT}
            maxHeight={COMPOSE_MAX_INPUT_HEIGHT}
          />
        </div>
        <div data-testid="native-compose-thirteen-lines">
          <MentionableInput
            value={thirteenLineDraft}
            mentions={[]}
            onChange={() => {}}
            minHeight={COMPOSE_MIN_INPUT_HEIGHT}
            maxHeight={COMPOSE_MAX_INPUT_HEIGHT}
          />
        </div>
      </div>
      <div data-testid="dropdown-content" data-slot="dropdown-menu-content">
        Dropdown
      </div>
      <div data-testid="context-content" data-slot="context-menu-content">
        Context
      </div>
      <div data-testid="dropdown-item" data-slot="dropdown-menu-item">
        Dropdown item
      </div>
      <div data-testid="context-item" data-slot="context-menu-item">
        Context item
      </div>
    </main>
  );
}

function MarkdownEditorFixture() {
  return (
    <main className="min-h-screen bg-background text-foreground">
      <TiptapMarkdownEditor
        markdown={"Inline `chip` text.\n\n```bash\nmise install\nmise run dev\n```"}
        fontFamily="Fira Code"
        fontSize={14}
        onChange={() => {}}
        onSave={() => {}}
      />
    </main>
  );
}

function MonacoRuntimeFixture() {
  const [value, setValue] = useState("const answer: number = 42;\n");

  return (
    <main className="h-screen bg-background p-4 text-foreground">
      <KeyboardShortcutsDialog platform="mac" />
      <section data-testid="monaco-runtime-editor" className="h-[32rem] border border-border">
        <MonacoFileEditor
          language="typescript"
          value={value}
          onChange={setValue}
          onSave={() => undefined}
          isActive
        />
      </section>
      <output data-testid="monaco-runtime-value" className="sr-only">
        {value}
      </output>
    </main>
  );
}

const mobileShellTitle =
  "A project and environment name that is far too long for a mobile title bar";

/** Installed before the fixture renders. */
function installMobileAppShellFixture() {
  const desktop = new URLSearchParams(window.location.search).has("desktop");
  if (desktop) {
    delete window.orkestrator;
    window.orkestratorGateway = { enabled: true, desktop: true };
  } else {
    delete window.orkestrator;
    window.orkestratorGateway = { enabled: true };
  }
}

function MobileAppShellFixture() {
  const [dragStarts, setDragStarts] = useState(0);
  const [workspaceClicks, setWorkspaceClicks] = useState(0);
  const withoutInbox = new URLSearchParams(window.location.search).has("withoutInbox");

  return (
    <main className="flex h-screen flex-col bg-background text-foreground">
      <MobileAppShellLayout
        selectedProjectId="project-1"
        selectedEnvironmentId="environment-1"
        title={mobileShellTitle}
        filesPanelOpen={false}
        centralPanelStyle={{ backgroundColor: "rgb(1, 2, 3)" }}
        actionBar={<button type="button">Action</button>}
        agentInfoButton={
          <>
            {!withoutInbox && <button type="button" className="h-7 w-7" aria-label="Agent inbox" />}
            <button type="button" className="h-9 w-9" aria-label="Agent info" />
          </>
        }
        sidebar={<div>Projects</div>}
        filesPanel={<div>Files</div>}
        onTitleBarMouseDown={() => setDragStarts((count) => count + 1)}
      >
        <button
          type="button"
          className="h-full w-full"
          onClick={() => setWorkspaceClicks((count) => count + 1)}
        >
          Workspace action
        </button>
      </MobileAppShellLayout>
      <output data-testid="mobile-shell-drag-starts" className="sr-only">
        {dragStarts}
      </output>
      <output data-testid="mobile-shell-workspace-clicks" className="sr-only">
        {workspaceClicks}
      </output>
    </main>
  );
}

const pathFixtures = {
  posix: "packages/a-very-long-directory-name/src/components/ImportantButton.tsx",
  windows: String.raw`packages\a-very-long-directory-name\src\components\ImportantPanel.tsx`,
  // Both leading characters are bidi-neutral, so the RTL truncation direction
  // reorders them to the visual end of the segment unless the directory text is
  // kept in its own LTR isolate. The parens are additionally mirrored glyphs.
  dotted: ".playwright-mcp/(a-very-long-group)/src/ImportantTrace.yml",
} as const;

const changedFileFixtures = {
  "changed-file-path-pane": {
    path: pathFixtures.posix,
    directory: "packages/a-very-long-directory-name/src/components",
    filename: "ImportantButton.tsx",
    additions: 0,
    deletions: 0,
    status: "M",
  },
  "changed-file-dotted-path-pane": {
    path: pathFixtures.dotted,
    directory: ".playwright-mcp/(a-very-long-group)/src",
    filename: "ImportantTrace.yml",
    additions: 0,
    deletions: 0,
    status: "M",
  },
} satisfies Record<string, GitFileChange>;

function pathPaneIdentityId(kind: string) {
  return `path-truncation-${kind}`;
}

/** Installed before the fixture renders. */
function installPathTruncationFixture() {
  const bodies = new Map(
    Object.entries(pathFixtures).map(([kind, filePath]) => {
      const id = pathPaneIdentityId(kind);
      return [id, addedFileDiffBody(id, filePath)] as const;
    }),
  );
  window.orkestrator = {
    invoke: async <T,>(command: string, args?: Record<string, unknown>) => {
      const body = bodies.get(String(args?.diffIdentityId));
      if (command !== "changes_get_diff" || !body) {
        throw new Error(`Unexpected fixture command: ${command}`);
      }
      return body as T;
    },
    listen: () => () => undefined,
  } as unknown as Window["orkestrator"];
}

function PathTruncationFixture() {
  return (
    <main className="min-h-screen bg-background p-4 text-foreground">
      {Object.entries(changedFileFixtures).map(([pane, change]) => (
        <section
          key={pane}
          data-testid={pane}
          className="mb-4 border border-border"
          style={{ width: "640px" }}
        >
          <ChangedFileItem change={change} />
        </section>
      ))}
      {Object.entries(pathFixtures).map(([kind, filePath]) => (
        <section
          key={kind}
          data-testid={`${kind}-path-pane`}
          className="relative mb-4 h-48 overflow-hidden border border-border"
          style={{ width: "640px" }}
        >
          <DiffViewerTab
            target={{
              kind: "historical",
              diffIdentityId: pathPaneIdentityId(kind),
              title: filePath,
            }}
            filePath={filePath}
            isActive
          />
        </section>
      ))}
    </main>
  );
}

const buildPipelineHeaderFixture: BuildPipeline = {
  id: "header-pipeline",
  taskId: "header-task",
  projectId: "header-project",
  environmentId: "header-environment",
  environmentType: "local",
  agentType: "codex",
  phase: "building",
  sessions: [
    {
      phase: "build",
      iteration: 0,
      sessionKey: "header-build-key",
      sdkSessionId: "header-build-session",
      status: "running",
      startedAt: "2026-08-29T00:00:00.000Z",
      label: "Build Session",
      messages: [],
    },
  ],
  currentSessionIndex: 0,
  iteration: 0,
  maxIterations: 3,
  createdAt: "2026-08-29T00:00:00.000Z",
  taskTitle: "A deliberately long build pipeline title that must yield space to every control",
  taskSnapshot: {
    title: "A deliberately long build pipeline title that must yield space to every control",
    description: "",
    acceptanceCriteria: "",
    comments: [],
    images: [],
  },
  backendRevision: 1,
  controller: "backend",
};

/** A real-layout fixture for the header's narrowest state: all five action buttons. */
function BuildPipelineHeaderFixture() {
  const requestedPhase = new URLSearchParams(window.location.search).get("phase");
  useEffect(() => {
    const fixture = {
      ...buildPipelineHeaderFixture,
      phase:
        requestedPhase === "resolving-conflicts" ||
        requestedPhase === "creating-pr" ||
        requestedPhase === "creating-environment"
          ? requestedPhase
          : buildPipelineHeaderFixture.phase,
    };
    appCommandStore(useBuildPipelineStore.def).setState({
      pipelines: new Map([[fixture.id, fixture]]),
      buildEnvironmentIds: new Set([buildPipelineHeaderFixture.environmentId]),
    });
    return () => {
      appCommandStore(useBuildPipelineStore.def).setState({
        pipelines: new Map(),
        buildEnvironmentIds: new Set(),
      });
    };
  }, [requestedPhase]);

  return (
    <main className="h-screen w-full bg-background text-foreground">
      <BuildChatTab
        data={{
          pipelineId: buildPipelineHeaderFixture.id,
          environmentId: buildPipelineHeaderFixture.environmentId,
          taskId: buildPipelineHeaderFixture.taskId,
          isLocal: true,
        }}
        isActive
      />
    </main>
  );
}

/**
 * Renders the diff viewer at full height so the phone layout (unified rows,
 * wrapped lines, compact header) can be inspected at a real mobile viewport.
 * `?status=` picks the modified/new/deleted body; `?branch=` names the baseline
 * ref the backend reports as `ref@oid`.
 */
const diffViewerFixturePath = "docs/audits/frontend-state-audit.md";

/** Installed before the fixture renders. */
function installDiffViewerFixture() {
  const params = new URLSearchParams(window.location.search);
  const statusParam = params.get("status");
  const status: DiffFixtureStatus =
    statusParam === "new" ? "new" : statusParam === "deleted" ? "deleted" : "modified";
  const filePath = diffViewerFixturePath;
  const baselineVersion = `${params.get("branch") ?? "main"}@${diffFixtureObjectId}`;
  const staging = params.has("staging");
  const body = liveDiffFixtureBody({ path: filePath, status, baselineVersion });

  window.orkestrator = {
    invoke: async <T,>(command: string, args?: Record<string, unknown>) => {
      switch (command) {
        case "changes_resolve_live_detail":
          assertFixtureArgs(command, args, {
            resourceKey: diffFixtureResourceKey,
            ...(args?.pathId ? { pathId: body.files[0]?.pathId } : { path: filePath }),
          });
          return { kind: "identity", identity: body.identity } as T;
        case "changes_get_diff":
          assertFixtureArgs(command, args, { diffIdentityId: body.identity.id });
          return body as T;
        case "changes_get_capabilities":
          if (!staging) throw new Error("Staging disabled in this fixture");
          return { hunkStaging: true } as T;
        case "changes_stage_hunk":
          return { kind: "applied", action: "stage", pathId: body.files[0]?.pathId } as T;
        case "changes_get_view":
          // The shared projection subscription; the viewer does not depend on it.
          return {
            kind: "error",
            error: { code: "unsupported-capability", reasonKey: "changes.error.unsupported" },
          } as T;
        default:
          throw new Error(`Unexpected fixture command: ${command}`);
      }
    },
    listen: () => () => undefined,
  } as unknown as Window["orkestrator"];
}

function DiffViewerFixture() {
  const filePath = diffViewerFixturePath;
  const [viewFileCount, setViewFileCount] = useState(0);
  const [secondActive, setSecondActive] = useState(false);
  const twoTabs = new URLSearchParams(window.location.search).has("staging");
  const target = {
    kind: "live",
    resourceKey: diffFixtureResourceKey,
    path: filePath,
    title: "frontend-state-audit.md",
  } as const;

  return (
    <main className="flex h-screen flex-col bg-background text-foreground">
      {twoTabs && (
        <button onClick={() => setSecondActive((active) => !active)}>Switch diff tab</button>
      )}
      <section data-testid="diff-viewer-pane" className="relative min-h-0 w-full flex-1">
        <DiffViewerTab
          target={target}
          filePath={filePath}
          isActive={!secondActive}
          onSwitchToFileView={() => setViewFileCount((count) => count + 1)}
        />
        {twoTabs && <DiffViewerTab target={target} filePath={filePath} isActive={secondActive} />}
      </section>
      <output data-testid="view-file-count" className="sr-only">
        {viewFileCount}
      </output>
    </main>
  );
}

function validationCommand(id: string, command: string) {
  return {
    id,
    command,
    cwd: ".",
    dependsOn: [] as string[],
    resources: [id],
    weight: 1 as const,
    timeoutMs: 1_200_000,
  };
}

function validationResult(
  id: string,
  command: string,
  durationMs: number,
  queuedMs?: number,
  overrides: Partial<ReviewValidationRun["results"][number]> = {},
): ReviewValidationRun["results"][number] {
  return {
    id,
    command,
    status: "passed",
    exitCode: 0,
    stdoutPath: `.orkestrator/${id}.stdout`,
    stderrPath: `.orkestrator/${id}.stderr`,
    stdoutBytes: 12,
    stderrBytes: 0,
    startedAt: "2026-09-08T20:00:02.000Z",
    durationMs,
    queuedMs,
    limitation: null,
    ...overrides,
  };
}

const longValidationCommand =
  "mise run test:logged -- --name review-validation-output -- bun test ./apps/web/src/components/review/ReviewValidationStatus.test.tsx --parallel=1 --only-failures";

const reviewValidationOutputRun: ReviewValidationRun = {
  id: "validation-1",
  status: "completed",
  startedAt: "2026-09-08T20:00:00.000Z",
  completedAt: "2026-09-08T20:00:12.000Z",
  discoveryDurationMs: 1_000,
  sealingDurationMs: 200,
  plan: {
    headRef: "a".repeat(40),
    commands: [
      validationCommand("test", "mise run test"),
      validationCommand("cargo", longValidationCommand),
      validationCommand("typecheck", "mise run typecheck"),
      validationCommand("lint", "mise run lintfix"),
      validationCommand("format", "mise run formatcheck"),
      validationCommand("build", "mise run buildworld"),
    ],
    limitations: [],
  },
  results: [
    validationResult("test", "mise run test", 2_300),
    validationResult("cargo", longValidationCommand, 8_000, 2_000),
    validationResult("typecheck", "mise run typecheck", 4_100, 4_000, {
      status: "queued",
      queueReason:
        "Waiting for exclusive resource held by worktree abcdef012345 (PID 1234); 2/8 slots and 2048/85196 MiB reserved; needs 3 slots and 3072 MiB.",
      exitCode: null,
    }),
    validationResult("lint", "mise run lintfix", 1_000),
    validationResult("format", "mise run formatcheck", 900),
    validationResult("build", "mise run buildworld", 46_200, 1_200, {
      limitation: "Build runner was unavailable.",
    }),
  ],
};

/** `?long-times`: a run of more than an hour, with commands just below and above whole units. */
const longTimesValidationRun: ReviewValidationRun = {
  ...reviewValidationOutputRun,
  completedAt: "2026-09-08T21:06:11.100Z",
  discoveryDurationMs: 61_000,
  results: [
    validationResult("test", "mise run test", 3_969_300, 781_500),
    validationResult("cargo", longValidationCommand, 781_500, 62_613_000),
    validationResult("typecheck", "mise run typecheck", 59_970),
    validationResult("lint", "mise run lintfix", 3_599_700),
    validationResult("format", "mise run formatcheck", 900),
    validationResult("build", "mise run buildworld", 62_613_000, 1_200),
  ],
};

function ReviewValidationOutputFixture() {
  const [visible, setVisible] = useState(true);
  const [run, setRun] = useState(() =>
    new URLSearchParams(window.location.search).has("long-times")
      ? longTimesValidationRun
      : reviewValidationOutputRun,
  );
  const runRequest = useRef<((snapshot: ReviewValidationRun) => void) | null>(null);
  return (
    <main className="min-h-screen bg-background p-4 text-foreground">
      <button type="button" onClick={() => setVisible((value) => !value)}>
        {visible ? "Hide validation" : "Show validation"}
      </button>
      <button
        type="button"
        onClick={() =>
          setRun({
            ...reviewValidationOutputRun,
            id: "validation-stop-demo",
            status: "running",
            completedAt: undefined,
            results: reviewValidationOutputRun.results.map((result) =>
              result.id === "typecheck"
                ? {
                    ...result,
                    status: "queued",
                    queueReason:
                      "Waiting for worker slots; 8/8 slots and 8192/85196 MiB reserved; needs 3 slots and 3072 MiB.",
                  }
                : { ...result },
            ),
          })
        }
      >
        Show running validation
      </button>
      <button
        type="button"
        onClick={() =>
          setRun((value) => ({
            ...value,
            results: value.results.map((result) =>
              result.id === "typecheck"
                ? { ...result, status: "incomplete", limitation: "Stopped by the user" }
                : result,
            ),
          }))
        }
      >
        Settle stopped command
      </button>
      <button
        type="button"
        onClick={() => {
          const started: ReviewValidationRun = {
            ...run,
            results: run.results.map((result) =>
              result.id === "typecheck"
                ? { ...result, status: "running", queueReason: undefined }
                : result,
            ),
          };
          setRun(started);
          runRequest.current?.(started);
          runRequest.current = null;
        }}
      >
        Start queued command
      </button>
      <button
        type="button"
        onClick={() => {
          runRequest.current?.(run);
          runRequest.current = null;
        }}
      >
        Acknowledge queued command
      </button>
      <button
        type="button"
        onClick={() =>
          setRun((value) => ({
            ...value,
            results: value.results.map((result) =>
              result.status === "queued"
                ? { ...result, status: "passed", exitCode: 0, queueReason: undefined }
                : result,
            ),
          }))
        }
      >
        Complete background validation
      </button>
      {visible && (
        <ReviewValidationStatus
          environmentId="env-1"
          run={run}
          stopCommand={async () => run}
          runNowCommand={() =>
            new Promise<ReviewValidationRun>((resolve) => {
              runRequest.current = resolve;
            })
          }
          loadOutput={async () => ({
            resultId: "test",
            status: "passed",
            stdout: {
              contentBase64: btoa("ok\n"),
              totalBytes: 3,
              startOffset: 0,
            },
            stderr: null,
          })}
        />
      )}
    </main>
  );
}

/** A conversation whose history is still loading: the transcript skeleton. */
function NativeTranscriptSkeletonFixture() {
  return (
    <main className="h-screen bg-background text-foreground">
      <section data-testid="native-transcript-skeleton-shell" className="h-[32rem]">
        <NativeChatShell
          agentLabel="Codex"
          platform="codex"
          agentExpansionScope="fixture-transcript-skeleton"
          isActive
          connectionState="connected"
          displayAvailable={false}
          sessionEstablished
          transcriptRefreshing
          transcriptSettled={false}
          transcriptLoading
          onRetry={() => {}}
          messages={[]}
          isLoading={false}
          elapsedSeconds={null}
          finalElapsedSeconds={null}
          centerCompose={false}
          composer={<textarea aria-label="Prompt" />}
          isAtBottom
          scrollToBottom={() => {}}
          scrollProps={{
            followOutput: () => false,
            atBottomStateChange: () => {},
            atBottomThreshold: 100,
            restoreStateFrom: undefined,
          }}
          virtuosoRef={createRef<VirtuosoHandle>()}
        />
      </section>
    </main>
  );
}

function NativeRefreshShimmerFixture() {
  const [generation, setGeneration] = useState(0);
  const [settled, setSettled] = useState(false);

  return (
    <main className="h-screen bg-background text-foreground">
      <button
        type="button"
        onClick={() => {
          setSettled(false);
          setGeneration((value) => value + 1);
        }}
      >
        Remount session
      </button>
      <button type="button" onClick={() => setSettled(true)}>
        Settle session
      </button>
      <section data-testid="native-refresh-shimmer-shell" className="h-[32rem]">
        <NativeChatShell
          key={generation}
          agentLabel="Codex"
          platform="codex"
          agentExpansionScope="fixture-refresh-shimmer"
          isActive
          connectionState={settled ? "connected" : "connecting"}
          displayAvailable
          sessionEstablished
          transcriptRefreshing={!settled}
          transcriptSettled={settled}
          onRetry={() => {}}
          messages={[
            {
              id: "assistant-1",
              role: "assistant",
              content: "Cached answer",
              createdAt: "2026-09-09T00:00:00.000Z",
              parts: [{ type: "text", content: "Cached answer" }],
            },
          ]}
          isLoading={false}
          elapsedSeconds={null}
          finalElapsedSeconds={null}
          centerCompose={false}
          composer={<textarea aria-label="Prompt" />}
          isAtBottom
          scrollToBottom={() => {}}
          scrollProps={{
            followOutput: () => false,
            atBottomStateChange: () => {},
            atBottomThreshold: 100,
            restoreStateFrom: undefined,
          }}
          virtuosoRef={createRef<VirtuosoHandle>()}
        />
      </section>
    </main>
  );
}

function NativeHydratingPreviewFixture() {
  const [hydrated, setHydrated] = useState(false);
  const virtuosoRef = useRef<VirtuosoHandle>(null);
  const messages = Array.from({ length: 80 }, (_, index) => ({
    id: `message-${index}`,
    role: "assistant" as const,
    content:
      hydrated && index === 0
        ? "Hydrated transcript snapshot"
        : `Preview transcript row ${index + 1}`,
    createdAt: "2026-09-09T00:00:00.000Z",
    parts: [
      {
        type: "text" as const,
        content:
          hydrated && index === 0
            ? "Hydrated transcript snapshot"
            : `Preview transcript row ${index + 1}`,
      },
    ],
  }));
  const messageWindow = hydrated
    ? undefined
    : {
        limit: messages.length,
        truncated: true,
        truncationReason: "count" as const,
        canLoadEarlier: false,
      };
  const showLoadEarlier = messageWindow?.canLoadEarlier === true;

  return (
    <main className="h-screen bg-background p-4 text-foreground">
      <button type="button" onClick={() => setHydrated(true)}>
        Hydrate transcript
      </button>
      <output data-testid="native-hydration-state">{hydrated ? "hydrated" : "preview"}</output>
      <section data-testid="native-hydrating-preview-shell" className="h-[32rem]">
        <NativeChatShell
          agentLabel="Codex"
          platform="codex"
          agentExpansionScope="fixture-hydrating-preview"
          isActive
          connectionState="connected"
          displayAvailable
          sessionEstablished
          transcriptSettled
          onRetry={() => {}}
          messages={messages}
          transcriptHeader={
            showLoadEarlier ? <button type="button">Load earlier messages</button> : null
          }
          isLoading={false}
          elapsedSeconds={null}
          finalElapsedSeconds={null}
          centerCompose={false}
          composer={<textarea aria-label="Prompt" />}
          isAtBottom={false}
          scrollToBottom={() => {}}
          scrollProps={{
            followOutput: () => false,
            atBottomStateChange: () => {},
            atBottomThreshold: 100,
            restoreStateFrom: undefined,
          }}
          virtuosoRef={virtuosoRef}
        />
      </section>
    </main>
  );
}

function systemUsageFixtureSnapshot() {
  return {
    cpuPercent: 12.4,
    ramPercent: 47.6,
    gpuPercent: null,
    diskPercent: 63.2,
    sampledAt: new Date().toISOString(),
  };
}

function systemUsageProcessSnapshot() {
  return {
    sampledAt: new Date().toISOString(),
    truncated: false,
    environments: [
      {
        environmentId: "env-local",
        environmentName: "title-bar-layout",
        projectId: "project-1",
        environmentType: "local" as const,
        processes: [
          {
            pid: 11,
            name: "node",
            command: "/usr/local/bin/node server.js",
            cpuPercent: 18.2,
            ramPercent: 4.4,
            rssKb: 120_000,
          },
        ],
        totalCpuPercent: 18.2,
        totalRssKb: 120_000,
        processCount: 1,
      },
    ],
  };
}

/** Installed before the fixture renders. */
function installSystemUsageFixture() {
  window.orkestrator = {
    invoke: async <T,>(command: string) => {
      switch (command) {
        case "get_system_usage":
          return systemUsageFixtureSnapshot() as T;
        case "get_environment_process_usage":
          return systemUsageProcessSnapshot() as T;
        default:
          throw new Error(`Unexpected fixture command: ${command}`);
      }
    },
  } as Window["orkestrator"];
}

/**
 * Title-bar meters plus the default Create PR button, so the process panel's
 * environment names and totals can be compared to the compiled primary fill.
 */
function SystemUsageFixture() {
  useEffect(() => {
    appCommandStore(useProjectStore.def)
      .getState()
      .setProjects([
        {
          id: "project-1",
          name: "orkestrator-v2",
          gitUrl: "git@example.com:org/repo.git",
          localPath: null,
          addedAt: "2026-09-13T00:00:00.000Z",
          order: 0,
        },
      ]);
    return () => appCommandStore(useProjectStore.def).getState().setProjects([]);
  }, []);

  return (
    <main className="min-h-screen bg-background text-foreground">
      <header
        data-testid="system-usage-title-bar"
        className="flex items-center justify-end gap-3 border-b border-border px-3 py-2"
      >
        <SystemUsageIndicator />
        <Button size="sm" className="gap-2" aria-label="Create PR">
          PR
        </Button>
      </header>
    </main>
  );
}

function WorkspaceBarHeightFixture() {
  return (
    <div className="flex h-screen bg-background text-foreground">
      <aside className="flex w-72 shrink-0 flex-col border-r border-border/80">
        <div
          data-testid="workspace-sidebar-header"
          className="flex h-12 shrink-0 items-center gap-1.5 border-b border-border/80 bg-chrome px-2"
        >
          <ProjectSearchBar
            projects={[]}
            environments={[]}
            onSelectProject={() => undefined}
            onSelectEnvironment={() => undefined}
          />
          <button type="button" className="size-7 shrink-0" aria-label="Add project">
            +
          </button>
        </div>
      </aside>
      <div className="flex min-w-0 flex-1 flex-col">
        <div
          data-testid="workspace-action-bar"
          className="flex h-14 shrink-0 items-center border-b border-border/80 px-3 md:h-12"
        >
          Actions
        </div>
        <div data-testid="workspace-tab-strip" className={TAB_STRIP_CLASS}>
          <span className="px-2 text-sm">Terminal</span>
        </div>
      </div>
    </div>
  );
}

const initialVirtuosoMessages = Array.from({ length: 80 }, (_, index) => index + 1);

function VirtuosoFollowFixture() {
  const [messages, setMessages] = useState(initialVirtuosoMessages);
  const [lastFollowDecision, setLastFollowDecision] = useState<string>("unset");
  const { isAtBottom, scrollProps, virtuosoRef } = useVirtuosoScrollState();

  return (
    <main className="min-h-screen bg-background p-4 text-foreground">
      <div className="mb-3 flex items-center gap-3">
        <button
          type="button"
          onClick={() => {
            setLastFollowDecision(String(scrollProps.followOutput(false)));
            setMessages((current) => [...current, current.length + 1]);
          }}
        >
          Append message
        </button>
        <output data-testid="virtuoso-follow-count">{messages.length}</output>
        <output data-testid="virtuoso-at-bottom">{String(isAtBottom)}</output>
        <output data-testid="virtuoso-follow-decision">{lastFollowDecision}</output>
      </div>
      <Virtuoso
        // Only Virtuoso's own props; following may run only while allowed
        // (literal false otherwise), as the shared transcript list wires it.
        followOutput={scrollProps.followEnabled ? scrollProps.followOutput : false}
        atBottomStateChange={scrollProps.atBottomStateChange}
        atBottomThreshold={scrollProps.atBottomThreshold}
        totalListHeightChanged={scrollProps.totalListHeightChanged}
        restoreStateFrom={scrollProps.restoreStateFrom}
        scrollerRef={scrollProps.scrollerRef}
        ref={virtuosoRef}
        data={messages}
        fixedItemHeight={40}
        initialTopMostItemIndex={initialVirtuosoMessages.length - 1}
        itemContent={(_index, message) => (
          <div className="h-10 border-b border-border px-3 py-2">Message {message}</div>
        )}
        style={{ height: 320, width: 480 }}
      />
    </main>
  );
}

function PullRequestCheckStatusFixture() {
  const [summary, setSummary] = useState({ passed: 3, total: 4, pending: 1 });
  const searchParams = new URLSearchParams(window.location.search);
  const isGrid = searchParams.has("grid");
  const isDark = searchParams.has("dark");

  useEffect(() => {
    document.documentElement.classList.toggle("dark", isDark);
    return () => document.documentElement.classList.add("dark");
  }, [isDark]);

  return (
    <main className="min-h-screen bg-background p-4 text-foreground">
      <div className={cn(isGrid ? "grid w-40 grid-cols-1" : "flex items-center")}>
        <Button size="sm" variant={isGrid ? "ghost" : "outline"} className="min-w-0 gap-2">
          <span className={cn(isGrid && "truncate text-xs")}>View PR</span>
          <PullRequestCheckStatus checkSummary={summary} className={cn(isGrid && "text-xs")} />
        </Button>
        <PullRequestCheckStatusAnnouncement checkSummary={summary} />
      </div>
      <div className="mt-4 flex gap-2">
        <button type="button" onClick={() => setSummary({ passed: 1, total: 4, pending: 2 })}>
          Continue with failure
        </button>
        <button type="button" onClick={() => setSummary({ passed: 3, total: 4, pending: 0 })}>
          Complete with failure
        </button>
        <button type="button" onClick={() => setSummary({ passed: 4, total: 4, pending: 0 })}>
          Complete successfully
        </button>
      </div>
    </main>
  );
}

function fixtureForPath() {
  if (window.location.pathname === "/queued-prompt-edit") return <QueuedPromptEditFixture />;
  if (window.location.pathname === "/ticket-views") return <TicketViewsFixture />;
  if (window.location.pathname === "/tab-styles") return <TabStylesFixture />;
  if (window.location.pathname === "/html-preview") return <HtmlPreviewFixture />;
  if (window.location.pathname === "/annotation-destination-layout")
    return <AnnotationDestinationLayoutFixture />;
  if (window.location.pathname === "/annotation-component-groups")
    return <AnnotationComponentGroupsFixture />;
  if (window.location.pathname === "/structured-review-layout")
    return <StructuredReviewLayoutFixture />;
  if (window.location.pathname === "/setup-recovery") {
    return (
      <Suspense fallback={null}>
        <SetupRecoveryFixture />
      </Suspense>
    );
  }
  if (window.location.pathname === "/coordinator-pane-tree") return <CoordinatorPaneTreeFixture />;
  if (window.location.pathname === "/project-copy") return <ProjectCopyFixture />;
  if (window.location.pathname === "/add-project") return <AddProjectDialogFixture />;
  if (window.location.pathname === "/provider-failure") {
    return (
      <Suspense fallback={null}>
        <ProviderFailureFixture />
      </Suspense>
    );
  }
  if (window.location.pathname === "/mail-tiles") {
    return (
      <Suspense fallback={null}>
        <MailTilesFixture />
      </Suspense>
    );
  }
  if (window.location.pathname === "/pipeline-worker-mail") {
    return (
      <Suspense fallback={null}>
        <PipelineWorkerMailFixture />
      </Suspense>
    );
  }
  if (window.location.pathname === "/coordinator-activity") {
    return (
      <Suspense fallback={null}>
        <CoordinatorActivityFixture />
      </Suspense>
    );
  }
  if (window.location.pathname === "/tab-launch-override") {
    return (
      <Suspense fallback={null}>
        <TabLaunchOverrideFixture />
      </Suspense>
    );
  }
  if (window.location.pathname === "/project-navigation") {
    return (
      <Suspense fallback={null}>
        <ProjectNavigationFixture />
      </Suspense>
    );
  }
  if (window.location.pathname === "/project-notes") {
    return (
      <Suspense fallback={null}>
        <ProjectNotesFixture />
      </Suspense>
    );
  }
  if (window.location.pathname === "/terminal-find") {
    return (
      <Suspense fallback={null}>
        <TerminalFindFixture />
      </Suspense>
    );
  }
  if (window.location.pathname === "/terminal-corner-toolbar") {
    return (
      <Suspense fallback={null}>
        <TerminalCornerToolbarFixture />
      </Suspense>
    );
  }

  if (window.location.pathname === "/close-retention") {
    return (
      <Suspense fallback={null}>
        <CloseRetentionFixture />
      </Suspense>
    );
  }
  if (window.location.pathname === "/pane-breakpoint") {
    return (
      <Suspense fallback={null}>
        <PaneBreakpointFixture />
      </Suspense>
    );
  }
  if (window.location.pathname === "/startup-shape") {
    return (
      <Suspense fallback={null}>
        <StartupShapeFixture />
      </Suspense>
    );
  }
  if (window.location.pathname === "/terminal-image-paste") {
    return (
      <Suspense fallback={null}>
        <TerminalImagePasteFixture />
      </Suspense>
    );
  }
  if (window.location.pathname === "/terminal-links") {
    return (
      <Suspense fallback={null}>
        <TerminalLinksFixture />
      </Suspense>
    );
  }
  if (window.location.pathname === "/sidebar-motion") return <SidebarMotionFixture />;
  if (window.location.pathname === "/sidebar-drag") {
    return (
      <Suspense fallback={null}>
        <SidebarDragFixture />
      </Suspense>
    );
  }
  if (window.location.pathname === "/environment-links") {
    return (
      <Suspense fallback={null}>
        <EnvironmentLinksFixture />
      </Suspense>
    );
  }
  if (window.location.pathname === "/repository-environment-list")
    return <RepositoryEnvironmentListFixture />;
  if (window.location.pathname === "/project-search-machines")
    return <ProjectSearchMachinesFixture />;
  if (window.location.pathname === "/command-palette-history")
    return <CommandPaletteHistoryFixture />;
  if (window.location.pathname === "/environment-status-marker")
    return <EnvironmentStatusMarkerFixture />;
  if (window.location.pathname === "/environment-attention") return <EnvironmentAttentionFixture />;
  if (window.location.pathname === "/alerts-pane") return <AlertsPaneFixture />;
  if (window.location.pathname === "/remote-environment-rows")
    return <RemoteEnvironmentRowsFixture />;
  if (window.location.pathname === "/agent-account-status") return <AgentAccountStatusFixture />;
  if (window.location.pathname === "/machines-settings") return <MachinesSettingsFixture />;
  if (window.location.pathname === "/fullscreen-settings")
    return (
      <>
        <KeyboardShortcutsDialog platform="mac" />
        <FullscreenSettingsFixture />
      </>
    );
  if (window.location.pathname === "/settings-machines") return <SettingsMachineFixture />;
  if (window.location.pathname === "/settings-search") return <SettingsSearchFixture />;
  if (window.location.pathname === "/self-improvement-settings")
    return <SelfImprovementSettingsFixture />;
  if (window.location.pathname === "/scheduler-status") return <SchedulerStatusFixture />;
  if (window.location.pathname === "/global-settings") return <GlobalSettingsFixture />;
  if (window.location.pathname === "/capabilities") return <CapabilitiesFixture />;
  if (window.location.pathname === "/github-cli-setup") return <GitHubCliSetupFixture />;
  if (window.location.pathname === "/expanded-viewers") {
    return (
      <Suspense fallback={null}>
        <ExpandedViewersFixture />
      </Suspense>
    );
  }
  if (window.location.pathname === "/project-home-message-approval")
    return <ProjectHomeMessageApprovalFixture />;
  if (window.location.pathname === "/node-action-requests") return <NodeActionRequestsFixture />;
  if (window.location.pathname === "/coordinator-actions-transcript")
    return <CoordinatorActionsTranscriptFixture />;
  if (window.location.pathname === "/coordinator-actions") return <CoordinatorActionsFixture />;
  if (window.location.pathname === "/worker-question-approval")
    return <WorkerQuestionApprovalFixture />;
  if (window.location.pathname === "/agents-md-approval") return <AgentsMdApprovalFixture />;
  if (window.location.pathname === "/design-agent-dock") return <DesignAgentDockFixture />;
  if (window.location.pathname === "/design-agent-draft") {
    return (
      <Suspense fallback={null}>
        <DesignAgentDraftFixture />
      </Suspense>
    );
  }
  if (window.location.pathname === "/design-canvas") {
    installDesignCanvasFixture();
    return <DesignCanvasFixture />;
  }
  if (window.location.pathname === "/design-agent-links") {
    installDesignAgentLinksFixture();
    return <DesignAgentLinksFixture />;
  }
  if (window.location.pathname === "/design-launch") {
    installDesignLaunchFixture();
    return <DesignLaunchFixture />;
  }
  if (window.location.pathname === "/browser") {
    const service = new URLSearchParams(window.location.search).has("service");
    if (service) installBrowserServiceFixture();
    return <BrowserFixture service={service} />;
  }
  if (window.location.pathname === "/sortable-project-folder") {
    return <SortableProjectFolderFixture />;
  }
  if (window.location.pathname === "/build-pipeline-header") {
    return <BuildPipelineHeaderFixture />;
  }
  if (window.location.pathname === "/diff-base") installDiffBaseFixture();
  if (window.location.pathname === "/annotation-component-groups")
    installAnnotationComponentGroupsFixture();
  if (window.location.pathname === "/change-tracking") return <ChangeTrackingFixture />;
  if (window.location.pathname === "/diff-viewer") {
    installDiffViewerFixture();
    return <DiffViewerFixture />;
  }
  if (window.location.pathname === "/native-compose") return <NativeComposeFixture />;
  if (window.location.pathname === "/menu-placement") return <MenuPlacementFixture />;
  if (window.location.pathname === "/home-mention-dock") return <HomeMentionDockFixture />;
  if (window.location.pathname === "/keyboard-shortcuts")
    return (
      <Suspense fallback={null}>
        <KeyboardShortcutsFixture />
      </Suspense>
    );
  if (window.location.pathname === "/composer-icon-pickers") return <ComposerIconPickersFixture />;
  if (window.location.pathname === "/acknowledge-actions") return <AcknowledgeActionsFixture />;
  if (window.location.pathname === "/composer-narrow-tools") return <ComposerNarrowToolsFixture />;
  if (window.location.pathname === "/features-compose") return <FeaturesComposeFixture />;
  if (window.location.pathname === "/terminal-compose") return <TerminalComposeFixture />;
  if (window.location.pathname === "/agent-model-picker") return <AgentModelPickerFixture />;
  if (window.location.pathname === "/mobile-shell") {
    installMobileAppShellFixture();
    return <MobileAppShellFixture />;
  }
  if (window.location.pathname === "/pinned-scroll") {
    installMobileAppShellFixture();
    return <PinnedScrollFixture />;
  }
  if (window.location.pathname === "/sidebar-activity-probe") {
    return (
      <Suspense fallback={null}>
        <SidebarActivityProbeFixture />
      </Suspense>
    );
  }
  if (window.location.pathname === "/coordinator-user-message") {
    return (
      <Suspense fallback={null}>
        <CoordinatorUserMessageFixture />
      </Suspense>
    );
  }
  if (window.location.pathname === "/coordinator-standing-instruction") {
    return (
      <Suspense fallback={null}>
        <CoordinatorStandingInstructionFixture />
      </Suspense>
    );
  }
  if (window.location.pathname === "/floating-notices") {
    return (
      <Suspense fallback={null}>
        <FloatingNoticesFixture />
      </Suspense>
    );
  }
  if (window.location.pathname === "/toolbar-tooltip-clearance") {
    return (
      <Suspense fallback={null}>
        <ToolbarTooltipClearanceFixture />
      </Suspense>
    );
  }
  if (window.location.pathname === "/auto-merge-error") {
    return (
      <Suspense fallback={null}>
        <AutoMergeErrorFixture />
      </Suspense>
    );
  }
  if (window.location.pathname === "/environment-network-policy") {
    return (
      <Suspense fallback={null}>
        <EnvironmentNetworkPolicyFixture />
      </Suspense>
    );
  }
  if (window.location.pathname === "/environment-settings-drawer") {
    return (
      <Suspense fallback={null}>
        <EnvironmentSettingsDrawerFixture />
      </Suspense>
    );
  }
  if (window.location.pathname === "/path-truncation") {
    installPathTruncationFixture();
    return <PathTruncationFixture />;
  }
  if (window.location.pathname === "/session-history-controls")
    return <SessionHistoryControlsFixture />;
  if (window.location.pathname === "/pi-launch-defaults") return <PiLaunchDefaultsFixture />;
  if (window.location.pathname === "/auto-pipeline") {
    installAutoPipelineFixture();
    return <AutoPipelineFixture />;
  }
  if (window.location.pathname === "/multi-review-launch") {
    return <MultiReviewLaunchDialogFixture />;
  }
  if (window.location.pathname === "/multi-review-auto-fix") {
    return <MultiReviewAutoFixFixture />;
  }
  if (window.location.pathname === "/multi-review-overview") {
    return <MultiReviewOverviewFixture />;
  }
  if (window.location.pathname === "/multi-review-running-tile") {
    return <MultiReviewRunningTileFixture />;
  }
  if (window.location.pathname === "/graph-run-flow") return <GraphRunFlowFixture />;
  if (window.location.pathname === "/key-information-tab") return <KeyInformationTabFixture />;
  if (window.location.pathname === "/multi-review-flow") return <MultiReviewFlowFixture />;
  if (window.location.pathname === "/pipeline-flow") return <PipelineFlowFixture />;
  if (window.location.pathname === "/project-review-settings")
    return <ProjectReviewSettingsFixture />;
  if (window.location.pathname === "/delivery-policy") return <DeliveryPolicyFixture />;
  if (window.location.pathname === "/linear-board-drag") return <LinearBoardDragFixture />;
  if (window.location.pathname === "/linear-board-labels") return <LinearBoardLabelsFixture />;
  if (window.location.pathname === "/linear-comment") return <LinearCommentFixture />;
  if (window.location.pathname === "/linear-board-assignees")
    return <LinearBoardAssigneesFixture />;
  if (window.location.pathname === "/status-readability") return <StatusReadabilityFixture />;
  if (window.location.pathname === "/ticket-view") return <TicketViewFixture />;
  if (window.location.pathname === "/agent-launch") return <AgentLaunchDialogFixture />;
  if (window.location.pathname === "/review-launch") return <ReviewLaunchDialogFixture />;
  if (window.location.pathname === "/review-validation-output") {
    return <ReviewValidationOutputFixture />;
  }
  if (window.location.pathname === "/review-validation-tests")
    return <ReviewValidationTestsFixture />;
  if (window.location.pathname === "/coordinator-plan-decision")
    return <CoordinatorPlanDecisionFixture />;
  if (window.location.pathname === "/cursor-plan-card") return <CursorPlanCardFixture />;
  if (window.location.pathname === "/native-dock-notice") return <NativeDockNoticeFixture />;
  if (window.location.pathname === "/native-refresh-shimmer") {
    return <NativeRefreshShimmerFixture />;
  }
  if (window.location.pathname === "/native-transcript-skeleton") {
    return <NativeTranscriptSkeletonFixture />;
  }
  if (window.location.pathname === "/native-resume-session") return <NativeResumeSessionFixture />;
  if (window.location.pathname === "/native-held-send") {
    return (
      <Suspense fallback={null}>
        <NativeHeldSendFixture />
      </Suspense>
    );
  }
  if (window.location.pathname === "/native-hydrating-preview") {
    return <NativeHydratingPreviewFixture />;
  }
  if (window.location.pathname === "/native-attachments") return <NativeAttachmentsFixture />;
  if (window.location.pathname === "/cursor-screen-recording") {
    return <CursorScreenRecordingFixture />;
  }
  if (window.location.pathname === "/native-message-spacing")
    return <NativeMessageSpacingFixture />;
  if (window.location.pathname === "/monaco-conflict") return <MonacoConflictFixture />;
  if (window.location.pathname === "/monaco-runtime") return <MonacoRuntimeFixture />;
  if (window.location.pathname === "/rich-interaction-review")
    return <RichInteractionReviewFixture />;
  if (window.location.pathname === "/claude-interactions") return <ClaudeInteractionsFixture />;
  if (window.location.pathname === "/remember-rule-panel") return <RememberRulePanelFixture />;
  if (window.location.pathname === "/focus-hairline") {
    return (
      <Suspense fallback={null}>
        <FocusHairlineFixture />
      </Suspense>
    );
  }
  if (window.location.pathname === "/focus-visibility") return <FocusVisibilityFixture />;
  if (window.location.pathname === "/styles") return <GlobalStylesFixture />;
  if (window.location.pathname === "/markdown-editor") return <MarkdownEditorFixture />;
  if (window.location.pathname === "/code-highlighting")
    return (
      <Suspense fallback={null}>
        <CodeHighlightingFixture />
      </Suspense>
    );
  if (window.location.pathname === "/rich-block-notices")
    return (
      <Suspense fallback={null}>
        <RichBlockNoticesFixture />
      </Suspense>
    );
  if (window.location.pathname === "/test-list-block")
    return (
      <Suspense fallback={null}>
        <TestListBlockFixture />
      </Suspense>
    );
  if (window.location.pathname === "/markdown-editor-diagram")
    return (
      <Suspense fallback={null}>
        <MarkdownEditorDiagramFixture />
      </Suspense>
    );
  if (window.location.pathname === "/keep-awake") {
    installKeepAwakeFixture();
    return <KeepAwakeFixture />;
  }
  if (window.location.pathname === "/system-usage") {
    installSystemUsageFixture();
    return <SystemUsageFixture />;
  }
  if (window.location.pathname === "/pr-check-status") {
    return <PullRequestCheckStatusFixture />;
  }
  if (window.location.pathname === "/workspace-bar-height") {
    return <WorkspaceBarHeightFixture />;
  }
  if (window.location.pathname === "/transcript-paging")
    return (
      <Suspense fallback={null}>
        <TranscriptPagingFixture />
      </Suspense>
    );
  if (window.location.pathname === "/transcript-list-renders")
    return (
      <Suspense fallback={null}>
        <TranscriptListRendersFixture />
      </Suspense>
    );
  if (window.location.pathname === "/rich-transcript-perf")
    return (
      <Suspense fallback={null}>
        <RichTranscriptPerfFixture />
      </Suspense>
    );
  if (window.location.pathname === "/static-html-artifact")
    return (
      <Suspense fallback={null}>
        <StaticHtmlArtifactFixture />
      </Suspense>
    );
  if (window.location.pathname === "/project-search-scale-perf")
    return (
      <Suspense fallback={null}>
        <ProjectSearchScalePerfFixture />
      </Suspense>
    );
  if (window.location.pathname === "/design-library-perf")
    return (
      <Suspense fallback={null}>
        <DesignLibraryPerfFixture />
      </Suspense>
    );
  if (window.location.pathname === "/virtuoso-follow") return <VirtuosoFollowFixture />;
  if (window.location.pathname === "/agent-usage") return <AgentUsageFixture />;
  if (window.location.pathname === "/subork-group") return <SuborkGroupFixture />;
  if (window.location.pathname === "/hover-washes") {
    installHoverWashesFixture();
    return <HoverWashesFixture />;
  }
  if (window.location.pathname === "/ended-agent") return <EndedAgentFixture />;
  if (window.location.pathname === "/background-task-outcome")
    return <BackgroundTaskOutcomeFixture />;
  if (window.location.pathname === "/workflow-agents") return <WorkflowAgentsFixture />;
  if (window.location.pathname === "/codex-subagent-cards") return <CodexSubagentCardsFixture />;
  if (window.location.pathname === "/opencode-pipeline-transcript")
    return <OpenCodePipelineTranscriptFixture />;
  if (window.location.pathname === "/streaming-transcript") return <StreamingTranscriptFixture />;
  if (window.location.pathname === "/tmux-compose-focus") {
    installTmuxComposeFocusFixture();
    return <TmuxComposeFocusFixture />;
  }
  if (window.location.pathname === "/tmux-mail-tiles") {
    return (
      <Suspense fallback={null}>
        <TmuxMailTilesFixture />
      </Suspense>
    );
  }
  if (window.location.pathname === "/data-saving-gateway")
    return (
      <Suspense fallback={null}>
        <DataSavingGatewayFixture />
      </Suspense>
    );
  if (window.location.pathname === "/pull-request-code") {
    return (
      <Suspense fallback={null}>
        <PullRequestCodeFixture />
      </Suspense>
    );
  }
  if (window.location.pathname === "/pull-request-merge-menu") {
    return (
      <Suspense fallback={null}>
        <PullRequestMergeMenuFixture />
      </Suspense>
    );
  }
  if (window.location.pathname === "/pull-request-failed-checks") {
    return (
      <Suspense fallback={null}>
        <PullRequestFailedChecksFixture />
      </Suspense>
    );
  }
  if (window.location.pathname === "/pull-request-not-found") {
    return (
      <Suspense fallback={null}>
        <PullRequestNotFoundFixture />
      </Suspense>
    );
  }
  if (window.location.pathname === "/pull-request-environments") {
    return (
      <Suspense fallback={null}>
        <PullRequestEnvironmentsFixture />
      </Suspense>
    );
  }
  if (window.location.pathname === "/diff-base") return <DiffBaseFixture />;
  if (window.location.pathname === "/files-empty-space") return <FilesEmptySpaceFixture />;
  if (window.location.pathname === "/file-sync") return <FileSyncFixture />;
  if (window.location.pathname === "/coordinator-explanations")
    return <CoordinatorExplanationsFixture />;
  if (window.location.pathname === "/read-coordinator") return <ReadCoordinatorFixture />;
  return <CreateEnvironmentFixture />;
}

const terminalFixtureAgent = new URLSearchParams(window.location.search).get("terminal-agent");
if (
  window.location.pathname === "/" &&
  (terminalFixtureAgent === "grok" || terminalFixtureAgent === "codex")
) {
  appCommandStore(configStore).setState(({ config }) => ({
    config: {
      ...config,
      global: {
        ...config.global,
        enabledAgentPlatforms: [terminalFixtureAgent],
        agentSettings: {
          defaultAgent: terminalFixtureAgent,
          platforms: { [terminalFixtureAgent]: { mode: "terminal" } },
        },
      },
    },
  }));
}

if (window.location.pathname === "/diff-base") installDiffBaseFixture();
if (window.location.pathname === "/annotation-component-groups")
  installAnnotationComponentGroupsFixture();
if (window.location.pathname === "/files-empty-space") installFilesEmptySpaceFixture();
if (window.location.pathname === "/file-sync") installFileSyncFixture();
if (window.location.pathname === "/alerts-pane") installAlertsPaneFixture();
if (window.location.pathname === "/change-tracking") installChangeTrackingFixture();
if (window.location.pathname === "/status-readability") installStatusReadabilityFixture();
if (window.location.pathname === "/ticket-views") installTicketViewsFixture();
if (window.location.pathname === "/tab-styles") installTabStylesFixture();
if (window.location.pathname === "/linear-comment") installLinearCommentFixture();
if (window.location.pathname === "/node-action-requests") installNodeActionRequestsFixture();
const launchBaseState = new URLSearchParams(window.location.search).get("launchBase");
if (window.location.pathname === "/" && launchBaseState) installLaunchBaseFixture(launchBaseState);
// The app's window scope and command scope, as `App.tsx` mounts them: a
// per-node store hook outside a provider throws in a development renderer.
renderFixtureRoot(
  <StrictMode>
    <WindowScopeProvider>
      <CommandNodeScopeProvider>{fixtureForPath()}</CommandNodeScopeProvider>
    </WindowScopeProvider>
  </StrictMode>,
);
