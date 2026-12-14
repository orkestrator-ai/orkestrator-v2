import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuTrigger,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
} from "@/components/ui/dropdown-menu";
import { AgentPlatformIcon } from "@/components/icons/AgentIcons";
import {
  ChevronDown,
  CircleDashed,
  CircleDot,
  CircleCheck,
  ListChecks,
  Play,
  Eye,
} from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  ArrowDown,
  ArrowUp,
  Bot,
  CheckCircle2,
  Layers3,
  Loader2,
  MessageSquare,
  Plus,
  RefreshCw,
  Sparkles,
  X,
} from "lucide-react";
import { workflowResultSubmissionLabel } from "@orkestrator/protocol/workflow-results";
import { featurePlanningConversationKey } from "@orkestrator/protocol/feature-planning";
import {
  useWorkflowTranscriptArtifacts,
  type WorkflowTranscriptConversation,
} from "@/hooks/useWorkflowTranscriptArtifacts";
import { RichTranscriptScopeContext } from "@/lib/chat/rich-identity";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import {
  COMPOSE_FRAME_CLASS_NAME,
  COMPOSE_COLUMN_CLASS_NAME,
} from "@/components/chat/NativeComposeBar";
import {
  COMPOSE_MAX_INPUT_HEIGHT,
  COMPOSE_MIN_INPUT_HEIGHT,
} from "@/components/chat/compose-metrics";
import { NativeComposeDock } from "@/components/chat/NativeComposeDock";
import { NativeMessage } from "@/components/chat/NativeMessage";
import { resolveCatalogModelLabel } from "@/lib/chat/model-label";
import { VirtualizedMessageList } from "@/components/chat/VirtualizedMessageList";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Separator } from "@/components/ui/separator";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Textarea } from "@/components/ui/textarea";
import { useVirtuosoScrollState } from "@/hooks";
import {
  stripFeaturePlannerStateBlocks,
  stripStoryRefinementStateBlocks,
} from "@/lib/feature-planner";
import {
  composeDraftKey,
  discardComposeDraft,
  loadComposeDraft,
  persistComposeDraft,
} from "@/lib/compose-draft-persistence";
import { useScopesWithCommandFallback } from "@/lib/node-scope/providers";
import { cn } from "@/lib/utils";
import { featurePlanStore, useAgentModelCatalogStore, useFeaturePlanStore } from "@/stores";
import { isActiveFeaturePlanningPhase } from "@/stores/featurePlanStore";
import { isKanbanBuildRunning, useTicketPipeline } from "./KanbanCard";
import { KanbanCardBuildLauncher } from "./KanbanBoardTicketActions";
import { useKanbanStore, type KanbanTask } from "@/stores/kanbanStore";
import {
  AGENT_PLATFORM_LABELS,
  isAgentPlatform,
  type AgentPlatform,
} from "@orkestrator/protocol/agent-platforms";
import type {
  FeaturePlan,
  FeaturePlanMessage,
  FeaturePlanningRecord,
  FeatureStoryCard,
} from "@/stores/featurePlanStore";
import type { NativeMessage as NativeMessageType } from "@/lib/chat/native-message-types";
import { findPreviousNativeMessage } from "@/lib/chat/native-message-adapters";
import { createLogger, formatLogError } from "@/lib/logger";
import { useScopeBackend } from "@/hooks/useScopeBackend";

const log = createLogger("web.feature-plan");

type RightPaneTab = "chat" | "stories" | `story:${string}`;

const RIGHT_PANE_CONTENT_CLASS =
  "h-full min-h-0 overflow-hidden data-[state=active]:flex data-[state=active]:flex-col";
const COMPACT_TAB_TRIGGER_CLASS = "flex-none px-2 text-xs";

/** How long feature chat drafts settle before the project's draft record is written. */
export const FEATURE_CHAT_DRAFT_SAVE_DELAY_MS = 400;

function featureChatDraftId(featureId: string): string {
  return `feature:${featureId}`;
}

function storyChatDraftId(featureId: string, storyId: string): string {
  return `feature:${featureId}:story:${storyId}`;
}

function FeatureListItem({
  feature,
  isSelected,
  onSelect,
}: {
  feature: FeaturePlan;
  isSelected: boolean;
  onSelect: () => void;
}) {
  const storyCount = feature.stories.length;

  return (
    <button
      type="button"
      onClick={onSelect}
      className={cn(
        "w-full rounded-md border px-3 py-2 text-left transition-colors",
        isSelected
          ? "border-primary/40 bg-primary/10"
          : "border-transparent hover:border-border hover:bg-hover/30",
      )}
    >
      <div className="line-clamp-2 text-[13px] leading-5 font-medium text-foreground">
        {feature.title || "new feature"}
      </div>
      <div className="mt-1 flex items-center gap-2 text-[11px] text-muted-foreground">
        {feature.status !== "stories" && <span className="capitalize">{feature.status}</span>}
        {storyCount > 0 && (
          <span>
            {storyCount} stor{storyCount === 1 ? "y" : "ies"}
          </span>
        )}
      </div>
    </button>
  );
}

/** One eligible planning agent, as `list_feature_agents` reports it. */
interface PlanningAgentOption {
  agent: AgentPlatform;
  tier: string;
  reason?: string;
}

function planningAgentOptions(
  result: ReadonlyArray<{ agent: string; tier: string; reason?: string }>,
): PlanningAgentOption[] {
  return result.flatMap((entry) =>
    isAgentPlatform(entry.agent)
      ? [
          {
            agent: entry.agent,
            tier: entry.tier,
            ...(entry.reason ? { reason: entry.reason } : {}),
          },
        ]
      : [],
  );
}

/**
 * What a planning agent's read-only boundary rests on, when it is weaker than
 * an OS-enforced one; the coordinator picker shows the same caveat.
 */
function planningTierNote(option: PlanningAgentOption | undefined): string | undefined {
  if (!option || option.tier === "enforced") return undefined;
  if (option.reason) return option.reason;
  return option.tier === "advisory"
    ? "Read-only only while the agent asks before changing files."
    : "Read-only is set in the provider's configuration, not enforced by the system.";
}

function formatStoryTabTitle(story: FeatureStoryCard): string {
  return story.title.length > 24 ? `${story.title.slice(0, 24)}...` : story.title;
}

function toNativeChatMessage(
  message: FeaturePlanMessage,
  stripState: (content: string) => string,
): NativeMessageType | null {
  const content = stripState(message.content);
  if (!content.trim()) return null;

  return {
    id: message.id,
    role: message.role,
    content,
    parts: [{ type: "text", content }],
    createdAt: message.createdAt,
    modelId: message.modelId,
  };
}

/**
 * The artifact conversation of a planning chat: the feature's, or one story's
 * refinement chat, in the feature's planning environment. Null before that
 * environment exists (nothing can have been published yet).
 */
function planningArtifactConversation(
  feature: FeaturePlan,
  storyId?: string,
): WorkflowTranscriptConversation | null {
  if (!feature.codexEnvironmentId) return null;
  const conversationKey = featurePlanningConversationKey(feature.id, storyId);
  return {
    environmentId: feature.codexEnvironmentId,
    conversationKey,
    generation: feature.codexSessionId ?? conversationKey,
  };
}

function latestUserMessageTime(feature: FeaturePlan): number {
  let latest = Number.NEGATIVE_INFINITY;

  for (const message of feature.messages) {
    if (message.role !== "user") continue;
    const timestamp = Date.parse(message.createdAt);
    if (!Number.isNaN(timestamp)) {
      latest = Math.max(latest, timestamp);
    }
  }

  return latest;
}

interface FeaturesViewProps {
  projectId: string;
}

export function FeaturesView({ projectId }: FeaturesViewProps) {
  const nodeBackend = useScopeBackend();
  const { scope } = useScopesWithCommandFallback();
  const features = useFeaturePlanStore((state) => state.features);
  const isLoading = useFeaturePlanStore((state) => state.isLoading);
  const loadFeatures = useFeaturePlanStore((state) => state.loadFeatures);
  const createFeature = useFeaturePlanStore((state) => state.createFeature);
  const chatDrafts = useFeaturePlanStore((state) => state.chatDrafts);
  const setChatDraft = useFeaturePlanStore((state) => state.setChatDraft);
  const startPlanning = useFeaturePlanStore((state) => state.startPlanning);
  const retryPlanning = useFeaturePlanStore((state) => state.retryPlanning);
  const cancelPlanning = useFeaturePlanStore((state) => state.cancelPlanning);
  const [selectedFeatureId, setSelectedFeatureId] = useState<string | null>(null);
  const [rightTab, setRightTab] = useState<RightPaneTab>("chat");
  const [openStoryTabs, setOpenStoryTabs] = useState<string[]>([]);
  const tasks = useKanbanStore((s) => s.tasks);
  const loaded = useKanbanStore(
    (s) => s.currentProjectId === projectId && s.tasksSource !== "none",
  );
  const failed = useKanbanStore(
    (s) => s.currentProjectId === projectId && s.taskLoadResult === "failed",
  );
  const loadTasks = useKanbanStore((s) => s.loadTasks);
  const [buildId, setBuildId] = useState<string | null>();
  const [converting, setConverting] = useState(false);
  const [choice, setChoice] = useState<{ featureId: string; agent: AgentPlatform }>();
  // The eligible planning agents, answered per request: a failed read is an
  // error to retry, not "no eligible agents", and nothing is sent while the
  // list is still loading (the backend would otherwise pick for the user).
  const [agentRequest, setAgentRequest] = useState(0);
  const [agentList, setAgentList] = useState<{
    request: number;
    agents?: PlanningAgentOption[];
    failed?: boolean;
  }>({ request: -1 });
  useEffect(() => {
    let active = true;
    nodeBackend
      .listFeatureAgents()
      .then((result) => {
        if (active) setAgentList({ request: agentRequest, agents: planningAgentOptions(result) });
      })
      .catch((error) => {
        log.warn("agents.load-failed", { projectId, error: formatLogError(error) });
        if (active) setAgentList({ request: agentRequest, failed: true });
      });
    return () => {
      active = false;
    };
  }, [nodeBackend, projectId, agentRequest]);
  const agentAnswer = agentList.request === agentRequest ? agentList : undefined;
  const agents = agentAnswer?.agents ?? null;
  const agentsFailed = agentAnswer?.failed === true;
  const retryAgents = useCallback(() => setAgentRequest((request) => request + 1), []);
  const board = useMemo(
    () =>
      new Map(tasks.filter((task) => task.projectId === projectId).map((task) => [task.id, task])),
    [tasks, projectId],
  );
  const featureTabsRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    let disposed = false;
    let hydrated = false;
    let draftReadSucceeded = false;
    let draftsChanged = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const draftKey = composeDraftKey("feature-chat", projectId, "all");
    const featureLoadPromise = loadFeatures(projectId);
    const featurePlans = scope.store(featurePlanStore);

    const projectDrafts = () => {
      const state = featurePlans.getState();
      const featureIds = new Set(
        state.features
          .filter((feature) => feature.projectId === projectId)
          .map((feature) => feature.id),
      );
      return Object.fromEntries(
        Array.from(state.chatDrafts.entries()).filter(([key]) => {
          const featureId = key.split(":")[1];
          return featureId !== undefined && featureIds.has(featureId);
        }),
      );
    };

    const persistCurrentDrafts = () => {
      const drafts = projectDrafts();
      const operation =
        Object.keys(drafts).length === 0
          ? discardComposeDraft(draftKey)
          : persistComposeDraft(draftKey, "project", projectId, drafts);
      draftsChanged = false;
      void operation.catch((error) => {
        log.warn("drafts.persist-failed", { projectId, error: formatLogError(error) });
      });
    };

    const schedule = () => {
      if (!hydrated || disposed) return;
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        timer = undefined;
        persistCurrentDrafts();
      }, FEATURE_CHAT_DRAFT_SAVE_DELAY_MS);
    };

    const unsubscribe = featurePlans.subscribe((state, previous) => {
      if (state.chatDrafts !== previous.chatDrafts) {
        draftsChanged = true;
      }
      if (state.chatDrafts !== previous.chatDrafts || state.features !== previous.features) {
        schedule();
      }
    });

    void loadComposeDraft<Record<string, string>>(draftKey)
      .then(async (persisted) => {
        draftReadSucceeded = true;
        const featureLoadSucceeded = await featureLoadPromise;
        if (
          disposed ||
          !featureLoadSucceeded ||
          draftsChanged ||
          !persisted ||
          typeof persisted.value !== "object" ||
          !persisted.value
        ) {
          return;
        }
        for (const [key, value] of Object.entries(persisted.value)) {
          if (typeof value === "string" && !featurePlans.getState().chatDrafts.has(key)) {
            featurePlans.getState().setChatDraft(key, value);
          }
        }
      })
      .catch((error) => {
        log.warn("drafts.restore-failed", { projectId, error: formatLogError(error) });
      })
      .finally(async () => {
        const featureLoadSucceeded = await featureLoadPromise;
        if (disposed || !featureLoadSucceeded) return;
        if (draftReadSucceeded || draftsChanged) {
          hydrated = true;
          schedule();
        }
      });

    return () => {
      disposed = true;
      if (timer) clearTimeout(timer);
      unsubscribe();
      if (draftsChanged) persistCurrentDrafts();
    };
  }, [loadFeatures, projectId, scope]);

  const projectFeatures = useMemo(
    () =>
      features
        .filter((feature) => feature.projectId === projectId)
        .sort((a, b) => {
          const recencyDifference = latestUserMessageTime(b) - latestUserMessageTime(a);
          return Number.isNaN(recencyDifference) || recencyDifference === 0
            ? a.order - b.order
            : recencyDifference;
        }),
    [features, projectId],
  );

  const selectedFeature = useMemo(
    () =>
      projectFeatures.find((feature) => feature.id === selectedFeatureId) ??
      projectFeatures[0] ??
      null,
    [projectFeatures, selectedFeatureId],
  );
  const featureId = selectedFeature?.id;
  const preferred = choice?.featureId === featureId ? choice?.agent : selectedFeature?.agent;
  const eligible = agents?.map((option) => option.agent);
  const agent =
    preferred && eligible?.includes(preferred)
      ? preferred
      : eligible?.includes("codex")
        ? "codex"
        : eligible?.[0];
  const agentNote = planningTierNote(agents?.find((option) => option.agent === agent));
  // A story is unlinked when it has no ticket, or (once the board has loaded)
  // its ticket was deleted; converting relinks both.
  const unlinked =
    selectedFeature?.stories.filter(
      (story) => !story.ticketId || (loaded && !failed && !board.has(story.ticketId)),
    ).length ?? 0;
  const convert = async () => {
    if (!featureId || converting) return;
    setConverting(true);
    try {
      await nodeBackend.convertFeatureStories(featureId);
      await Promise.all([loadTasks(projectId), loadFeatures(projectId)]);
    } catch (error) {
      toast.error("Could not convert stories", {
        description: error instanceof Error ? error.message : undefined,
      });
    } finally {
      setConverting(false);
    }
  };

  useLayoutEffect(() => {
    const list = featureTabsRef.current;
    if (!list) return;
    const revealSelectedTab = () =>
      list
        .querySelector('[role="tab"][aria-selected="true"]')
        ?.scrollIntoView({ block: "nearest", inline: "nearest" });
    revealSelectedTab();
    const resize = new ResizeObserver(revealSelectedTab);
    resize.observe(list);
    return () => resize.disconnect();
  }, [featureId, rightTab]);

  /**
   * The backend-owned planning exchanges for this project.
   *
   * Derived from the plans themselves — the record lives on the plan, so a
   * refetch triggered by any backend write is the whole rehydration path. There
   * is nothing here for an unmount to abandon.
   */
  const projectPlanning = useMemo(
    () =>
      projectFeatures
        .map((feature) => feature.planning)
        .filter((record): record is FeaturePlanningRecord => record !== undefined),
    [projectFeatures],
  );
  const runningPlanning =
    projectPlanning.find((record) => isActiveFeaturePlanningPhase(record.phase)) ?? null;
  const failedPlanning = projectPlanning.find((record) => record.phase === "failed") ?? null;
  // The feature and its refinements share one provider session.
  const hasBlockingConversation = runningPlanning !== null || failedPlanning !== null;
  // A send also waits for the agent list: sent without an agent, the backend
  // would choose one the user never saw. Refreshing does not need one.
  const sendBlocked = hasBlockingConversation || !agent;
  const hasRunningConversation = runningPlanning !== null;
  // Tool-mode planning turns carry a backend-projected delivery state. It is
  // strictly a projection: the renderer never polls, retries, or cancels a
  // submission, and it never sees receipts or diagnostics.
  const planningSubmissionLabel =
    runningPlanning?.resultTransport === "tool-v1" && runningPlanning.resultSubmission
      ? workflowResultSubmissionLabel(
          runningPlanning.resultSubmission,
          runningPlanning.kind === "story" ? "story-refinement" : "feature-plan-state",
        )
      : undefined;
  const failedFeature = failedPlanning
    ? projectFeatures.find((feature) => feature.id === failedPlanning.featureId)
    : undefined;
  const failedStory = failedPlanning?.storyId
    ? failedFeature?.stories.find((story) => story.id === failedPlanning.storyId)
    : undefined;
  const recoveryMessage = failedPlanning
    ? `${failedStory?.title || failedFeature?.title || "Feature conversation"}: ${
        failedPlanning.failure?.message || "Planning needs attention."
      }`
    : undefined;
  const featureDraft = selectedFeature
    ? (chatDrafts.get(featureChatDraftId(selectedFeature.id)) ?? "")
    : "";

  useEffect(() => {
    if (!selectedFeature) return;
    if (selectedFeatureId !== selectedFeature.id) {
      setSelectedFeatureId(selectedFeature.id);
    }
  }, [selectedFeature, selectedFeatureId]);

  // Keyed on the feature id alone on purpose: re-running when the story count
  // changes would yank the user out of the chat tab as stories arrive.
  /* oxlint-disable react-hooks/exhaustive-deps */
  useEffect(() => {
    setRightTab(selectedFeature?.stories.length ? "stories" : "chat");
    setOpenStoryTabs([]);
  }, [selectedFeature?.id]);
  /* oxlint-enable react-hooks/exhaustive-deps */

  useEffect(() => {
    if (!selectedFeature) {
      setOpenStoryTabs([]);
      if (rightTab.startsWith("story:")) setRightTab("chat");
      return;
    }

    const storyIds = new Set(selectedFeature.stories.map((story) => story.id));
    setOpenStoryTabs((tabs) => {
      const next = tabs.filter((storyId) => storyIds.has(storyId));
      return next.length === tabs.length ? tabs : next;
    });

    if (rightTab.startsWith("story:") && !storyIds.has(rightTab.slice("story:".length))) {
      setRightTab(selectedFeature.stories.length ? "stories" : "chat");
    } else if (rightTab === "stories" && selectedFeature.stories.length === 0) {
      setRightTab("chat");
    }
  }, [rightTab, selectedFeature]);

  const selectedStory = useMemo(() => {
    if (!selectedFeature || !rightTab.startsWith("story:")) return null;
    const storyId = rightTab.slice("story:".length);
    return selectedFeature.stories.find((story) => story.id === storyId) ?? null;
  }, [rightTab, selectedFeature]);

  const row = selectedStory?.ticketId ? board.get(selectedStory.ticketId) : undefined;
  const [detail, setDetail] = useState<{ row: KanbanTask; ticket: KanbanTask }>();
  useEffect(() => {
    if (!row?.bodyOmitted) return;
    let active = true;
    void nodeBackend
      .getKanbanTask(projectId, row.id)
      .then((ticket) => {
        if (active && ticket) setDetail({ row, ticket });
      })
      .catch(() => {
        if (active) toast.error("Could not refresh the full ticket");
      });
    return () => {
      active = false;
    };
  }, [nodeBackend, projectId, row]);
  /**
   * Hand a message to the backend planning supervisor.
   *
   * The renderer's whole job is now: clear the draft, ask, and let the record
   * come back through the plan snapshot. It creates no session, sends no
   * prompt, and waits for no reply — all of which used to die with this
   * component the moment the user clicked into an environment.
   */
  const sendFeatureMessage = useCallback(
    async (text: string) => {
      const feature = selectedFeature;
      const trimmed = text.trim();
      if (!feature || !trimmed || sendBlocked) return;
      const draftId = featureChatDraftId(feature.id);
      setChatDraft(draftId, "");
      const started = await startPlanning(feature.id, "feature", trimmed, undefined, agent);
      if (started) return;
      setChatDraft(draftId, text);
      toast.error("Feature planning failed to start", {
        description: "The backend refused the planning request.",
      });
    },
    [agent, sendBlocked, selectedFeature, setChatDraft, startPlanning],
  );

  const sendStoryMessage = useCallback(
    async (story: FeatureStoryCard, text: string) => {
      const feature = selectedFeature;
      const trimmed = text.trim();
      if (!feature || !trimmed || sendBlocked) return;
      const draftId = storyChatDraftId(feature.id, story.id);
      setChatDraft(draftId, "");
      const started = await startPlanning(feature.id, "story", trimmed, story.id, agent);
      if (started) return;
      setChatDraft(draftId, text);
      toast.error("Story refinement failed to start", {
        description: "The backend refused the planning request.",
      });
    },
    [agent, sendBlocked, selectedFeature, setChatDraft, startPlanning],
  );

  /**
   * Re-read the authoritative snapshot.
   *
   * There is nothing to reconcile client-side any more, so "refresh" is a
   * refetch. The backend is already advancing whatever is in flight.
   */
  const refreshFeatures = useCallback(async () => {
    const refreshed = await loadFeatures(projectId);
    if (!refreshed) {
      toast.error("Failed to refresh feature planning", {
        description: "The latest backend state could not be loaded.",
      });
    }
  }, [loadFeatures, projectId]);

  const retryFailedPlanning = useCallback(
    async (record: FeaturePlanningRecord) => {
      const retried = await retryPlanning(record.featureId);
      if (!retried) {
        toast.error("Feature planning retry failed", {
          description: "The backend refused the retry request.",
        });
      }
    },
    [retryPlanning],
  );

  const abandonFailedPlanning = useCallback(
    async (record: FeaturePlanningRecord) => {
      const cancelled = await cancelPlanning(record.featureId);
      if (!cancelled) {
        toast.error("Failed to stop feature planning", {
          description: "The backend did not cancel the planning request.",
        });
      }
    },
    [cancelPlanning],
  );

  const openStory = useCallback((storyId: string) => {
    setOpenStoryTabs((tabs) => (tabs.includes(storyId) ? tabs : [...tabs, storyId]));
    setRightTab(`story:${storyId}`);
  }, []);

  const closeStoryTab = useCallback(
    (storyId: string) => {
      setOpenStoryTabs((tabs) => tabs.filter((id) => id !== storyId));
      if (rightTab === `story:${storyId}`) {
        setRightTab("stories");
      }
    },
    [rightTab],
  );

  const handleCreateFeature = useCallback(async () => {
    const featureId = await createFeature(projectId);
    if (featureId) {
      setSelectedFeatureId(featureId);
      setRightTab("chat");
      setOpenStoryTabs([]);
    }
  }, [createFeature, projectId]);

  return (
    <div className="@container flex h-full min-h-0 flex-1 overflow-hidden">
      {buildId !== undefined && (
        <KanbanCardBuildLauncher
          projectId={projectId}
          taskId={buildId}
          onClose={() => setBuildId(null)}
        />
      )}
      <aside className="hidden w-56 shrink-0 flex-col border-r border-border bg-muted/15 @3xl:flex">
        <div className="flex h-14 items-center gap-2 border-b border-border px-4">
          <h3 className="text-sm font-semibold text-foreground">Features</h3>
          <Button
            variant="ghost"
            size="icon"
            className="ml-auto h-7 w-7"
            onClick={() => void handleCreateFeature()}
            title="New feature"
          >
            <Plus className="h-4 w-4" />
          </Button>
        </div>
        <ScrollArea className="min-h-0 flex-1">
          <div className="space-y-1 p-2">
            {projectFeatures.map((feature) => (
              <FeatureListItem
                key={feature.id}
                feature={feature}
                isSelected={feature.id === selectedFeature?.id}
                onSelect={() => {
                  setSelectedFeatureId(feature.id);
                  setRightTab(feature.stories.length ? "stories" : "chat");
                }}
              />
            ))}
            {projectFeatures.length === 0 && (
              <div className="px-3 py-8 text-center text-xs text-muted-foreground">
                {isLoading ? "Loading features..." : "Create a feature to start discovery."}
              </div>
            )}
          </div>
        </ScrollArea>
      </aside>

      <main className="flex h-full min-w-0 flex-1 flex-col overflow-hidden">
        <div className="flex shrink-0 items-center gap-3 px-5 pt-4 @3xl:hidden">
          <div className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-primary/15 text-blue-400">
            <Layers3 className="size-4" />
          </div>
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button
                variant="ghost"
                aria-label="Switch feature"
                className="min-w-0 px-0 text-base font-semibold tracking-tight text-foreground"
                disabled={!featureId}
              >
                <span className="truncate">{selectedFeature?.title || "Features"}</span>
                <ChevronDown className="size-4 text-muted-foreground" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="start" className="max-w-[min(20rem,80vw)]">
              <DropdownMenuRadioGroup value={featureId} onValueChange={setSelectedFeatureId}>
                {projectFeatures.map((feature) => (
                  <DropdownMenuRadioItem key={feature.id} value={feature.id}>
                    {feature.title || "New feature"}
                  </DropdownMenuRadioItem>
                ))}
              </DropdownMenuRadioGroup>
            </DropdownMenuContent>
          </DropdownMenu>
          <Button
            size="sm"
            variant="ghost"
            className="ml-auto gap-1 text-xs text-muted-foreground"
            onClick={() => void handleCreateFeature()}
          >
            <Plus className="size-3.5" />
            New
          </Button>
        </div>
        {!selectedFeature ? (
          <div className="flex h-full items-center justify-center text-sm text-muted-foreground">
            {isLoading ? "Loading features..." : "Select or create a feature."}
          </div>
        ) : (
          <Tabs
            value={rightTab}
            onValueChange={(value) => setRightTab(value as RightPaneTab)}
            className="h-full min-h-0 gap-0"
          >
            <div className="flex min-h-14 shrink-0 flex-wrap items-center gap-x-3 gap-y-1 border-b border-border px-4 py-1">
              <TabsList
                ref={featureTabsRef}
                variant="underline"
                aria-label="Feature views"
                className="min-w-[min(100%,12rem)] flex-1 overflow-x-auto"
              >
                <TabsTrigger value="chat" className={cn(COMPACT_TAB_TRIGGER_CLASS, "gap-1.5")}>
                  <MessageSquare className="h-3.5 w-3.5" />
                  Chat
                </TabsTrigger>
                <TabsTrigger
                  value="stories"
                  className={cn(COMPACT_TAB_TRIGGER_CLASS, "gap-1.5")}
                  disabled={selectedFeature.stories.length === 0}
                >
                  <Layers3 className="h-3.5 w-3.5" />
                  Stories
                </TabsTrigger>
                {openStoryTabs.map((storyId) => {
                  const saved = selectedFeature.stories.find(
                    (candidate) => candidate.id === storyId,
                  );
                  if (!saved) return null;
                  // The tab names the story as the board does now, like the list.
                  const story = ticketStory(
                    saved,
                    saved.ticketId ? board.get(saved.ticketId) : undefined,
                  );
                  return (
                    <div key={storyId} className="relative flex max-w-full shrink-0 items-center">
                      <TabsTrigger
                        value={`story:${storyId}`}
                        aria-label={story.title}
                        title={story.title}
                        className={cn(COMPACT_TAB_TRIGGER_CLASS, "min-w-0 flex-auto pr-7")}
                      >
                        <Sparkles className="h-3.5 w-3.5" />
                        <span className="truncate">{formatStoryTabTitle(story)}</span>
                      </TabsTrigger>
                      <button
                        type="button"
                        aria-label={`Close ${story.title}`}
                        className="focus-hairline absolute right-1 rounded-sm p-0.5 text-muted-foreground hover:bg-muted hover:text-foreground"
                        onClick={() => closeStoryTab(storyId)}
                      >
                        <X className="size-3" />
                      </button>
                    </div>
                  );
                })}
              </TabsList>
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button
                    size="sm"
                    variant="ghost"
                    aria-label="Planning agent"
                    title={agentNote}
                    className="gap-2 text-xs font-medium text-foreground/85"
                    disabled={!agents?.length || hasBlockingConversation}
                  >
                    {agent ? (
                      <AgentPlatformIcon platform={agent} accent className="size-4" />
                    ) : (
                      <Bot className="size-4" />
                    )}
                    <span>
                      {agent
                        ? AGENT_PLATFORM_LABELS[agent]
                        : agentsFailed
                          ? "Agents unavailable"
                          : agents
                            ? "No eligible agents"
                            : "Loading agents…"}
                    </span>
                    <ChevronDown className="size-3 text-muted-foreground" />
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end">
                  <DropdownMenuRadioGroup
                    value={agent}
                    onValueChange={(value) => {
                      if (isAgentPlatform(value))
                        setChoice({ featureId: selectedFeature.id, agent: value });
                    }}
                  >
                    {agents?.map((option) => {
                      const note = planningTierNote(option);
                      return (
                        <DropdownMenuRadioItem
                          key={option.agent}
                          value={option.agent}
                          className="items-start"
                        >
                          <AgentPlatformIcon
                            platform={option.agent}
                            accent
                            className="mt-0.5 size-4"
                          />
                          <span className="flex min-w-0 flex-col">
                            <span>{AGENT_PLATFORM_LABELS[option.agent]}</span>
                            {note && (
                              <span className="max-w-64 text-[11px] leading-4 text-muted-foreground">
                                {note}
                              </span>
                            )}
                          </span>
                        </DropdownMenuRadioItem>
                      );
                    })}
                  </DropdownMenuRadioGroup>
                </DropdownMenuContent>
              </DropdownMenu>
              {agentsFailed && (
                <span className="flex items-center gap-1 text-xs text-muted-foreground">
                  <span role="alert">Could not load planning agents.</span>
                  <Button
                    size="sm"
                    variant="ghost"
                    className="h-7 px-2 text-xs"
                    onClick={retryAgents}
                  >
                    Retry
                  </Button>
                </span>
              )}
              {row && <StoryBuildButton task={row} onBuild={setBuildId} />}
            </div>

            {unlinked > 0 && (
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border bg-primary/5 px-4 py-2 text-xs text-muted-foreground">
                <span>
                  {unlinked} saved {unlinked === 1 ? "story has" : "stories have"} no Kanban ticket.
                </span>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={converting || !!runningPlanning}
                  onClick={() => void convert()}
                >
                  Convert to tickets
                </Button>
              </div>
            )}
            <TabsContent value="chat" className={RIGHT_PANE_CONTENT_CLASS}>
              <FeatureChatPanel
                feature={selectedFeature}
                draft={featureDraft}
                setDraft={(value) => setChatDraft(featureChatDraftId(selectedFeature.id), value)}
                isRunning={hasRunningConversation}
                isBlocked={sendBlocked}
                isRefreshBlocked={hasBlockingConversation}
                submissionLabel={planningSubmissionLabel}
                recoveryMessage={recoveryMessage}
                onRetryRecovery={
                  failedPlanning ? () => retryFailedPlanning(failedPlanning) : undefined
                }
                onStopWaiting={
                  failedPlanning ? () => abandonFailedPlanning(failedPlanning) : undefined
                }
                onSend={sendFeatureMessage}
                onRefresh={refreshFeatures}
              />
            </TabsContent>

            <TabsContent value="stories" className={RIGHT_PANE_CONTENT_CLASS}>
              <FeatureStoriesPanel
                feature={selectedFeature}
                onOpenStory={openStory}
                board={board}
                loaded={loaded}
                failed={failed}
                onBuild={setBuildId}
              />
            </TabsContent>

            {selectedStory && (
              <TabsContent value={`story:${selectedStory.id}`} className={RIGHT_PANE_CONTENT_CLASS}>
                <StoryDetailPanel
                  story={ticketStory(
                    selectedStory,
                    detail && detail.row === row ? detail.ticket : row,
                  )}
                  artifactConversation={planningArtifactConversation(
                    selectedFeature,
                    selectedStory.id,
                  )}
                  draft={
                    chatDrafts.get(storyChatDraftId(selectedFeature.id, selectedStory.id)) ?? ""
                  }
                  setDraft={(value) =>
                    setChatDraft(storyChatDraftId(selectedFeature.id, selectedStory.id), value)
                  }
                  isRunning={hasRunningConversation}
                  isBlocked={sendBlocked}
                  isRefreshBlocked={hasBlockingConversation}
                  submissionLabel={planningSubmissionLabel}
                  recoveryMessage={recoveryMessage}
                  onRetryRecovery={
                    failedPlanning ? () => retryFailedPlanning(failedPlanning) : undefined
                  }
                  onStopWaiting={
                    failedPlanning ? () => abandonFailedPlanning(failedPlanning) : undefined
                  }
                  onSend={(text) => void sendStoryMessage(selectedStory, text)}
                  onRefresh={refreshFeatures}
                />
              </TabsContent>
            )}
          </Tabs>
        )}
      </main>
    </div>
  );
}

function FeatureChatPanel({
  feature,
  draft,
  setDraft,
  isRunning,
  isBlocked,
  isRefreshBlocked,
  submissionLabel,
  recoveryMessage,
  onRetryRecovery,
  onStopWaiting,
  onSend,
  onRefresh,
}: {
  feature: FeaturePlan;
  draft: string;
  setDraft: (value: string) => void;
  isRunning: boolean;
  isBlocked: boolean;
  isRefreshBlocked: boolean;
  submissionLabel?: string;
  recoveryMessage?: string;
  onRetryRecovery?: () => void;
  onStopWaiting?: () => void;
  onSend: (text: string) => void;
  onRefresh: () => void;
}) {
  return (
    <NativeStyleChatPanel
      messages={feature.messages}
      artifactConversation={planningArtifactConversation(feature)}
      stripState={stripFeaturePlannerStateBlocks}
      persistKey={`feature-chat-${feature.id}`}
      draft={draft}
      setDraft={setDraft}
      isRunning={isRunning}
      isBlocked={isBlocked}
      isRefreshBlocked={isRefreshBlocked}
      submissionLabel={submissionLabel}
      recoveryMessage={recoveryMessage}
      onRetryRecovery={onRetryRecovery}
      onStopWaiting={onStopWaiting}
      loadingText="Agent is working..."
      placeholder="Describe the feature or answer the agent..."
      onSend={onSend}
      onRefresh={onRefresh}
    />
  );
}

export function NativeStyleChatPanel({
  messages,
  artifactConversation = null,
  stripState,
  persistKey,
  draft,
  setDraft,
  isRunning,
  isBlocked = isRunning,
  isRefreshBlocked = isBlocked,
  submissionLabel,
  recoveryMessage,
  onRetryRecovery,
  onStopWaiting,
  loadingText,
  placeholder,
  onSend,
  onRefresh,
}: {
  messages: FeaturePlanMessage[];
  /**
   * The planning conversation this chat shows; its published artifacts are
   * merged in by publication time (planning messages are plain text, so no
   * publish call anchors them) and resolved in that conversation.
   */
  artifactConversation?: WorkflowTranscriptConversation | null;
  stripState: (content: string) => string;
  persistKey: string;
  draft: string;
  setDraft: (value: string) => void;
  isRunning: boolean;
  isBlocked?: boolean;
  /** Disables refresh; defaults to `isBlocked`. */
  isRefreshBlocked?: boolean;
  /** Backend-projected submission status, shown instead of the generic text. */
  submissionLabel?: string;
  recoveryMessage?: string;
  onRetryRecovery?: () => void;
  onStopWaiting?: () => void;
  loadingText: string;
  placeholder: string;
  onSend: (text: string) => void;
  onRefresh?: () => void;
}) {
  const catalog = useAgentModelCatalogStore((state) => state);
  const models = useMemo(
    () => [
      ...catalog.codexModels,
      ...catalog.claudeModels,
      ...[
        ...catalog.grokModels,
        ...catalog.piModels,
        ...catalog.cursorModels,
        ...catalog.antigravityModels,
      ].map(({ id, label }) => ({ id, name: label })),
    ],
    [catalog],
  );
  const resolveModelLabel = useCallback(
    (modelId: string) => resolveCatalogModelLabel(modelId, models),
    [models],
  );
  const chatMessages = useMemo(
    () =>
      messages
        .map((message) => toNativeChatMessage(message, stripState))
        .filter((message): message is NativeMessageType => message !== null),
    [messages, stripState],
  );
  const { scope: richTranscriptScope, messages: nativeMessages } = useWorkflowTranscriptArtifacts(
    artifactConversation,
    chatMessages,
    { canLoadEarlier: false },
  );
  const { isAtBottom, scrollToBottom, virtuosoRef, scrollProps } = useVirtuosoScrollState({
    isActive: true,
    persistKey,
    // The spec chat is a live conversation panel: it always opens on the
    // latest exchange.
    activation: "latest",
  });
  const dockRef = useRef<HTMLDivElement>(null);
  const [dockHeight, setDockHeight] = useState(0);

  useLayoutEffect(() => {
    const dock = dockRef.current;
    if (!dock) return;

    const measure = () => setDockHeight(dock.offsetHeight);
    measure();
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(measure);
    observer?.observe(dock);
    window.addEventListener("resize", measure);
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", measure);
    };
  }, []);

  const handleSend = useCallback(() => {
    const trimmed = draft.trim();
    if (!trimmed || isBlocked) return;
    onSend(draft);
  }, [draft, isBlocked, onSend]);

  return (
    <div className="@container relative flex h-full min-h-0 flex-1 flex-col overflow-hidden bg-background">
      <div className="flex min-h-0 flex-1 flex-col">
        <RichTranscriptScopeContext.Provider value={richTranscriptScope}>
          <VirtualizedMessageList
            messages={nativeMessages}
            computeItemKey={(_index, message) => message.id}
            resolvePreviousMessage={findPreviousNativeMessage}
            renderMessage={(_index, message, previousMessage) => (
              <NativeMessage
                message={message}
                previousMessage={previousMessage}
                assistantLabel="Planner"
                agentExpansionScope={persistKey}
                resolveModelLabel={resolveModelLabel}
              />
            )}
            footer={
              <>
                {isRunning && (
                  <div className="px-2 @sm:px-4 py-3">
                    <div className="mx-auto max-w-3xl min-w-0">
                      <div className="flex items-center gap-2 text-muted-foreground">
                        <Loader2 className="h-4 w-4 animate-spin" />
                        <span className="text-xs">{submissionLabel ?? loadingText}</span>
                      </div>
                    </div>
                  </div>
                )}
                {recoveryMessage && (
                  <div className="px-2 @sm:px-4 py-3">
                    <div
                      role="alert"
                      className="mx-auto max-w-3xl rounded-md border border-amber-500/30 bg-amber-500/10 p-3 text-xs text-amber-100"
                    >
                      <p>{recoveryMessage}</p>
                      <div className="mt-2 flex gap-2">
                        {onRetryRecovery && (
                          <Button
                            type="button"
                            size="sm"
                            variant="secondary"
                            onClick={onRetryRecovery}
                          >
                            Check again
                          </Button>
                        )}
                        {onStopWaiting && (
                          <Button type="button" size="sm" variant="ghost" onClick={onStopWaiting}>
                            Stop waiting
                          </Button>
                        )}
                      </div>
                    </div>
                  </div>
                )}
                {/* The dock's fade extends 2rem above its measured box. */}
                <div style={{ height: `calc(${dockHeight}px + 2rem)` }} aria-hidden="true" />
              </>
            }
            scrollProps={scrollProps}
            virtuosoRef={virtuosoRef}
          />
        </RichTranscriptScopeContext.Provider>
      </div>

      <NativeComposeDock
        rootRef={dockRef}
        centered={false}
        topAccessory={
          !isAtBottom ? (
            <button
              type="button"
              onClick={scrollToBottom}
              className="flex items-center gap-1.5 self-end rounded-full bg-zinc-800 px-3 py-1.5 text-xs text-zinc-300 shadow-sm transition-colors hover:bg-zinc-700"
              aria-label="Scroll to bottom of conversation"
            >
              <ArrowDown className="h-3.5 w-3.5" />
              <span>Scroll down</span>
            </button>
          ) : null
        }
      >
        <div
          className={cn(
            COMPOSE_COLUMN_CLASS_NAME,
            COMPOSE_FRAME_CLASS_NAME,
            "mb-4 mt-2 has-[>textarea:focus-visible]:focus-hairline-frame",
          )}
        >
          <Textarea
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
            placeholder={placeholder}
            rows={1}
            style={{ minHeight: COMPOSE_MIN_INPUT_HEIGHT, maxHeight: COMPOSE_MAX_INPUT_HEIGHT }}
            className="min-h-0 resize-none overflow-y-auto border-0 bg-transparent px-0 py-0 text-sm leading-5 shadow-none focus-visible:outline-none"
            onKeyDown={(event) => {
              if (event.key === "Enter" && !event.shiftKey) {
                event.preventDefault();
                handleSend();
              }
            }}
          />
          <div className="flex items-center gap-1 pt-1">
            {onRefresh ? (
              <button
                type="button"
                disabled={isRefreshBlocked}
                onClick={onRefresh}
                className="rounded p-1.5 text-muted-foreground transition-colors hover:bg-muted/50 hover:text-foreground disabled:cursor-not-allowed disabled:opacity-50"
                title="Refresh planning status"
              >
                <RefreshCw className="h-4 w-4" />
              </button>
            ) : null}
            <div className="flex-1" />
            <Button
              type="button"
              size="icon"
              className="h-8 w-8 rounded-full bg-muted text-foreground transition-colors hover:bg-muted/80"
              disabled={!draft.trim() || isBlocked}
              onClick={handleSend}
              title="Send message"
            >
              {isRunning ? (
                <Loader2 className="h-4 w-4 animate-spin" />
              ) : (
                <ArrowUp className="h-4 w-4" />
              )}
            </Button>
          </div>
        </div>
      </NativeComposeDock>
    </div>
  );
}

function ticketStory(story: FeatureStoryCard, task?: KanbanTask): FeatureStoryCard {
  if (!task) return story;
  return {
    ...story,
    title: task.title,
    description: task.bodyOmitted
      ? (task.sections.summary ?? task.sections.problem ?? task.sections.context ?? "")
      : task.description,
    acceptanceCriteria: task.sections?.acceptanceCriteria?.map((item) => item.text) ?? [],
  };
}

function StoryBuildButton({ task, onBuild }: { task: KanbanTask; onBuild: (id: string) => void }) {
  const pipeline = useTicketPipeline(task);
  const start = useKanbanStore((s) => s.buildStarts.get(task.id));
  const busy = start?.status === "starting" || isKanbanBuildRunning(pipeline?.phase);
  return (
    <Button
      size="sm"
      variant="outline"
      className="h-7 gap-1.5 rounded-md border-border bg-foreground/[0.035] px-2.5 text-xs font-medium shadow-none hover:border-primary/40 hover:bg-primary/15"
      aria-label={(busy ? "Building " : "Build ") + task.title}
      disabled={busy}
      onClick={() => onBuild(task.id)}
    >
      {busy ? <Loader2 className="animate-spin" /> : <Play className="size-3 fill-current" />}
      {busy ? "Building" : "Build"}
    </Button>
  );
}

function FeatureStoriesPanel({
  feature,
  onOpenStory,
  board,
  loaded,
  failed,
  onBuild,
}: {
  feature: FeaturePlan;
  onOpenStory: (storyId: string) => void;
  board: Map<string, KanbanTask>;
  loaded: boolean;
  failed: boolean;
  onBuild: (id: string) => void;
}) {
  const done = feature.stories.filter(
    (story) => story.ticketId && board.get(story.ticketId)?.status === "done",
  ).length;
  return (
    <ScrollArea className="h-full min-h-0 flex-1">
      <div className="mx-auto max-w-[960px] px-5 pb-8 pt-5 @3xl:px-8 @3xl:pt-7">
        <header className="mb-6">
          <div className="hidden items-center gap-3 @3xl:flex">
            <div className="flex size-9 shrink-0 items-center justify-center rounded-xl bg-primary/15 text-blue-400">
              <Layers3 className="size-[19px]" />
            </div>
            <h2 className="text-xl font-semibold tracking-tight">
              {feature.title || "New feature"}
            </h2>
          </div>
          {feature.summary && (
            <p className="line-clamp-3 max-w-2xl text-[13px] leading-5 text-muted-foreground @3xl:mt-3">
              {feature.summary}
            </p>
          )}
          <div className="mt-5 flex items-center gap-3">
            <div className="flex flex-1 gap-1" aria-hidden="true">
              {feature.stories.map((story) => {
                const status = story.ticketId ? board.get(story.ticketId)?.status : undefined;
                return (
                  <div
                    key={story.id}
                    className={cn(
                      "h-1 flex-1 rounded-full",
                      status === "done"
                        ? "bg-emerald-400"
                        : status === "review"
                          ? "bg-violet-400"
                          : status === "in-progress"
                            ? "bg-blue-400"
                            : "bg-foreground/10",
                    )}
                  />
                );
              })}
            </div>
            <span className="text-xs tabular-nums text-muted-foreground">
              {done} of {feature.stories.length} done
            </span>
          </div>
        </header>
        {failed && <p role="alert">Could not refresh Kanban. Ticket details may be out of date.</p>}
        <div className="mb-2 flex items-center gap-2 text-xs font-medium text-muted-foreground">
          <span>Stories</span>
          <span className="rounded-md bg-foreground/[0.06] px-1.5 py-0.5 text-[11px] tabular-nums">
            {feature.stories.length}
          </span>
        </div>
        <div className="divide-y divide-border/70">
          {feature.stories.map((saved) => {
            const task = saved.ticketId ? board.get(saved.ticketId) : undefined;
            const story = ticketStory(saved, task);
            const status = task?.status;
            const Icon =
              status === "done"
                ? CircleCheck
                : status === "in-progress"
                  ? CircleDot
                  : status === "review"
                    ? Eye
                    : CircleDashed;
            const color =
              status === "done"
                ? "text-emerald-400"
                : status === "in-progress"
                  ? "text-blue-400"
                  : status === "review"
                    ? "text-violet-400"
                    : "text-muted-foreground";
            return (
              <article
                key={story.id}
                className="group relative flex items-center gap-2 py-4 @3xl:gap-4 before:pointer-events-none before:absolute before:-inset-x-3 before:inset-y-1 before:rounded-lg hover:before:bg-foreground/[0.03]"
              >
                <div className="relative flex min-w-0 flex-1 items-start gap-3">
                  <Icon className={cn("mt-0.5 size-4 shrink-0", color)} />
                  <div className="min-w-0 flex-1">
                    <button
                      type="button"
                      onClick={() => onOpenStory(story.id)}
                      className="block w-full text-left outline-offset-2"
                      title="Open story and refine"
                    >
                      <h4 className="text-sm font-medium leading-5 text-foreground">
                        {story.title}
                      </h4>
                      {story.description && (
                        <p className="mt-1 line-clamp-2 text-xs leading-[18px] text-muted-foreground @3xl:text-[13px]">
                          {story.description}
                        </p>
                      )}
                      <span className="sr-only">
                        {story.acceptanceCriteria.length} acceptance criteria
                      </span>
                    </button>
                    <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-muted-foreground">
                      <span className={cn("font-medium", color)}>
                        {status
                          ? {
                              backlog: "Backlog",
                              "in-progress": "In progress",
                              review: "In review",
                              done: "Done",
                            }[status]
                          : saved.ticketId
                            ? loaded
                              ? "Ticket unavailable"
                              : "Loading…"
                            : "Draft"}
                      </span>
                      <span aria-hidden="true" className="flex items-center gap-1">
                        <ListChecks className="size-3.5" />
                        {story.acceptanceCriteria.length} criteria
                      </span>
                      {task && (
                        <button
                          type="button"
                          className="flex items-center gap-1 transition-colors hover:text-foreground"
                          onClick={() => onOpenStory(story.id)}
                        >
                          <MessageSquare className="size-3" />
                          Refine
                        </button>
                      )}
                    </div>
                  </div>
                </div>
                {task && <StoryBuildButton task={task} onBuild={onBuild} />}
              </article>
            );
          })}
        </div>
      </div>
    </ScrollArea>
  );
}

function StoryDetailPanel({
  story,
  artifactConversation,
  draft,
  setDraft,
  isRunning,
  isBlocked,
  isRefreshBlocked,
  submissionLabel,
  recoveryMessage,
  onRetryRecovery,
  onStopWaiting,
  onSend,
  onRefresh,
}: {
  story: FeatureStoryCard;
  artifactConversation: WorkflowTranscriptConversation | null;
  draft: string;
  setDraft: (value: string) => void;
  isRunning: boolean;
  isBlocked: boolean;
  isRefreshBlocked: boolean;
  submissionLabel?: string;
  recoveryMessage?: string;
  onRetryRecovery?: () => void;
  onStopWaiting?: () => void;
  onSend: (text: string) => void;
  onRefresh: () => void;
}) {
  return (
    <div className="grid h-full min-h-0 grid-rows-[minmax(0,35%)_1fr] @4xl:grid-cols-[minmax(240px,32%)_1fr] @4xl:grid-rows-1">
      <aside className="min-h-0 overflow-y-auto border-r border-border p-5">
        <h3 className="text-base font-semibold text-foreground">{story.title}</h3>
        <p className="mt-3 text-sm leading-relaxed text-muted-foreground">{story.description}</p>
        <Separator className="my-5" />
        <h4 className="text-sm font-medium text-foreground">Acceptance criteria</h4>
        <ul className="mt-3 space-y-2">
          {story.acceptanceCriteria.map((criterion, index) => (
            <li key={`${criterion}-${index}`} className="flex gap-2 text-sm text-muted-foreground">
              <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground" />
              <span>{criterion}</span>
            </li>
          ))}
        </ul>
      </aside>
      <div className="flex min-h-0 flex-col">
        <div className="flex items-center gap-2 border-b border-border px-5 py-3">
          <Bot className="h-4 w-4 text-muted-foreground" />
          <span className="text-sm font-medium text-foreground">Refine story</span>
        </div>
        <NativeStyleChatPanel
          messages={story.messages}
          artifactConversation={artifactConversation}
          stripState={stripStoryRefinementStateBlocks}
          persistKey={`feature-story-${story.id}`}
          draft={draft}
          setDraft={setDraft}
          isRunning={isRunning}
          isBlocked={isBlocked}
          isRefreshBlocked={isRefreshBlocked}
          submissionLabel={submissionLabel}
          recoveryMessage={recoveryMessage}
          onRetryRecovery={onRetryRecovery}
          onStopWaiting={onStopWaiting}
          loadingText="Agent is refining..."
          placeholder="Refine the story, description, or acceptance criteria..."
          onSend={onSend}
          onRefresh={onRefresh}
        />
      </div>
    </div>
  );
}
