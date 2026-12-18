import { defineScopedSlot } from "@/lib/node-scope-slots";
import type { NodeScope } from "@/lib/node-scope/node-scope";
import { resolveAgentModeSettings } from "@/lib/build-pipeline-agent";
import { agentSettingsTiers } from "@/lib/agent-settings";
import { useFederationScope, usePortalNode } from "@/components/federation/FederationProvider";
import { useRemoteMachineView } from "@/components/federation/useMachineViews";
import {
  resolveAgentPlatformSettings,
  effectiveClaudeNativeBackend,
  isTmuxModeEnabled,
  resolveDefaultAgent,
  type AgentSettingsTiers,
} from "@orkestrator/protocol/agent-settings";
import {
  MAX_INITIAL_PROMPT_ATTACHMENT_STORAGE_BYTES,
  serializedInitialPromptAttachmentBytes,
} from "@orkestrator/protocol/initial-prompt-attachments";
import { useState, useCallback, useRef, useEffect, useEffectEvent, useMemo } from "react";
import { useDelayedFlag } from "@/hooks/useDelayedFlag";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Checkbox } from "@/components/ui/checkbox";
import { Label } from "@/components/ui/label";
import { MODAL_MODEL_PICKER_TRIGGER_CLASS_NAME } from "@/components/ui/modal-theme";
import { SEGMENT_SELECTED_CLASS_NAME } from "@/components/ui/segmented-selector";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  Bot,
  ChevronDown,
  Container,
  FolderOpen,
  Globe,
  Laptop,
  Loader2,
  MessageSquareText,
  Network,
  Package,
  Plus,
  Shield,
  Trash2,
  TriangleAlert,
  X,
} from "lucide-react";
import { AgentModelPicker } from "@/components/chat/AgentModelPicker";
import { useAgentModelFavorites } from "@/hooks/useAgentModelFavorites";
import { cn } from "@/lib/utils";
import { readImage } from "@/lib/native/clipboard";
import {
  encodeCanvasAsPngWithinSize,
  MAX_IMAGE_DIMENSION,
  resizeCanvasIfNeeded,
  resizeCanvasToMaxDimension,
} from "@/lib/canvas-utils";
import { createUuid } from "@/lib/uuid";
import { usePickHostPath } from "@/lib/host-path-picker";
import { getPastedImageBlob } from "@/lib/clipboard-event";
import { toast } from "sonner";
import type {
  AgentStyle,
  ClaudeMode,
  CodexMode,
  EnvironmentType,
  NetworkAccessMode,
  OpenCodeMode,
  PortMapping,
  PortProtocol,
} from "@/types";
import type { AgentType } from "@/stores";
import { useConfigStore } from "@/stores";
import type { InitialPromptImageAttachment } from "@/lib/initial-prompt-attachments";
import { InitialPromptAttachmentPreviews } from "./InitialPromptAttachmentPreviews";
import { buildReviewModelCatalog, includeMissingOpenCodeModels } from "@/lib/review-launch-options";
import {
  defaultFastModeFor,
  effortLabel,
  modelsForAgent,
  platformOwnsSpeed,
  toPickerModel,
} from "@/lib/agent-launch";
import { resolveCreateEnvironmentAgentDefaults } from "@/lib/create-environment-agent-defaults";
import { FeatureBuildFields } from "./FeatureBuildFields";
import {
  DEFAULT_DELIVERY_POLICY,
  type DeliveryPolicy,
} from "@orkestrator/protocol/ticket-sections";
import {
  defaultFeatureBuildModels,
  featureBuildIdentity,
  buildIntentInteractionMode,
  rememberedBuildIntent,
  featureBuildRequest,
  type BuildIntent,
  type FeatureBuildModelState,
  type FeatureBuildStepSelection,
  resolveFeatureBuildStep,
} from "@/lib/feature-build-launch";
import { isPipelineQualifiedAgent } from "@orkestrator/protocol/build-pipeline";
import { buildPipelineLauncherDefaults } from "@/lib/build-launch-options";
import type { CreateFeatureBuildInput } from "@orkestrator/protocol/feature-build";
import type { EnvironmentInteractionMode } from "@orkestrator/protocol/environment-interaction";
import type { CachedOpenCodeModel } from "@/lib/backend";
import { useDockerNotReadyState } from "@/contexts/DockerAvailabilityContext";
import {
  useStartupActionsAllowed,
  warnStartupActionsBlocked,
} from "@/contexts/StartupStatusContext";
import { dockerReadinessHint, warnDockerNotReady } from "@/lib/docker-readiness";
import {
  AGENT_PLATFORM_LABELS,
  firstEnabledAgentPlatform,
  type AgentPlatform,
} from "@orkestrator/protocol/agent-platforms";
import type { AgentModel } from "@orkestrator/protocol/native-agent";
import {
  normalizeOpenCodeModelProviders,
  openCodeModelDisplayLabel,
  openCodeModelProviderId,
} from "@orkestrator/protocol/native-agent";
import { syncCachedAcpModels, useAgentModelCatalogStore } from "@/stores/agentModelCatalogStore";
import { hydrateAgentModelCatalogCache } from "@/lib/agent-model-catalog-cache";
import {
  MODEL_CATALOG_REFRESHED_EVENT,
  modelCatalogRefreshTargetsScope,
} from "@/components/settings/agent/refresh-model-catalog";
import { useAgentAccountsChanged } from "@/hooks/useAgentAccountsChanged";
import { useScopesWithCommandFallback } from "@/lib/node-scope/providers";
import { createLogger, formatLogError } from "@/lib/logger";
import {
  isBackgroundCreate,
  type BackgroundCreate,
  type CreateEnvironmentDraft,
  type SubmittedEnvironmentDraft,
} from "./create-environment-background";
import {
  noteEnvironmentCreateDialogOpen,
  takeFailedEnvironmentCreate,
} from "@/stores/environmentCreateStore";
import { useScopeBackend } from "@/hooks/useScopeBackend";
import { launchBaseForCreate, type EnvironmentLaunchBase } from "@/lib/launch-base";
import { LaunchBaseRow } from "./LaunchBaseRow";
import { CreateEnvironmentMachinePicker } from "./CreateEnvironmentMachinePicker";
import type { CreateEnvironmentMachine } from "./create-environment-machines";
import { useLaunchBase } from "./useLaunchBase";
import { useProjectSetupRequirements } from "@/hooks/useBuildLaunchOptions";
import { aptPackagesNotice } from "@/lib/apt-packages-notice";

const log = createLogger("web.environment");

// Stable empty array reference to prevent infinite re-renders when no default port mappings are provided
const EMPTY_PORT_MAPPINGS: PortMapping[] = [];
const NO_OPENCODE_MODELS: CachedOpenCodeModel[] = [];
function normalizeCachedOpenCodeModels(value: unknown): CachedOpenCodeModel[] | null {
  if (!Array.isArray(value)) return null;
  return value.filter((candidate): candidate is CachedOpenCodeModel => {
    if (typeof candidate !== "object" || candidate === null) return false;
    const record = candidate as Record<string, unknown>;
    return (
      typeof record.id === "string" &&
      record.id.trim().length > 0 &&
      typeof record.name === "string" &&
      record.name.trim().length > 0 &&
      typeof record.provider === "string" &&
      record.provider.trim().length > 0 &&
      (record.variants === undefined ||
        (Array.isArray(record.variants) &&
          record.variants.every(
            (variant) => typeof variant === "string" && variant.trim().length > 0,
          )))
    );
  });
}

/**
 * The effective agent defaults for a new environment in this repository.
 *
 * Every mode comes from that platform's own column now. The previous version
 * read the repository's single `agentStyle` for every platform, which meant
 * choosing "Native" for Claude silently moved the other agents too.
 */
export function resolveAgentDefaults(tiers: AgentSettingsTiers) {
  return {
    defaultAgent: resolveDefaultAgent(tiers),
    claudeMode: resolveAgentPlatformSettings(tiers, "claude").mode,
    opencodeMode: resolveAgentPlatformSettings(tiers, "opencode").mode,
    codexMode: resolveAgentPlatformSettings(tiers, "codex").mode,
    grokMode: resolveAgentPlatformSettings(tiers, "grok").mode,
    piMode: resolveAgentPlatformSettings(tiers, "pi").mode,
  } as const;
}

const MOBILE_TAB_TRIGGER_CLASSES = "h-11 min-w-0 flex-col gap-0.5 px-1 text-[11px]";
const MOBILE_TAB_CONTENT_CLASSES =
  "create-environment-mobile-tab-panel mt-0 data-[state=inactive]:hidden";
const MAX_IMAGE_SIZE = 8 * 1024 * 1024;
const MAX_RGBA_SIZE = 32 * 1024 * 1024;
const MAX_INITIAL_PROMPT_ATTACHMENTS = 20;
/** How long a machine switch takes before the create button says what it waits for. */
const CONNECTING_LABEL_DELAY_MS = 400;
/** The Build section's choice when the dialog opens: a prompt environment run as a task. */
const DEFAULT_PROMPT_INTENT: BuildIntent = "task";

export function getEncodedImageSizeError(base64Length: number): string | null {
  const estimatedSize = (base64Length * 3) / 4;
  if (estimatedSize <= MAX_IMAGE_SIZE) return null;
  return `Image is ${(estimatedSize / 1024 / 1024).toFixed(1)}MB. Maximum is 8MB.`;
}

type MobileSection = "prompt" | "environment" | "agent" | "access" | "ports";
type MobileTabTransitionDirection = "forward" | "backward";
type AttachmentOperation = { id: number; generation: number };

const MOBILE_SECTION_ORDER: MobileSection[] = ["prompt", "environment", "agent", "access", "ports"];

function generateImageFilename(): string {
  const timestamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
  const random = Math.random().toString(36).substring(2, 8);
  return `initial-prompt-${timestamp}-${random}.png`;
}

export function pngFilenameForDroppedImage(filename: string): string {
  const dot = filename.lastIndexOf(".");
  const stem = dot > 0 ? filename.slice(0, dot) : filename;
  return `${stem || "attachment"}.png`;
}

function bytesToBase64(bytes: Uint8Array): string {
  const chunkSize = 32 * 1024;
  let binary = "";
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + chunkSize));
  }
  return btoa(binary);
}

export interface ClaudeOptions {
  environmentType: EnvironmentType;
  environmentName: string;
  /** A folder the user picked for a local worktree; absent uses the default location. */
  worktreeBaseDir?: string;
  /**
   * The exact commit a local worktree starts from, resolved while the dialog
   * was open (`lib/launch-base.ts`). Absent lets the start resolve the base.
   */
  launchBase?: EnvironmentLaunchBase;
  launchAgent: boolean;
  agentType: AgentType;
  claudeMode: ClaudeMode;
  opencodeMode: OpenCodeMode;
  codexMode: CodexMode;
  grokMode?: AgentStyle;
  piMode?: AgentStyle;
  /**
   * One-shot model for the launched agent tab. `undefined` means "no explicit
   * choice" — the agent surface falls back to the user's configured defaults.
   */
  model?: string;
  reasoningEffort?: string;
  fastMode?: boolean;
  initialPrompt: string;
  initialPromptAttachments: InitialPromptImageAttachment[];
  /**
   * Whether the prompt environment's agent may ask the user questions: a
   * `task` runs the opening prompt unattended and then waits, `interactive`
   * may ask from the start. Durable on the environment.
   */
  interactionMode?: EnvironmentInteractionMode;
  networkAccessMode: NetworkAccessMode;
  portMappings: PortMapping[];
}

function mapFeatureModels(
  models: FeatureBuildModelState,
  map: (selection: FeatureBuildStepSelection) => FeatureBuildStepSelection,
): FeatureBuildModelState {
  return {
    build: map(models.build),
    reviewers: models.reviewers.map((reviewer) => {
      const selection = map(reviewer);
      return selection === reviewer ? reviewer : { key: reviewer.key, ...selection };
    }),
    reviewPreparation: map(models.reviewPreparation),
    address: map(models.address),
    verify: map(models.verify),
    pr: map(models.pr),
    resolve: map(models.resolve),
  };
}

interface CreateEnvironmentDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /**
   * Return false when creation has been deferred or cancelled by a preflight.
   * A `BackgroundCreate` closes the form at once while the create runs
   * (ui-performance 2006, FB-6). Any other result completes the submission.
   */
  onCreate: (options: ClaudeOptions) => Promise<void | boolean | BackgroundCreate>;
  isLoading?: boolean;
  /** Names the step in progress on the busy submit button. */
  loadingLabel?: string;
  /** Project ID for persisting draft prompt text */
  projectId?: string | null;
  /** Project name displayed in the dialog title */
  projectName?: string;
  /** Default port mappings from repository settings */
  defaultPortMappings?: PortMapping[];
  /** Whether this project has a host checkout that can own local worktrees. */
  localEnvironmentAvailable?: boolean;
  /**
   * Starts a feature build: one backend request that creates the Kanban ticket,
   * the environment and the pipeline. Absent when the caller cannot build.
   *
   * Return false when creation has been deferred or cancelled by a preflight,
   * matching {@link onCreate}.
   */
  onCreateFeatureBuild?: (input: CreateFeatureBuildInput) => Promise<void | boolean>;
  /**
   * The machines the environment can be created on, the one the dialog opened
   * on (`current`) included (`useCreateEnvironmentMachines`). The header's
   * machine dropdown lists them while several machines are in view.
   */
  machines?: readonly CreateEnvironmentMachine[];
  /** The machine the dropdown shows; the dialog's own by default. */
  selectedMachineKey?: string | null;
  /** The picked machine while it is made ready; nothing can be created until it is. */
  switchingTo?: string | null;
  /** Changes the machine the form creates on, through the node scope around it. */
  onSelectMachine?: (machine: CreateEnvironmentMachine) => void;
  /**
   * Where the prompt draft and the opening Build choice are kept: the machine
   * and project the dialog opened on, whichever machine it creates on since.
   */
  draftScope?: NodeScope;
  draftProjectId?: string | null;
}

/** The choices a machine switch carries: kept until the user makes them again. */
interface CarriedAgent {
  type: AgentType;
  model: string;
  reasoningEffort: string;
  fastMode: boolean | undefined;
}

// Drafts are per project within a node scope, independent of transient open requests.
const environmentDrafts = defineScopedSlot(
  "create-environment-drafts",
  () => new Map<string, { prompt: string }>(),
);

const pendingBuildIntents = defineScopedSlot(
  "create-environment-build-intents",
  () => new Map<string, { intent: BuildIntent; saved: Promise<void> }>(),
);

/**
 * Whether a node summary describes a portable worker. A summary without a
 * view (a node still loading, or a partial test fixture) is not one.
 */
export function isPortableWorkerNode(
  node: { view?: { portableWorker?: boolean } | null } | null | undefined,
): boolean {
  return node?.view?.portableWorker === true;
}

export function CreateEnvironmentDialog({
  open,
  onOpenChange,
  onCreate,
  onCreateFeatureBuild,
  isLoading = false,
  loadingLabel,
  projectId,
  projectName,
  defaultPortMappings = EMPTY_PORT_MAPPINGS,
  localEnvironmentAvailable = true,
  machines,
  selectedMachineKey,
  switchingTo = null,
  onSelectMachine,
  draftScope,
  draftProjectId,
}: CreateEnvironmentDialogProps) {
  const nodeBackend = useScopeBackend();
  // Browses the host of the node this component renders in.
  const pickHostPath = usePickHostPath();
  const federation = useFederationScope();
  // The machine the environment is created on: this node scope's. Picking
  // another machine changes the scope around the open form. A caller outside
  // every node's provider gets the command scope, as for `useScopeBackend`.
  const dialogScope = useScopesWithCommandFallback().scope;
  const draftKey = draftProjectId === undefined ? projectId : draftProjectId;
  const ownerScope = draftScope ?? dialogScope;
  const drafts = useMemo(() => environmentDrafts(ownerScope), [ownerScope]);
  const buildIntentSaves = pendingBuildIntents(dialogScope);
  const configStore = dialogScope.store(useConfigStore.def);
  const remoteMachine = useRemoteMachineView(
    dialogScope.role === "command" ? null : dialogScope.nodeId,
  );
  const targetNode = usePortalNode(dialogScope.nodeId);
  const portable = isPortableWorkerNode(targetNode);
  const targetMachine = dialogScope.role === "command" ? federation.boundMachine : remoteMachine;
  const dockerState = useDockerNotReadyState();
  const dockerAvailable = dockerState === null;
  const dockerHint = dockerReadinessHint(dockerState, "Start Docker to use container environments");
  const startupActionsAllowed = useStartupActionsAllowed();
  const config = useConfigStore((state) => state.config);
  const repoConfig = projectId ? config.repositories[projectId] : undefined;

  const enabledAgentPlatforms = useMemo(
    () =>
      (config.global.enabledAgentPlatforms ?? ["claude", "codex", "opencode"]) as AgentPlatform[],
    [config.global.enabledAgentPlatforms],
  );
  const agentTiers = useMemo(
    () => agentSettingsTiers(config, projectId ?? undefined),
    [config, projectId],
  );
  // Resolve effective defaults: project-level overrides > app-level
  const resolved = resolveAgentDefaults(agentTiers);
  const configDefaultAgent = firstEnabledAgentPlatform(
    enabledAgentPlatforms,
    resolved.defaultAgent as AgentType,
  );
  const configClaudeMode = resolved.claudeMode as ClaudeMode;
  const configOpencodeMode = resolved.opencodeMode as OpenCodeMode;
  const configCodexMode = resolved.codexMode as CodexMode;
  const configGrokMode = resolved.grokMode;
  const configPiMode = resolved.piMode;
  const configEnvironmentType: EnvironmentType = repoConfig?.lastEnvironmentType ?? "containerized";
  const effectiveDefaultEnvironmentType: EnvironmentType =
    dockerState === "unavailable" &&
    localEnvironmentAvailable &&
    configEnvironmentType === "containerized"
      ? "local"
      : !localEnvironmentAvailable && configEnvironmentType === "local" && dockerAvailable
        ? "containerized"
        : configEnvironmentType;
  // The node whose catalogue this dialog reads and seeds (plan item 3003).
  const catalogScope = dialogScope;
  const claudeModels = useAgentModelCatalogStore((state) => state.claudeModels);
  const codexModels = useAgentModelCatalogStore((state) => state.codexModels);
  const cursorModels = useAgentModelCatalogStore((state) => state.cursorModels);
  const grokModels = useAgentModelCatalogStore((state) => state.grokModels);
  const piModels = useAgentModelCatalogStore((state) => state.piModels);
  const antigravityModels = useAgentModelCatalogStore((state) => state.antigravityModels);
  const piCatalogSeedAttemptedRef = useRef<NodeScope | null>(null);
  const [catalogRefreshRevision, setCatalogRefreshRevision] = useState(0);
  useEffect(() => {
    if (!open) return;
    const refresh = (event: Event) => {
      if (modelCatalogRefreshTargetsScope(event, catalogScope)) {
        setCatalogRefreshRevision((revision) => revision + 1);
      }
    };
    window.addEventListener(MODEL_CATALOG_REFRESHED_EVENT, refresh);
    return () => window.removeEventListener(MODEL_CATALOG_REFRESHED_EVENT, refresh);
  }, [catalogScope, open]);
  // Load the target node's saved catalogue on open and after Settings refreshes it.
  const hydrateCatalog = useCallback(() => {
    void hydrateAgentModelCatalogCache({ scope: catalogScope }).catch((error: unknown) => {
      log.debug("models.hydrate-failed", { error: formatLogError(error) });
    });
  }, [catalogScope]);
  useEffect(() => {
    if (open) hydrateCatalog();
  }, [catalogRefreshRevision, hydrateCatalog, open]);
  useAgentAccountsChanged(open ? "codex" : null, hydrateCatalog, catalogScope);
  // Kept with the machine and project it was read for: another's is never shown.
  const [openCodeCache, setOpenCodeCache] = useState<{
    scope: NodeScope;
    projectId: string;
    models: CachedOpenCodeModel[];
  } | null>(null);
  const cachedOpenCodeModels =
    openCodeCache?.scope === catalogScope && openCodeCache.projectId === projectId?.trim()
      ? openCodeCache.models
      : NO_OPENCODE_MODELS;
  useEffect(() => {
    if (!open) {
      piCatalogSeedAttemptedRef.current = null;
      return;
    }
    if (
      !enabledAgentPlatforms.includes("pi") ||
      piModels.length > 0 ||
      piCatalogSeedAttemptedRef.current === catalogScope
    ) {
      return;
    }
    piCatalogSeedAttemptedRef.current = catalogScope;
    void nodeBackend
      .ensureHostPiModelCatalog()
      .then((models) => {
        if (Array.isArray(models) && models.length > 0) syncCachedAcpModels(catalogScope, models);
      })
      .catch((error) => {
        log.warn("models.pi-seed-failed", { error: formatLogError(error) });
      });
  }, [catalogScope, enabledAgentPlatforms, open, piModels.length, nodeBackend]);
  const {
    favorites: favoriteModels,
    toggleFavorite: toggleFavoriteModel,
    reorderFavorites,
  } = useAgentModelFavorites();
  const { resolvedModelsByPlatform, resolvedEffortsByPlatform, resolvedFastModesByPlatform } =
    useMemo(() => {
      const models: Partial<Record<AgentPlatform, string>> = {};
      const efforts: Partial<Record<AgentPlatform, string>> = {};
      const fastModes: Partial<Record<AgentPlatform, boolean>> = {};
      for (const platform of enabledAgentPlatforms) {
        const resolved = resolveAgentPlatformSettings(agentTiers, platform);
        if (resolved.model) models[platform] = resolved.model;
        if (resolved.reasoningEffort) efforts[platform] = resolved.reasoningEffort;
        if (typeof resolved.fastMode === "boolean") fastModes[platform] = resolved.fastMode;
      }
      return {
        resolvedModelsByPlatform: models,
        resolvedEffortsByPlatform: efforts,
        resolvedFastModesByPlatform: fastModes,
      };
    }, [agentTiers, enabledAgentPlatforms]);
  const openCodeDefaults = resolveAgentPlatformSettings(agentTiers, "opencode");
  const configuredOpenCodeModel = openCodeDefaults.model;
  const configuredOpenCodeEffort = openCodeDefaults.reasoningEffort;
  /**
   * `buildReviewModelCatalog` synthesises a single `{ id: "default" }` OpenCode
   * entry; only the project's durable OpenCode cache supplies concrete models.
   * That id is a UI placeholder, not a model any OpenCode server knows, so
   * submitting it would
   * pin a bogus one-shot model — and because a pending launch option is treated
   * as authoritative downstream, it would also suppress the user's own saved
   * OpenCode model preferences. Claude's `"default"` is a real catalog id and
   * must keep flowing through untouched.
   */
  const hasAvailableOpenCodeModels = cachedOpenCodeModels.length > 0;
  const modelCatalog = useMemo(() => {
    const baseCatalog = buildReviewModelCatalog({
      claudeModels,
      codexModels,
      cursorModels,
      grokModels,
      piModels,
      antigravityModels,
    });
    const catalog =
      cachedOpenCodeModels.length > 0
        ? {
            ...baseCatalog,
            opencode: cachedOpenCodeModels.map((candidate) => ({
              id: candidate.id,
              name: openCodeModelDisplayLabel(candidate.id, candidate.name),
              providerLabel: candidate.provider,
              description: candidate.provider,
              reasoningEfforts: [...(candidate.variants ?? [])],
              ...(candidate.connected === false ? { connected: false } : {}),
            })),
          }
        : baseCatalog;
    const withConfigured = (() => {
      if (!configuredOpenCodeModel) return catalog;
      const configuredModel = catalog.opencode.find(
        (candidate) => candidate.id === configuredOpenCodeModel,
      );
      if (configuredModel) {
        if (
          !configuredOpenCodeEffort ||
          configuredModel.reasoningEfforts?.includes(configuredOpenCodeEffort)
        ) {
          return catalog;
        }
        return {
          ...catalog,
          opencode: catalog.opencode.map((candidate) =>
            candidate.id === configuredOpenCodeModel
              ? {
                  ...candidate,
                  reasoningEfforts: [
                    ...(candidate.reasoningEfforts ?? []),
                    configuredOpenCodeEffort,
                  ],
                }
              : candidate,
          ),
        };
      }
      return {
        ...catalog,
        opencode: [
          {
            id: configuredOpenCodeModel,
            name: openCodeModelDisplayLabel(configuredOpenCodeModel),
            providerLabel: openCodeModelProviderId(configuredOpenCodeModel) || "Configured default",
            description: "Configured default",
            reasoningEfforts: configuredOpenCodeEffort ? [configuredOpenCodeEffort] : [],
          },
          ...catalog.opencode,
        ],
      };
    })();
    return {
      ...withConfigured,
      opencode: includeMissingOpenCodeModels(
        withConfigured.opencode,
        favoriteModels
          .filter((favorite) => favorite.platform === "opencode")
          .map((favorite) => favorite.modelId),
        normalizeOpenCodeModelProviders(config.global.openCodeModelProviders),
      ),
    };
  }, [
    claudeModels,
    cachedOpenCodeModels,
    codexModels,
    config.global.openCodeModelProviders,
    configuredOpenCodeEffort,
    configuredOpenCodeModel,
    cursorModels,
    favoriteModels,
    grokModels,
    piModels,
    antigravityModels,
  ]);

  const configuredAgentDefaults = useMemo(
    () => ({
      agent: configDefaultAgent,
      claudeMode: configClaudeMode,
      opencodeMode: configOpencodeMode,
      codexMode: configCodexMode,
      grokMode: configGrokMode,
      piMode: configPiMode,
      // Each platform's own resolved column, so a model is only ever offered to
      // the platform whose catalogue it came from.
      models: resolvedModelsByPlatform,
      reasoningEfforts: resolvedEffortsByPlatform,
      fastModes: resolvedFastModesByPlatform,
    }),
    [
      resolvedModelsByPlatform,
      resolvedEffortsByPlatform,
      resolvedFastModesByPlatform,
      configClaudeMode,
      configCodexMode,
      configDefaultAgent,
      configGrokMode,
      configPiMode,
      configOpencodeMode,
    ],
  );
  const initialAgentDefaults = useMemo(
    () =>
      resolveCreateEnvironmentAgentDefaults({
        catalog: modelCatalog,
        enabledAgents: enabledAgentPlatforms,
        configured: configuredAgentDefaults,
      }),
    [configuredAgentDefaults, enabledAgentPlatforms, modelCatalog],
  );
  const getInitialAgentSelection = useCallback(
    (nextAgent: AgentType) => {
      const defaults = resolveCreateEnvironmentAgentDefaults({
        catalog: modelCatalog,
        enabledAgents: [nextAgent],
        configured: { ...configuredAgentDefaults, agent: nextAgent },
      });
      return {
        model: defaults.model,
        reasoningEffort: defaults.reasoningEffort,
        fastMode: defaults.fastMode,
      };
    },
    [configuredAgentDefaults, modelCatalog],
  );

  const [environmentType, setEnvironmentType] = useState<EnvironmentType>(
    effectiveDefaultEnvironmentType,
  );
  // Root setup steps run only with full network access; warn under Restricted.
  // Declared Debian packages are installed from Debian's archive; say so.
  const setupRequirements = useProjectSetupRequirements(
    projectId ?? "",
    open && environmentType === "containerized",
  );
  const rootSetupSteps = setupRequirements?.rootSteps ?? null;
  const [environmentName, setEnvironmentName] = useState("");
  // A folder belongs to the machine it was picked on.
  const [worktreeLocations, setWorktreeLocations] = useState<ReadonlyMap<NodeScope, string>>(
    () => new Map(),
  );
  const worktreeBaseDir = worktreeLocations.get(dialogScope) ?? null;
  const setWorktreeLocation = useCallback(
    (path: string | null) => {
      setWorktreeLocations((previous) => {
        const locations = new Map(previous);
        if (path) locations.set(dialogScope, path);
        else locations.delete(dialogScope);
        return locations;
      });
    },
    [dialogScope],
  );
  const [launchAgent, setLaunchAgent] = useState(true);
  const [agentType, setAgentType] = useState<AgentType>(initialAgentDefaults.agent);
  const [claudeMode, setClaudeMode] = useState<ClaudeMode>(initialAgentDefaults.claudeMode);
  const [opencodeMode, setOpencodeMode] = useState<OpenCodeMode>(initialAgentDefaults.opencodeMode);
  const [codexMode, setCodexMode] = useState<CodexMode>(initialAgentDefaults.codexMode);
  const [grokMode, setGrokMode] = useState<AgentStyle>(initialAgentDefaults.grokMode);
  const [piMode, setPiMode] = useState<AgentStyle>(initialAgentDefaults.piMode);
  const [model, setModel] = useState(initialAgentDefaults.model);
  const [reasoningEffort, setReasoningEffort] = useState(initialAgentDefaults.reasoningEffort);
  const [fastMode, setFastMode] = useState(initialAgentDefaults.fastMode);
  /**
   * The models "Customize models" opens on.
   *
   * Every non-build step reads its own Settings entry — the same entries the
   * review, multi-review, PR and resolve launchers use. Build follows the live
   * Default Agent picker, including model and reasoning, because that is the
   * decision the user has already made a few controls above.
   */
  const defaultFeatureModels = useMemo(() => {
    const configured = buildPipelineLauncherDefaults(config, projectId ?? "");
    const review = configured.reviewers[0] ?? {
      agent: agentType,
      model,
      reasoningEffort,
      fastMode,
    };
    return defaultFeatureBuildModels({
      catalog: modelCatalog,
      build: {
        agent: agentType,
        model,
        reasoningEffort,
        fastMode,
      },
      review,
      review2: configured.reviewers[1] ?? review,
      reviewers: configured.reviewers,
      reviewPreparation: configured.reviewPreparation,
      address: configured.steps["address-findings"] ?? review,
      verify: configured.steps.verify ?? review,
      pr: configured.steps.pr ?? review,
      resolve: configured.steps["resolve-conflicts"] ?? review,
    });
  }, [agentType, config, fastMode, model, modelCatalog, projectId, reasoningEffort]);
  const [buildIntent, setBuildIntent] = useState<BuildIntent>(DEFAULT_PROMPT_INTENT);
  const loadLaunchBaseTip = useCallback(
    (pid: string, retry: boolean) => nodeBackend.getProjectBaseBranchTip(pid, retry),
    [nodeBackend],
  );
  // Refreshed while the dialog is open, so the start needs no fetch of its own.
  const launchBase = useLaunchBase({
    enabled:
      open && environmentType === "local" && buildIntent !== "feature" && localEnvironmentAvailable,
    projectId: projectId ?? null,
    load: loadLaunchBaseTip,
  });
  const [featureName, setFeatureName] = useState("");
  const [featureAcceptanceCriteria, setFeatureAcceptanceCriteria] = useState("");
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [customizeModels, setCustomizeModels] = useState(false);
  const [featureModels, setFeatureModels] = useState<FeatureBuildModelState | null>(null);
  const [featureDeliveryPolicy, setFeatureDeliveryPolicy] =
    useState<DeliveryPolicy>(DEFAULT_DELIVERY_POLICY);
  /**
   * Idempotency key for the feature build.
   *
   * Held so a retry after a lost response returns the same ticket and the same
   * pipeline rather than a second of each. Rotated on a successful create, on a
   * reset, and — see `featureAttemptIdentityRef` — whenever the user edits the
   * request between attempts.
   */
  const featureRequestIdRef = useRef(createUuid());
  /**
   * The request the current key was last spent on, or null if it is unspent.
   *
   * The backend binds a key to its first arguments and rejects reuse with
   * different ones. A create can fail *after* the ticket was written — a
   * provisioning failure is the common one — and the natural response is to
   * change something and try again, so an edited retry has to arrive under a
   * new key. An unchanged retry must not, because that is the lost-response
   * case the key exists for.
   */
  const featureAttemptIdentityRef = useRef<string | null>(null);
  /**
   * Concrete model defaults used by the current attempt.
   *
   * Live catalogues may arrive after a request whose response was lost. A retry
   * must reuse the exact reviewer payload bound to its idempotency key, while an
   * explicit picker edit or toggle is allowed to replace this snapshot.
   */
  const featureAttemptModelsRef = useRef<FeatureBuildModelState | null>(null);
  // Held as null until the panel is first shown so that reopening the dialog,
  // or a catalogue arriving late, re-resolves the defaults instead of pinning
  // whatever was known on first render.
  const featurePlatforms = useMemo(
    () => enabledAgentPlatforms.filter(isPipelineQualifiedAgent),
    [enabledAgentPlatforms],
  );
  const constrainFeatureModels = useCallback(
    (selections: FeatureBuildModelState, preserveModels = false) => {
      const fallback = featurePlatforms[0];
      if (!fallback) return selections;
      const eligible = (selection: FeatureBuildStepSelection) => {
        if (
          !isPipelineQualifiedAgent(selection.agent) ||
          !featurePlatforms.includes(selection.agent)
        ) {
          return resolveFeatureBuildStep({ agent: fallback }, modelCatalog);
        }
        const modelAvailable = modelsForAgent(modelCatalog, selection.agent).some(
          (candidate) => candidate.id === selection.model,
        );
        return preserveModels || modelAvailable
          ? selection
          : resolveFeatureBuildStep({ agent: selection.agent }, modelCatalog);
      };
      return mapFeatureModels(selections, eligible);
    },
    [featurePlatforms, modelCatalog],
  );
  const effectiveFeatureModels = constrainFeatureModels(featureModels ?? defaultFeatureModels);
  const startupPlatforms = enabledAgentPlatforms.filter((platform) =>
    buildIntent === "feature"
      ? isPipelineQualifiedAgent(platform)
      : environmentType !== "containerized" || platform !== "antigravity",
  );
  const startupAgentBlocked =
    buildIntent !== "feature" && launchAgent && !startupPlatforms.includes(agentType);
  /**
   * The task text, shared by both intents: it is the prompt's "Initial prompt"
   * and the feature's "Description". Switching intent keeps what was typed, so
   * the two fields always show the same text.
   */
  const [initialPrompt, setInitialPrompt] = useState("");
  const [initialPromptAttachments, setInitialPromptAttachments] = useState<
    InitialPromptImageAttachment[]
  >([]);
  const [isDraggingAttachments, setIsDraggingAttachments] = useState(false);
  /** Why the last create failed, when the dialog reopened with its draft (FB-6). */
  const [restoredError, setRestoredError] = useState<string | null>(null);
  const [restoredUncertain, setRestoredUncertain] = useState(false);
  const [pendingAttachmentOperations, setPendingAttachmentOperations] = useState(0);
  const [networkAccessMode, setNetworkAccessMode] = useState<NetworkAccessMode>("full");
  const aptNotice = aptPackagesNotice(
    setupRequirements?.aptPackages,
    networkAccessMode === "full" ? "full" : "restricted",
  );
  const [editedPorts, setEditedPorts] = useState<PortMapping[] | null>(null);
  const portMappings = editedPorts ?? defaultPortMappings;
  const [showPortConfig, setShowPortConfig] = useState(defaultPortMappings.length > 0);
  const [mobileSection, setMobileSection] = useState<MobileSection>("prompt");
  const [mobileTabTransitionDirection, setMobileTabTransitionDirection] =
    useState<MobileTabTransitionDirection | null>(null);
  const formRef = useRef<HTMLFormElement>(null);
  const promptRef = useRef<HTMLTextAreaElement>(null);
  const buildIntentRef = useRef<BuildIntent>(DEFAULT_PROMPT_INTENT);
  const promptPasteRequestIdRef = useRef(0);
  const initialPromptAttachmentsRef = useRef<InitialPromptImageAttachment[]>([]);
  const attachmentDragDepthRef = useRef(0);
  const attachmentProcessingGenerationRef = useRef(0);
  const nextAttachmentOperationIdRef = useRef(0);
  const activeAttachmentOperationIdsRef = useRef(new Set<number>());
  const promptPasteOperationRef = useRef<
    (AttachmentOperation & { switchedPromptMode?: boolean }) | null
  >(null);
  const agentSelectionTouchedRef = useRef(false);

  useEffect(() => {
    if (
      open &&
      dockerState === "unavailable" &&
      localEnvironmentAvailable &&
      environmentType === "containerized"
    ) {
      setEnvironmentType("local");
    } else if (
      open &&
      !localEnvironmentAvailable &&
      dockerAvailable &&
      environmentType === "local"
    ) {
      setEnvironmentType("containerized");
    }
  }, [dockerAvailable, dockerState, environmentType, localEnvironmentAvailable, open]);

  useEffect(() => {
    if (!open) {
      setOpenCodeCache(null);
      return;
    }
    let cancelled = false;

    // Clear data from the previous project/open cycle synchronously. An empty,
    // rejected, malformed, or late response must not leave another project's
    // model catalog or preferences visible in this dialog.
    setOpenCodeCache(null);

    const normalizedProjectId = projectId?.trim();
    if (normalizedProjectId) {
      void nodeBackend
        .getCachedOpenCodeModelCatalog(normalizedProjectId)
        .then((snapshot) => {
          const models = normalizeCachedOpenCodeModels(snapshot?.models);
          if (!cancelled && snapshot && snapshot.projectId === normalizedProjectId && models) {
            setOpenCodeCache({ scope: catalogScope, projectId: normalizedProjectId, models });
          }
        })
        .catch((error) => {
          log.warn("models.opencode-cache-load-failed", { error: formatLogError(error) });
        });
    }

    return () => {
      cancelled = true;
    };
  }, [catalogRefreshRevision, catalogScope, open, projectId, nodeBackend]);

  const initializeBuildIntent = useEffectEvent(() => {
    const intent = draftKey
      ? (pendingBuildIntents(ownerScope).get(draftKey)?.intent ??
        ownerScope.store(useConfigStore.def).getState().getRepositoryConfig(draftKey)
          ?.lastBuildIntent)
      : undefined;
    const initialIntent = rememberedBuildIntent(intent, Boolean(onCreateFeatureBuild));
    buildIntentRef.current = initialIntent;
    setBuildIntent(initialIntent);
  });

  // Each opening starts on the Build choice this project last created with. A
  // machine switch is the same opening.
  useEffect(() => {
    if (open) initializeBuildIntent();
  }, [draftKey, open, ownerScope]);

  useEffect(() => {
    if (!open || !draftKey) return;
    const saved = drafts.get(draftKey)?.prompt;
    if (saved) setInitialPrompt(saved);
  }, [draftKey, drafts, open]);

  // Focus the prompt when its section becomes active.
  useEffect(() => {
    if (open) {
      if (launchAgent && mobileSection === "prompt") {
        // Small delay to ensure the dialog is fully rendered
        const timer = setTimeout(() => {
          promptRef.current?.focus();
        }, 50);
        return () => clearTimeout(timer);
      }
    }
  }, [open, launchAgent, mobileSection]);

  const handleChooseWorktreeLocation = useCallback(async () => {
    let defaultPath = worktreeBaseDir ?? undefined;
    if (!defaultPath) {
      defaultPath = await nodeBackend
        .getWorktreeLocations()
        .then((locations) => locations.environments.effective)
        .catch(() => undefined);
    }
    const chosen = await pickHostPath({
      mode: "directory",
      title: "Choose where the worktree is created",
      defaultPath,
    });
    if (chosen) setWorktreeLocation(chosen);
  }, [pickHostPath, worktreeBaseDir, nodeBackend, setWorktreeLocation]);

  const resetForm = useCallback(() => {
    setRestoredError(null);
    promptPasteRequestIdRef.current += 1;
    attachmentProcessingGenerationRef.current += 1;
    activeAttachmentOperationIdsRef.current.clear();
    promptPasteOperationRef.current = null;
    setEnvironmentType(effectiveDefaultEnvironmentType);
    setEnvironmentName("");
    setWorktreeLocations(new Map());
    setLaunchAgent(true);
    setAgentType(initialAgentDefaults.agent);
    setClaudeMode(initialAgentDefaults.claudeMode);
    setOpencodeMode(initialAgentDefaults.opencodeMode);
    setCodexMode(initialAgentDefaults.codexMode);
    setGrokMode(initialAgentDefaults.grokMode);
    setPiMode(initialAgentDefaults.piMode);
    setModel(initialAgentDefaults.model);
    setReasoningEffort(initialAgentDefaults.reasoningEffort);
    setFastMode(initialAgentDefaults.fastMode);
    agentSelectionTouchedRef.current = false;
    setInitialPrompt("");
    initialPromptAttachmentsRef.current = [];
    setInitialPromptAttachments([]);
    setIsDraggingAttachments(false);
    setPendingAttachmentOperations(0);
    attachmentDragDepthRef.current = 0;
    setNetworkAccessMode("full");
    setEditedPorts(null);
    setShowPortConfig(defaultPortMappings.length > 0);
    setMobileSection("prompt");
    setMobileTabTransitionDirection(null);
    buildIntentRef.current = DEFAULT_PROMPT_INTENT;
    setBuildIntent(DEFAULT_PROMPT_INTENT);
    setFeatureName("");
    setFeatureAcceptanceCriteria("");
    setAdvancedOpen(false);
    setCustomizeModels(false);
    // Back to null rather than to the current defaults, so the next opening
    // re-resolves them against whatever the catalogue holds by then.
    setFeatureModels(null);
    setFeatureDeliveryPolicy(DEFAULT_DELIVERY_POLICY);
    // The form this key was minted for is gone, so it can never be the "same
    // request again" a reuse would stand for.
    featureRequestIdRef.current = createUuid();
    featureAttemptIdentityRef.current = null;
    featureAttemptModelsRef.current = null;
  }, [defaultPortMappings, effectiveDefaultEnvironmentType, initialAgentDefaults]);

  const handleCustomizeModelsChange = useCallback(
    (enabled: boolean) => {
      setCustomizeModels(enabled);
      // Enabling pins what the user sees. Disabling discards every panel edit,
      // matching the switch's promise to return to configured defaults.
      setFeatureModels(enabled ? defaultFeatureModels : null);
      featureAttemptModelsRef.current = null;
    },
    [defaultFeatureModels],
  );

  const handleFeatureModelsChange = (models: FeatureBuildModelState) => {
    // The panel emits all rows. Preserve choices behind fallbacks for rows
    // the user did not edit, including when another reviewer is added or removed.
    const choices = featureModels ?? defaultFeatureModels;
    const keep = (step: Exclude<keyof FeatureBuildModelState, "reviewers">) =>
      models[step] === effectiveFeatureModels[step] ? choices[step] : models[step];
    setFeatureModels({
      build: keep("build"),
      reviewPreparation: keep("reviewPreparation"),
      address: keep("address"),
      verify: keep("verify"),
      pr: keep("pr"),
      resolve: keep("resolve"),
      reviewers: models.reviewers.map((row) =>
        effectiveFeatureModels.reviewers.includes(row)
          ? (choices.reviewers.find((choice) => choice.key === row.key) ?? row)
          : row,
      ),
    });
    featureAttemptModelsRef.current = null;
  };

  const handleBuildIntentChange = useCallback((intent: BuildIntent) => {
    if (intent === buildIntentRef.current) return;
    if ((intent === "feature") !== (buildIntentRef.current === "feature")) {
      promptPasteRequestIdRef.current += 1;
      attachmentProcessingGenerationRef.current += 1;
      activeAttachmentOperationIdsRef.current.clear();
      promptPasteOperationRef.current = null;
      setPendingAttachmentOperations(0);
      attachmentDragDepthRef.current = 0;
      setIsDraggingAttachments(false);
    } else if (promptPasteOperationRef.current) {
      promptPasteOperationRef.current.switchedPromptMode = true;
    }
    buildIntentRef.current = intent;
    setBuildIntent(intent);
    if (intent === "feature") setWorktreeLocations(new Map());
  }, []);

  const beginAttachmentOperation = useCallback(() => {
    const operation = {
      id: ++nextAttachmentOperationIdRef.current,
      generation: attachmentProcessingGenerationRef.current,
    };
    activeAttachmentOperationIdsRef.current.add(operation.id);
    setPendingAttachmentOperations(activeAttachmentOperationIdsRef.current.size);
    return operation;
  }, []);

  const finishAttachmentOperation = useCallback((operation: AttachmentOperation) => {
    if (operation.generation !== attachmentProcessingGenerationRef.current) return;
    if (!activeAttachmentOperationIdsRef.current.delete(operation.id)) return;
    setPendingAttachmentOperations(activeAttachmentOperationIdsRef.current.size);
  }, []);

  const encodeImageAttachment = useCallback(
    async (
      blob: Blob | null | undefined,
      filename?: string,
      isCurrent: () => boolean = () => true,
    ): Promise<InitialPromptImageAttachment | null> => {
      const image = await readImage(blob);
      if (!isCurrent()) return null;
      const rgba = await image.rgba();
      if (!isCurrent()) return null;
      const { width, height } = await image.size();
      if (!isCurrent()) return null;

      let canvas = document.createElement("canvas");
      canvas.width = width;
      canvas.height = height;
      const ctx = canvas.getContext("2d");
      if (!ctx) return null;

      const imageData = new ImageData(new Uint8ClampedArray(rgba), width, height);
      ctx.putImageData(imageData, 0, 0);
      canvas = resizeCanvasToMaxDimension(canvas, MAX_IMAGE_DIMENSION);
      canvas = resizeCanvasIfNeeded(canvas, MAX_RGBA_SIZE);

      const encodedImage = encodeCanvasAsPngWithinSize(canvas, MAX_IMAGE_SIZE);
      if (!encodedImage) {
        if (isCurrent()) {
          toast.error("Image too large", {
            description: "The image could not be resized below the 8MB attachment limit.",
          });
        }
        return null;
      }
      if (!isCurrent()) {
        encodedImage.canvas.width = 0;
        encodedImage.canvas.height = 0;
        return null;
      }
      canvas = encodedImage.canvas;
      const { dataUrl: previewUrl, base64Data } = encodedImage;
      canvas.width = 0;
      canvas.height = 0;

      return {
        id: createUuid(),
        name: filename ? pngFilenameForDroppedImage(filename) : generateImageFilename(),
        type: "image",
        previewUrl,
        base64Data,
      };
    },
    [],
  );

  const appendInitialPromptAttachments = useCallback(
    (attachments: InitialPromptImageAttachment[]): boolean => {
      if (attachments.length === 0) return false;
      const current = initialPromptAttachmentsRef.current;
      const next = [...current, ...attachments];
      if (next.length > MAX_INITIAL_PROMPT_ATTACHMENTS) {
        toast.error("Too many attachments", {
          description: `Up to ${MAX_INITIAL_PROMPT_ATTACHMENTS} attachments can be included.`,
        });
        return false;
      }
      const durableBytes = serializedInitialPromptAttachmentBytes(next);
      if (durableBytes > MAX_INITIAL_PROMPT_ATTACHMENT_STORAGE_BYTES) {
        toast.error("Attachments too large", {
          description: "Attachments can use up to 32MB of stored data.",
        });
        return false;
      }
      initialPromptAttachmentsRef.current = next;
      setInitialPromptAttachments(next);
      return true;
    },
    [],
  );

  const handlePromptPaste = useCallback(
    async (event: ClipboardEvent) => {
      const isPasteTarget = () =>
        buildIntentRef.current === "feature" ||
        (launchAgent && document.activeElement === promptRef.current);
      if (!open || !isPasteTarget()) return;

      const pastedBlob = getPastedImageBlob(event);
      // A native paste event already exposes its complete readable payload.
      // If that payload contains no image, leave text paste alone without
      // starting an operation or asking the browser to read the clipboard.
      if (event.clipboardData && !pastedBlob) return;

      const requestId = ++promptPasteRequestIdRef.current;
      const previousOperation = promptPasteOperationRef.current;
      if (previousOperation) finishAttachmentOperation(previousOperation);
      const operation = beginAttachmentOperation();
      promptPasteOperationRef.current = operation;
      const isCurrentRequest = () =>
        requestId === promptPasteRequestIdRef.current &&
        operation.generation === attachmentProcessingGenerationRef.current &&
        (isPasteTarget() ||
          (promptPasteOperationRef.current?.switchedPromptMode === true &&
            Boolean(document.activeElement?.closest('[role="group"][aria-label="Build intent"]'))));

      try {
        if (pastedBlob) {
          event.preventDefault();
          event.stopImmediatePropagation();
        }

        const attachment = await encodeImageAttachment(pastedBlob, undefined, isCurrentRequest);
        if (!isCurrentRequest()) return;
        if (!attachment) return;

        if (!pastedBlob) {
          event.preventDefault();
          event.stopImmediatePropagation();
        }

        if (appendInitialPromptAttachments([attachment])) {
          toast.success("Image attached");
        }
      } catch {
        // No image in the clipboard; let normal text paste continue.
      } finally {
        if (promptPasteOperationRef.current?.id === operation.id) {
          promptPasteOperationRef.current = null;
        }
        finishAttachmentOperation(operation);
      }
    },
    [
      appendInitialPromptAttachments,
      beginAttachmentOperation,
      encodeImageAttachment,
      finishAttachmentOperation,
      launchAgent,
      open,
    ],
  );

  const handleAttachmentDrop = useCallback(
    async (event: React.DragEvent<HTMLElement>) => {
      attachmentDragDepthRef.current = 0;
      setIsDraggingAttachments(false);
      if (event.dataTransfer.files.length === 0) return;
      event.preventDefault();
      event.stopPropagation();
      if (!open || (buildIntent !== "feature" && !launchAgent) || isLoading) return;

      const dropIntent = buildIntentRef.current;
      let files = Array.from(event.dataTransfer.files);
      let skippedFeatureFiles = 0;
      if (dropIntent === "feature") {
        const imageCandidates = files.filter(
          (file) => file.type.startsWith("image/") || file.type === "",
        );
        skippedFeatureFiles = files.length - imageCandidates.length;
        files = imageCandidates;
        if (files.length === 0) {
          toast.error("Only images can be attached to a feature");
          return;
        }
      }
      const currentAttachments = initialPromptAttachmentsRef.current;
      if (currentAttachments.length + files.length > MAX_INITIAL_PROMPT_ATTACHMENTS) {
        toast.error("Too many attachments", {
          description: `Up to ${MAX_INITIAL_PROMPT_ATTACHMENTS} attachments can be included.`,
        });
        return;
      }
      const empty = files.find((file) => file.size === 0);
      if (empty) {
        toast.error("File is empty", { description: empty.name });
        return;
      }
      const oversized = files.find((file) => file.size > MAX_IMAGE_SIZE);
      if (oversized) {
        toast.error("File too large", {
          description: `${oversized.name} exceeds the 8MB attachment limit.`,
        });
        return;
      }
      const operation = beginAttachmentOperation();
      const isCurrentOperation = () =>
        operation.generation === attachmentProcessingGenerationRef.current;
      try {
        const attachments: InitialPromptImageAttachment[] = [];
        for (const file of files) {
          try {
            if (dropIntent === "feature" || file.type.startsWith("image/")) {
              const attachment = await encodeImageAttachment(file, file.name, isCurrentOperation);
              if (!isCurrentOperation()) return;
              if (attachment) {
                attachments.push(attachment);
              } else if (dropIntent === "feature") {
                skippedFeatureFiles += 1;
              }
            } else {
              const buffer = await file.arrayBuffer();
              if (!isCurrentOperation()) return;
              attachments.push({
                id: createUuid(),
                name: file.name || "attachment",
                type: "file",
                base64Data: bytesToBase64(new Uint8Array(buffer)),
              });
            }
          } catch (error) {
            if (!isCurrentOperation()) return;
            log.warn("create.attachment-read-failed", { error: formatLogError(error) });
            if (dropIntent === "feature") {
              skippedFeatureFiles += 1;
            } else {
              toast.error("Could not attach file", { description: file.name });
            }
          }
        }
        if (!isCurrentOperation()) return;
        if (appendInitialPromptAttachments(attachments)) {
          toast.success(
            `${attachments.length} file${attachments.length === 1 ? "" : "s"} attached`,
          );
        }
        if (skippedFeatureFiles > 0) {
          toast.error("Some files were skipped", {
            description: `${skippedFeatureFiles} unsupported file${skippedFeatureFiles === 1 ? " was" : "s were"} not attached.`,
          });
        }
      } finally {
        finishAttachmentOperation(operation);
      }
    },
    [
      appendInitialPromptAttachments,
      beginAttachmentOperation,
      encodeImageAttachment,
      finishAttachmentOperation,
      buildIntent,
      isLoading,
      launchAgent,
      open,
    ],
  );

  const hasDraggedFiles = useCallback(
    (event: React.DragEvent<HTMLElement>) => Array.from(event.dataTransfer.types).includes("Files"),
    [],
  );

  const handleAttachmentDragEnter = useCallback(
    (event: React.DragEvent<HTMLElement>) => {
      if (!hasDraggedFiles(event)) return;
      event.preventDefault();
      if (!open || (buildIntent !== "feature" && !launchAgent) || isLoading) return;
      attachmentDragDepthRef.current += 1;
      setIsDraggingAttachments(true);
    },
    [buildIntent, hasDraggedFiles, isLoading, launchAgent, open],
  );

  const handleAttachmentDragOver = useCallback(
    (event: React.DragEvent<HTMLElement>) => {
      if (!hasDraggedFiles(event)) return;
      event.preventDefault();
      event.dataTransfer.dropEffect =
        open && (buildIntent === "feature" || launchAgent) && !isLoading ? "copy" : "none";
    },
    [buildIntent, hasDraggedFiles, isLoading, launchAgent, open],
  );

  const handleAttachmentDragLeave = useCallback(() => {
    if (attachmentDragDepthRef.current === 0) return;
    attachmentDragDepthRef.current = Math.max(0, attachmentDragDepthRef.current - 1);
    if (attachmentDragDepthRef.current === 0) setIsDraggingAttachments(false);
  }, []);

  useEffect(() => {
    if (!open) return;

    const listener = (event: Event) => {
      void handlePromptPaste(event as ClipboardEvent);
    };
    document.addEventListener("paste", listener, { capture: true });
    return () => {
      promptPasteRequestIdRef.current += 1;
      document.removeEventListener("paste", listener, { capture: true });
    };
  }, [open, handlePromptPaste]);

  useEffect(() => {
    if (open && (launchAgent || buildIntent === "feature")) return;
    promptPasteRequestIdRef.current += 1;
    attachmentProcessingGenerationRef.current += 1;
    activeAttachmentOperationIdsRef.current.clear();
    promptPasteOperationRef.current = null;
    setPendingAttachmentOperations(0);
  }, [buildIntent, launchAgent, open]);

  useEffect(
    () => () => {
      promptPasteRequestIdRef.current += 1;
      attachmentProcessingGenerationRef.current += 1;
      activeAttachmentOperationIdsRef.current.clear();
      promptPasteOperationRef.current = null;
    },
    [],
  );

  const removeInitialPromptAttachment = useCallback((id: string) => {
    const next = initialPromptAttachmentsRef.current.filter((attachment) => attachment.id !== id);
    initialPromptAttachmentsRef.current = next;
    setInitialPromptAttachments(next);
  }, []);

  // Read the latest defaults once per opening. A replayed mount effect must
  // preserve the agent selection already applied.
  const initializedOpeningRef = useRef(false);
  useEffect(() => {
    if (!open) {
      initializedOpeningRef.current = false;
      return;
    }
    if (initializedOpeningRef.current) return;
    initializedOpeningRef.current = true;
    setMobileSection("prompt");
    setMobileTabTransitionDirection(null);
    setEditedPorts(null);
    setShowPortConfig(defaultPortMappings.length > 0);
    setEnvironmentType(effectiveDefaultEnvironmentType);
    agentSelectionTouchedRef.current = false;
    // eslint-disable-next-line react-hooks/exhaustive-deps -- read current defaults only when the dialog opens
  }, [open]);

  // Model catalogues can arrive after the dialog opens (especially OpenCode's
  // project-scoped cache). Keep applying the configured selection until the user
  // changes an agent control, then leave their in-progress choice alone.
  useEffect(() => {
    if (!open || agentSelectionTouchedRef.current) return;
    setAgentType(initialAgentDefaults.agent);
    setClaudeMode(initialAgentDefaults.claudeMode);
    setOpencodeMode(initialAgentDefaults.opencodeMode);
    setCodexMode(initialAgentDefaults.codexMode);
    setGrokMode(initialAgentDefaults.grokMode);
    setPiMode(initialAgentDefaults.piMode);
    setModel(initialAgentDefaults.model);
    setReasoningEffort(initialAgentDefaults.reasoningEffort);
    setFastMode(initialAgentDefaults.fastMode);
  }, [initialAgentDefaults, open]);

  /**
   * Terminal-versus-native is no longer a per-environment choice in this
   * dialog: it comes from each platform's own Settings column, which is where
   * every other launcher reads it from. The checkbox that used to override it
   * here is now Launch agent.
   */
  const availableModels = modelsForAgent(modelCatalog, agentType);
  const pickerModels = enabledAgentPlatforms.flatMap((platform) =>
    modelsForAgent(modelCatalog, platform).map((option) => toPickerModel(platform, option)),
  );
  const featurePickerFallback =
    buildIntent === "feature" &&
    featurePlatforms.length > 0 &&
    !startupPlatforms.includes(agentType)
      ? effectiveFeatureModels.build
      : undefined;
  const featurePickerFallbackLabel = featurePickerFallback
    ? modelsForAgent(modelCatalog, featurePickerFallback.agent).find(
        (candidate) => candidate.id === featurePickerFallback.model,
      )?.name
    : undefined;
  const selectedModel = availableModels.find((candidate) => candidate.id === model);
  const availableReasoningEfforts =
    availableModels.find((candidate) => candidate.id === model)?.reasoningEfforts ?? [];
  const reasoningOptions =
    availableReasoningEfforts.length > 0
      ? [
          { id: "default", label: "Default" },
          ...availableReasoningEfforts.map((effort) => ({
            id: effort,
            label: effortLabel(effort),
          })),
        ]
      : [];
  const speedCapable = platformOwnsSpeed(agentType);
  const speedAvailable = speedCapable && selectedModel?.supportsSpeed === true;

  useEffect(() => {
    if (!open) return;

    const selectedModel = availableModels.find((candidate) => candidate.id === model);
    if (!selectedModel) {
      const nextSelection = getInitialAgentSelection(agentType);
      setModel(nextSelection.model);
      setReasoningEffort(nextSelection.reasoningEffort);
      setFastMode(nextSelection.fastMode);
      return;
    }

    if (
      reasoningEffort !== "default" &&
      !selectedModel.reasoningEfforts?.includes(reasoningEffort)
    ) {
      setReasoningEffort("default");
    }
  }, [agentType, availableModels, getInitialAgentSelection, model, open, reasoningEffort]);

  // The target machine changed under the open form, which is otherwise left as
  // it is. These follow the effects that apply a machine's defaults and limits,
  // and override them: the environment type and agent the user had stay where
  // the new machine has them, and come back if a later one does.
  const carriedTypeRef = useRef<EnvironmentType | null>(null);
  const carriedAgentRef = useRef<CarriedAgent | null>(null);
  const appliedTargetRef = useRef<{
    scope: NodeScope;
    projectId: string | null | undefined;
  } | null>(null);
  const carryFormToTarget = useEffectEvent(() => {
    const carriedType = (carriedTypeRef.current ??= environmentType);
    carriedAgentRef.current ??= { type: agentType, model, reasoningEffort, fastMode };
    agentSelectionTouchedRef.current = true;
    if (carriedType === "local" ? localEnvironmentAvailable : dockerAvailable) {
      setEnvironmentType(carriedType);
    }
    // Terminal or native is each machine's own setting.
    setClaudeMode(initialAgentDefaults.claudeMode);
    setOpencodeMode(initialAgentDefaults.opencodeMode);
    setCodexMode(initialAgentDefaults.codexMode);
    setGrokMode(initialAgentDefaults.grokMode);
    setPiMode(initialAgentDefaults.piMode);
    if (editedPorts === null) setShowPortConfig(defaultPortMappings.length > 0);
    featureAttemptModelsRef.current = null;
  });
  useEffect(() => {
    const previous = appliedTargetRef.current;
    if (!open) {
      appliedTargetRef.current = null;
      carriedTypeRef.current = null;
      carriedAgentRef.current = null;
      return;
    }
    appliedTargetRef.current = { scope: dialogScope, projectId };
    if (previous && (previous.scope !== dialogScope || previous.projectId !== projectId)) {
      carryFormToTarget();
    }
  }, [dialogScope, open, projectId]);

  // A carried agent and model are found again as the machine's lists arrive.
  const restoreCarriedAgent = useEffectEvent(() => {
    const carried = carriedAgentRef.current;
    if (!carried) return;
    const apply = (
      type: AgentType,
      selection: { model: string; reasoningEffort: string; fastMode?: boolean },
    ) => {
      setAgentType(type);
      setModel(selection.model);
      setReasoningEffort(selection.reasoningEffort);
      setFastMode(selection.fastMode);
    };
    if (!enabledAgentPlatforms.includes(carried.type)) {
      if (!enabledAgentPlatforms.includes(agentType)) {
        apply(initialAgentDefaults.agent, initialAgentDefaults);
      }
      return;
    }
    const option = modelsForAgent(modelCatalog, carried.type).find(
      (candidate) => candidate.id === carried.model,
    );
    if (option) {
      apply(carried.type, {
        model: option.id,
        reasoningEffort: option.reasoningEfforts?.includes(carried.reasoningEffort)
          ? carried.reasoningEffort
          : "default",
        fastMode: carried.fastMode,
      });
    } else {
      apply(carried.type, getInitialAgentSelection(carried.type));
    }
  });
  useEffect(() => {
    if (open) restoreCarriedAgent();
  }, [dialogScope, enabledAgentPlatforms, modelCatalog, open, projectId]);

  // A create that failed after this form closed reopens it with what was
  // submitted and the error (ui-performance 2006, FB-6). Declared after the
  // effects that apply an opening's defaults, so the draft wins over them.
  const restoredOpeningRef = useRef(false);
  const restoredPromptDraft = useRef<SubmittedEnvironmentDraft>(undefined);
  const unregisterOpenDialog = useRef<() => void>(undefined);
  const restoreFailedCreate = useEffectEvent(() => {
    if (!projectId) return;
    const failure = takeFailedEnvironmentCreate<CreateEnvironmentDraft>(
      dialogScope.nodeId,
      projectId,
    );
    if (!failure) return;
    const { options: draft, promptDraft } = failure.draft;
    restoredPromptDraft.current = promptDraft;
    agentSelectionTouchedRef.current = true;
    carriedAgentRef.current = null;
    carriedTypeRef.current = draft.environmentType;
    setEnvironmentType(draft.environmentType);
    setEnvironmentName(draft.environmentName);
    if (draft.worktreeBaseDir) setWorktreeLocation(draft.worktreeBaseDir);
    setLaunchAgent(draft.launchAgent);
    setAgentType(draft.agentType);
    setClaudeMode(draft.claudeMode);
    setOpencodeMode(draft.opencodeMode);
    setCodexMode(draft.codexMode);
    if (draft.grokMode) setGrokMode(draft.grokMode);
    if (draft.piMode) setPiMode(draft.piMode);
    setModel(draft.model ?? getInitialAgentSelection(draft.agentType).model);
    setReasoningEffort(draft.reasoningEffort ?? "default");
    setFastMode(draft.fastMode);
    setInitialPrompt(draft.initialPrompt);
    initialPromptAttachmentsRef.current = draft.initialPromptAttachments;
    setInitialPromptAttachments(draft.initialPromptAttachments);
    const intent = draft.interactionMode ?? DEFAULT_PROMPT_INTENT;
    buildIntentRef.current = intent;
    setBuildIntent(intent);
    setNetworkAccessMode(draft.networkAccessMode);
    if (draft.environmentType === "containerized") {
      setEditedPorts(draft.portMappings);
      setShowPortConfig(draft.portMappings.length > 0);
    }
    setRestoredError(failure.error);
    setRestoredUncertain(failure.uncertain === true);
  });
  useEffect(() => {
    if (!open) {
      restoredOpeningRef.current = false;
      restoredPromptDraft.current = undefined;
      return;
    }
    if (restoredOpeningRef.current) return;
    restoredOpeningRef.current = true;
    restoreFailedCreate();
  }, [open]);
  // Counted while open, so a failure elsewhere does not stack a second dialog.
  useEffect(() => {
    if (!open) return;
    const unregister = noteEnvironmentCreateDialogOpen();
    unregisterOpenDialog.current = unregister;
    return unregister;
  }, [open]);

  // The user's own choice replaces what a machine switch carries.
  const chooseEnvironmentType = useCallback((type: EnvironmentType) => {
    carriedTypeRef.current = type;
    setEnvironmentType(type);
  }, []);
  const noteAgentChosen = useCallback(() => {
    carriedAgentRef.current = null;
    agentSelectionTouchedRef.current = true;
    featureAttemptModelsRef.current = null;
  }, []);

  const selectAgent = useCallback(
    (nextAgent: AgentType) => {
      if (nextAgent === agentType) return;
      noteAgentChosen();
      setAgentType(nextAgent);
      const nextSelection = getInitialAgentSelection(nextAgent);
      setModel(nextSelection.model);
      setReasoningEffort(nextSelection.reasoningEffort);
      setFastMode(nextSelection.fastMode);
    },
    [agentType, getInitialAgentSelection, noteAgentChosen],
  );

  const selectAgentModel = useCallback(
    (nextModel: AgentModel) => {
      noteAgentChosen();
      const targetModels = modelsForAgent(modelCatalog, nextModel.platform);
      const supportedEfforts =
        targetModels.find((candidate) => candidate.id === nextModel.id)?.reasoningEfforts ?? [];
      const nextReasoningEffort =
        nextModel.platform === agentType
          ? reasoningEffort
          : getInitialAgentSelection(nextModel.platform).reasoningEffort;
      const nextFastMode =
        nextModel.platform === agentType
          ? fastMode
          : getInitialAgentSelection(nextModel.platform).fastMode;

      setAgentType(nextModel.platform);
      setModel(nextModel.id);
      setReasoningEffort(
        nextReasoningEffort !== "default" && supportedEfforts.includes(nextReasoningEffort)
          ? nextReasoningEffort
          : "default",
      );
      setFastMode(
        defaultFastModeFor(
          nextModel.platform,
          nextModel.id,
          modelCatalog,
          typeof nextFastMode === "boolean" ? { [nextModel.platform]: nextFastMode } : undefined,
        ),
      );
    },
    [agentType, fastMode, getInitialAgentSelection, modelCatalog, noteAgentChosen, reasoningEffort],
  );

  // The picker resolves a model to `selectAgentModel`; this id-only form is the
  // fallback shape it uses without that handler. It delegates rather than
  // repeating the effort-compatibility rule so the two cannot drift.
  const selectModel = useCallback(
    (nextModel: string) => {
      selectAgentModel({ platform: agentType, id: nextModel, label: nextModel });
    },
    [agentType, selectAgentModel],
  );

  const selectReasoningEffort = useCallback(
    (nextEffort: string) => {
      noteAgentChosen();
      setReasoningEffort(nextEffort);
    },
    [noteAgentChosen],
  );

  const selectFastMode = useCallback((enabled: boolean) => {
    carriedAgentRef.current = null;
    setFastMode(enabled);
  }, []);

  const selectMobileSection = useCallback(
    (nextSection: MobileSection) => {
      if (nextSection === mobileSection) return;

      const currentIndex = MOBILE_SECTION_ORDER.indexOf(mobileSection);
      const nextIndex = MOBILE_SECTION_ORDER.indexOf(nextSection);
      setMobileTabTransitionDirection(nextIndex > currentIndex ? "forward" : "backward");
      setMobileSection(nextSection);
    },
    [mobileSection],
  );

  useEffect(() => {
    if (!launchAgent && mobileSection === "prompt") {
      selectMobileSection("agent");
    } else if (
      environmentType === "local" &&
      (mobileSection === "access" || mobileSection === "ports")
    ) {
      selectMobileSection("environment");
    }
  }, [environmentType, launchAgent, mobileSection, selectMobileSection]);

  const addPortMapping = useCallback(() => {
    setEditedPorts((previous) => [
      ...(previous ?? defaultPortMappings),
      { containerPort: 3000, hostPort: 3000, protocol: "tcp" as PortProtocol },
    ]);
  }, [defaultPortMappings]);

  const removePortMapping = useCallback(
    (index: number) => {
      setEditedPorts((previous) => (previous ?? defaultPortMappings).filter((_, i) => i !== index));
    },
    [defaultPortMappings],
  );

  const updatePortMapping = useCallback(
    (index: number, updates: Partial<PortMapping>) => {
      setEditedPorts((previous) =>
        (previous ?? defaultPortMappings).map((mapping, i) =>
          i === index ? { ...mapping, ...updates } : mapping,
        ),
      );
    },
    [defaultPortMappings],
  );

  const handleOpenChange = useCallback(
    (isOpen: boolean) => {
      if (!isOpen) {
        if (draftKey) {
          const prompt = initialPrompt.trim();
          if (!prompt) drafts.delete(draftKey);
          else if (drafts.get(draftKey)?.prompt !== prompt) drafts.set(draftKey, { prompt });
        }
        resetForm();
      }
      onOpenChange(isOpen);
    },
    [draftKey, drafts, initialPrompt, onOpenChange, resetForm],
  );

  // Validate port mappings - returns true if all valid
  const validatePortMappings = useCallback((): boolean => {
    for (const mapping of portMappings) {
      if (mapping.containerPort < 1 || mapping.containerPort > 65535) {
        return false;
      }
      if (mapping.hostPort < 1 || mapping.hostPort > 65535) {
        return false;
      }
    }
    return true;
  }, [portMappings]);

  const selectedAgentMode = resolveAgentModeSettings(agentType, {
    claudeMode,
    codexMode,
    opencodeMode,
    grokMode,
    piMode,
  }).platforms?.[agentType]?.mode;
  const terminalAgent =
    selectedAgentMode === "terminal" ||
    (agentType === "claude" &&
      effectiveClaudeNativeBackend(
        resolveAgentPlatformSettings(agentTiers, "claude").claudeNativeBackend,
        isTmuxModeEnabled(config.global),
      ) === "tmux");
  const hasOpeningWork = Boolean(initialPrompt.trim() || initialPromptAttachments.length);
  const grokTerminalConflict =
    buildIntent !== "feature" &&
    agentType === "grok" &&
    terminalAgent &&
    launchAgent &&
    hasOpeningWork;
  const terminalPromptNotice =
    "Prompts entered later in a terminal follow the CLI’s interaction settings.";
  const deferredTerminalPrompt =
    buildIntent !== "feature" && terminalAgent && (!launchAgent || !hasOpeningWork);

  // Keep the choice available across openings while the save is in flight.
  // Queue the patches in create-completion order for this project and node.
  const recordBuildIntent = useCallback(
    (intent: BuildIntent) => {
      if (!projectId) return;
      const previousSave = buildIntentSaves.get(projectId)?.saved ?? Promise.resolve();
      const saved = previousSave
        .then(async () => {
          const before = configStore.getState().getRepositoryConfig(projectId)?.lastBuildIntent;
          const result = await nodeBackend.patchRepositorySettings(
            projectId,
            { lastBuildIntent: intent },
            [],
          );
          if (dialogScope.disposed) return;
          const state = configStore.getState();
          const current = state.getRepositoryConfig(projectId);
          const updated = result.repositories[projectId];
          // The response can contain older settings. Apply only the saved
          // choice, and keep a newer value already delivered by config sync.
          if (updated?.lastBuildIntent === intent && current?.lastBuildIntent === before) {
            state.setRepositoryConfig(projectId, {
              ...(current ?? updated),
              lastBuildIntent: intent,
            });
          }
        })
        .catch((error: unknown) =>
          log.warn("create.build-intent-save-failed", { error: formatLogError(error) }),
        )
        .finally(() => {
          if (buildIntentSaves.get(projectId)?.saved === saved) buildIntentSaves.delete(projectId);
        });
      buildIntentSaves.set(projectId, { intent, saved });
    },
    [buildIntentSaves, configStore, dialogScope, nodeBackend, projectId],
  );

  const launchBaseRequest = launchBaseForCreate(launchBase.state);
  const handleSubmit = useCallback(
    async (e: React.FormEvent) => {
      e.preventDefault();

      if (
        switchingTo !== null ||
        activeAttachmentOperationIdsRef.current.size > 0 ||
        grokTerminalConflict ||
        startupAgentBlocked
      )
        return;

      if (environmentType === "containerized" && dockerState) {
        warnDockerNotReady(dockerState, "Choose a local worktree environment or start Docker.");
        return;
      }
      if (environmentType === "local") {
        if (!localEnvironmentAvailable) return;
        if (!startupActionsAllowed) {
          warnStartupActionsBlocked();
          return;
        }
      }

      // Validate port mappings before submission
      if (environmentType === "containerized" && !validatePortMappings()) {
        log.error("create.port-mappings-invalid");
        return;
      }

      try {
        if (buildIntent === "feature") {
          if (
            !projectId ||
            !onCreateFeatureBuild ||
            featurePlatforms.length === 0 ||
            (!featureName.trim() && !initialPrompt.trim())
          ) {
            return;
          }
          const requestModels = featureAttemptModelsRef.current
            ? constrainFeatureModels(featureAttemptModelsRef.current, true)
            : effectiveFeatureModels;
          const buildRequest = (requestId: string) =>
            featureBuildRequest({
              projectId,
              title: featureName,
              description: initialPrompt,
              acceptanceCriteria: featureAcceptanceCriteria,
              environmentType,
              environmentName,
              networkAccessMode,
              portMappings,
              images: initialPromptAttachments
                .filter((attachment) => attachment.type !== "file")
                .map((attachment) => ({
                  filename: attachment.name,
                  data: attachment.base64Data,
                })),
              models: requestModels,
              deliveryPolicy: featureDeliveryPolicy,
              requestId,
            });
          let request = buildRequest(featureRequestIdRef.current);
          const identity = featureBuildIdentity(request);
          // A previous attempt may have created the ticket before it failed, so
          // the key is spent. Reusing it for an edited request is rejected
          // outright by the backend; only an unchanged retry may reuse it.
          if (
            featureAttemptIdentityRef.current !== null &&
            featureAttemptIdentityRef.current !== identity
          ) {
            featureRequestIdRef.current = createUuid();
            request = buildRequest(featureRequestIdRef.current);
          }
          featureAttemptIdentityRef.current = identity;
          featureAttemptModelsRef.current = requestModels;
          const started = await onCreateFeatureBuild(request);
          if (started === false) return;
          recordBuildIntent("feature");
          // A new key only after the request succeeded: a retry of a create
          // whose response was lost has to reuse this one.
          featureRequestIdRef.current = createUuid();
          featureAttemptIdentityRef.current = null;
          featureAttemptModelsRef.current = null;
          // The description is the shared prompt text, so its draft is spent too.
          if (draftKey) drafts.delete(draftKey);
          resetForm();
          onOpenChange(false);
          return;
        }
        setRestoredError(null);
        const created = await onCreate({
          environmentType,
          environmentName: environmentName.trim(),
          ...(environmentType === "local" && worktreeBaseDir ? { worktreeBaseDir } : {}),
          ...(environmentType === "local" && launchBaseRequest
            ? { launchBase: launchBaseRequest }
            : {}),
          launchAgent,
          agentType,
          claudeMode,
          opencodeMode,
          codexMode,
          grokMode,
          piMode,
          model:
            agentType === "opencode" && model === "default" && !hasAvailableOpenCodeModels
              ? undefined
              : model,
          reasoningEffort: reasoningEffort === "default" ? undefined : reasoningEffort,
          fastMode: speedAvailable ? fastMode : undefined,
          initialPrompt: initialPrompt.trim(),
          initialPromptAttachments,
          interactionMode: buildIntentInteractionMode(buildIntent),
          networkAccessMode,
          portMappings: environmentType === "containerized" ? portMappings : [],
        });
        if (created === false) return;
        if (isBackgroundCreate(created)) {
          // The form closes now and the create carries on (FB-6). The prompt
          // draft is kept until the create succeeds; a failure reopens the
          // form with everything that was submitted.
          const submittedPrompt = initialPrompt.trim();
          const intent = buildIntent;
          const restored = restoredPromptDraft.current;
          const origin =
            restored && restored.drafts.get(restored.key) === restored.entry ? restored : undefined;
          const entry = { prompt: submittedPrompt };
          const owner = origin ?? (draftKey ? { drafts, key: draftKey } : undefined);
          const promptDraft = owner ? { ...owner, entry } : undefined;
          if (promptDraft) promptDraft.drafts.set(promptDraft.key, entry);

          resetForm();
          unregisterOpenDialog.current?.();
          onOpenChange(false);
          void created.start(promptDraft).then((succeeded) => {
            if (!succeeded) return;
            recordBuildIntent(intent);
            if (promptDraft?.drafts.get(promptDraft.key) === entry) {
              promptDraft.drafts.delete(promptDraft.key);
            }
          });
          return;
        }
        recordBuildIntent(buildIntent);
        // Clear the draft on successful creation and close directly
        // (bypass handleOpenChange which would re-save the draft)
        if (draftKey) drafts.delete(draftKey);
        resetForm();
        onOpenChange(false);
      } catch (err) {
        log.error("create.failed", { error: formatLogError(err) });
        toast.error("Could not create environment", {
          description: err instanceof Error ? err.message : "An unexpected error occurred.",
        });
      }
    },
    [
      constrainFeatureModels,
      featurePlatforms.length,
      startupAgentBlocked,
      dockerState,
      startupActionsAllowed,
      grokTerminalConflict,
      environmentType,
      environmentName,
      worktreeBaseDir,
      launchBaseRequest,
      launchAgent,
      agentType,
      buildIntent,
      effectiveFeatureModels,
      featureDeliveryPolicy,
      featureAcceptanceCriteria,
      featureName,
      onCreateFeatureBuild,
      claudeMode,
      opencodeMode,
      codexMode,
      grokMode,
      piMode,
      model,
      hasAvailableOpenCodeModels,
      reasoningEffort,
      fastMode,
      speedAvailable,
      initialPrompt,
      initialPromptAttachments,
      localEnvironmentAvailable,
      networkAccessMode,
      portMappings,
      onCreate,
      resetForm,
      onOpenChange,
      projectId,
      validatePortMappings,
      draftKey,
      drafts,
      recordBuildIntent,
      switchingTo,
    ],
  );

  const submitDisabled =
    grokTerminalConflict ||
    startupAgentBlocked ||
    isLoading ||
    switchingTo !== null ||
    pendingAttachmentOperations > 0 ||
    (environmentType === "containerized" &&
      ((dockerState !== null && dockerState !== "pending") || !validatePortMappings())) ||
    (environmentType === "local" && !localEnvironmentAvailable) ||
    // A blank name is generated from the description by the backend.
    // At least one must be present so the ticket is identifiable.
    (buildIntent === "feature" &&
      (!onCreateFeatureBuild ||
        featurePlatforms.length === 0 ||
        (!featureName.trim() && !initialPrompt.trim())));

  // Named only when it takes a while, so an ordinary switch changes nothing here.
  // A quick switch never shows "Connecting to…"; a slow one names the
  // machine being reached until the switch ends.
  const showConnecting = useDelayedFlag(switchingTo !== null, {
    attemptKey: switchingTo === null ? null : (selectedMachineKey ?? switchingTo),
    delayMs: CONNECTING_LABEL_DELAY_MS,
  });
  const connectingTo = showConnecting ? switchingTo : null;

  // Plain Enter never submits: multi-line fields take it as a newline, and a
  // single-line field (the name, ports) would otherwise submit the form
  // implicitly, so it is swallowed there.
  const handleFormKeyDown = (e: React.KeyboardEvent<HTMLFormElement>) => {
    if (
      e.key === "Enter" &&
      !e.metaKey &&
      !e.ctrlKey &&
      e.target instanceof HTMLInputElement &&
      // Pickers portal their search inputs out of the form; leave those alone.
      e.currentTarget.contains(e.target)
    ) {
      e.preventDefault();
    }
  };

  // Cmd+Enter (Ctrl+Enter off macOS) from anywhere in the dialog does what the
  // Create environment button does, including staying inert while it is disabled.
  // Capture before Radix consumes Enter on checkbox and select triggers. Stop
  // propagation so the chord cannot also toggle, open, or activate a control.
  const handleDialogKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (
      e.key !== "Enter" ||
      e.defaultPrevented ||
      e.repeat ||
      e.nativeEvent.isComposing ||
      !(e.metaKey || e.ctrlKey) ||
      e.shiftKey ||
      e.altKey
    ) {
      return;
    }
    e.preventDefault();
    e.stopPropagation();
    if (submitDisabled) return;
    formRef.current?.requestSubmit();
  };

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent
        onKeyDownCapture={handleDialogKeyDown}
        size="4xl"
        className={cn(
          "flex max-h-[calc(100dvh-1rem)] flex-col gap-0 overflow-hidden p-0 sm:max-h-[90vh] sm:p-0",
          isDraggingAttachments && "ring-2 ring-primary ring-offset-2 ring-offset-background",
        )}
        onDragEnter={handleAttachmentDragEnter}
        onDragOver={handleAttachmentDragOver}
        onDragLeave={handleAttachmentDragLeave}
        onDrop={(event) => void handleAttachmentDrop(event)}
        onOpenAutoFocus={(e) => e.preventDefault()}
        onInteractOutside={(e) => e.preventDefault()}
      >
        <DialogHeader className="m-0 shrink-0 gap-0 border-b border-divider bg-background px-4 py-3.5 pr-14 sm:m-0 sm:px-6 sm:py-4 sm:pr-14">
          <div className="flex min-w-0 items-start gap-3 sm:items-center">
            <span
              role="img"
              aria-label={
                environmentType === "containerized"
                  ? "Containerized environment"
                  : "Local environment"
              }
              className="mt-0.5 shrink-0 text-primary"
            >
              {environmentType === "containerized" ? (
                <Container className="size-5" aria-hidden="true" />
              ) : (
                <Laptop className="size-5" aria-hidden="true" />
              )}
            </span>
            <DialogTitle
              aria-label={
                projectName
                  ? `Create Ork (environment) - ${projectName}`
                  : "Create Ork (environment)"
              }
              className="flex min-w-0 flex-1 flex-wrap items-baseline gap-x-3 gap-y-1 text-xl leading-tight"
            >
              <span className="min-w-0 sm:shrink-0">Create Ork (environment)</span>
              {projectName && (
                <span className="max-w-full truncate font-mono text-sm text-muted-foreground">
                  {projectName}
                </span>
              )}
            </DialogTitle>
            {federation.enabled && targetMachine ? (
              // With several machines in view, the header names the machine the
              // environment is created on, and offers the others that can take it.
              <div className="ml-auto">
                <CreateEnvironmentMachinePicker
                  current={targetMachine}
                  machines={machines ?? []}
                  selectedKey={selectedMachineKey}
                  onSelect={onSelectMachine}
                  disabled={isLoading}
                />
              </div>
            ) : null}
          </div>
          <DialogDescription className="sr-only">
            Configure a new Ork environment with an optional initial prompt.
          </DialogDescription>
        </DialogHeader>

        <form
          ref={formRef}
          onSubmit={handleSubmit}
          onKeyDown={handleFormKeyDown}
          className="min-h-0 flex-1 overflow-x-hidden overflow-y-auto"
        >
          {portable && (
            <div
              role="note"
              aria-label="GitHub access"
              className="mx-4 mt-3 flex items-start gap-2 rounded-md border border-amber-500/20 bg-amber-500/5 px-3 py-2 text-xs leading-5 sm:mx-6"
            >
              <TriangleAlert
                aria-hidden
                className="mt-0.5 h-4 w-4 shrink-0 text-amber-600 dark:text-amber-400"
              />
              <p>
                <strong>This portable worker has no GitHub credentials.</strong>{" "}
                {environmentType === "containerized"
                  ? "The container clones the repository again. Use a public repository or choose a machine with access."
                  : "A local worktree uses the worker’s checkout. Fetching private branches or dependencies still needs access."}
              </p>
            </div>
          )}
          {restoredError && (
            <p
              role="alert"
              data-testid="create-environment-error"
              className="mx-4 mt-3 rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-failure sm:mx-6"
            >
              <span className="font-medium">
                {restoredUncertain
                  ? "The environment may already have been created."
                  : "The environment was not created."}
              </span>{" "}
              {restoredError}
            </p>
          )}
          <Tabs
            value={mobileSection}
            onValueChange={(value) => selectMobileSection(value as MobileSection)}
            className="min-h-0 gap-0"
          >
            <TabsList
              variant="underline"
              aria-label="Environment configuration sections"
              className="sticky top-0 z-10 mx-2 w-auto shrink-0 gap-1 border-b border-divider bg-background sm:hidden"
            >
              <TabsTrigger
                value="prompt"
                disabled={!launchAgent}
                className={MOBILE_TAB_TRIGGER_CLASSES}
              >
                <MessageSquareText className="h-4 w-4" />
                <span>Prompt</span>
              </TabsTrigger>
              <TabsTrigger value="environment" className={MOBILE_TAB_TRIGGER_CLASSES}>
                <Container className="h-4 w-4" />
                <span>Setup</span>
              </TabsTrigger>
              <TabsTrigger value="agent" className={MOBILE_TAB_TRIGGER_CLASSES}>
                <Bot className="h-4 w-4" />
                <span>Agent</span>
              </TabsTrigger>
              {environmentType === "containerized" && (
                <>
                  <TabsTrigger value="access" className={MOBILE_TAB_TRIGGER_CLASSES}>
                    <Shield className="h-4 w-4" />
                    <span>Access</span>
                  </TabsTrigger>
                  <TabsTrigger value="ports" className={MOBILE_TAB_TRIGGER_CLASSES}>
                    <Network className="h-4 w-4" />
                    <span>Ports</span>
                  </TabsTrigger>
                </>
              )}
            </TabsList>

            <TabsContent
              value="environment"
              forceMount
              data-mobile-transition={mobileTabTransitionDirection ?? undefined}
              className={cn(MOBILE_TAB_CONTENT_CLASSES, "sm:!contents")}
            >
              {/* Environment Type Selector */}
              <div className="border-b border-divider px-4 py-3 sm:grid sm:grid-cols-[7.5rem_minmax(0,1fr)] sm:items-center sm:gap-4 sm:px-6">
                <Label className="mb-2 block text-sm font-medium text-muted-foreground sm:mb-0">
                  Type
                </Label>
                <div className="flex min-w-0 flex-wrap items-center gap-x-4 gap-y-2">
                  <div className="inline-grid grid-cols-2 rounded-lg border border-divider bg-input-surface p-0.5">
                    <button
                      type="button"
                      onClick={() => chooseEnvironmentType("containerized")}
                      aria-pressed={environmentType === "containerized"}
                      disabled={isLoading || !dockerAvailable}
                      aria-describedby={!dockerAvailable ? "containerized-unavailable" : undefined}
                      title={dockerHint}
                      className={cn(
                        "h-8 rounded-md px-3 text-sm transition-[background-color,color,box-shadow] focus-hairline",
                        environmentType === "containerized"
                          ? SEGMENT_SELECTED_CLASS_NAME
                          : "font-normal text-muted-foreground hover:bg-elevated hover:text-foreground",
                        (isLoading || !dockerAvailable) && "cursor-not-allowed opacity-50",
                      )}
                    >
                      Containerized
                    </button>

                    <button
                      type="button"
                      onClick={() => chooseEnvironmentType("local")}
                      aria-pressed={environmentType === "local"}
                      disabled={isLoading || !localEnvironmentAvailable}
                      aria-describedby={
                        !localEnvironmentAvailable ? "local-unavailable" : undefined
                      }
                      title={
                        !localEnvironmentAvailable
                          ? "Add a local project checkout to use worktree environments"
                          : undefined
                      }
                      className={cn(
                        "h-8 rounded-md px-3 text-sm transition-[background-color,color,box-shadow] focus-hairline",
                        environmentType === "local"
                          ? SEGMENT_SELECTED_CLASS_NAME
                          : "font-normal text-muted-foreground hover:bg-elevated hover:text-foreground",
                        (isLoading || !localEnvironmentAvailable) &&
                          "cursor-not-allowed opacity-50",
                      )}
                    >
                      Local
                    </button>
                  </div>
                  <p className="text-xs text-muted-foreground">
                    {environmentType === "local"
                      ? // "Your machine" would read as the one the window runs
                        // on; the worktree is made on the target machine.
                        federation.enabled && targetMachine
                        ? `Git worktree on ${targetMachine.name}`
                        : "Git worktree on the host"
                      : federation.enabled && targetMachine
                        ? `Isolated Docker environment on ${targetMachine.name}`
                        : "Isolated Docker environment"}
                  </p>
                  {!dockerAvailable && (
                    <p id="containerized-unavailable" className="text-xs text-amber-400">
                      {dockerState === "unavailable"
                        ? "Containers unavailable while Docker stopped"
                        : dockerHint}
                    </p>
                  )}
                  {!localEnvironmentAvailable && (
                    <p id="local-unavailable" className="text-xs text-amber-400">
                      Unavailable without a local project checkout
                    </p>
                  )}
                </div>
              </div>

              {/* Environment name */}
              <div className="border-b border-divider px-4 py-3 sm:grid sm:grid-cols-[7.5rem_minmax(0,1fr)] sm:items-center sm:gap-4 sm:px-6">
                <Label
                  htmlFor="environment-name"
                  className="mb-2 block text-sm font-medium text-muted-foreground sm:mb-0"
                >
                  Name <span className="sr-only">(optional)</span>
                </Label>
                <div className="grid min-w-0 items-center gap-2 sm:grid-cols-[minmax(0,1fr)_7rem] sm:gap-4">
                  <Input
                    id="environment-name"
                    aria-label="Environment name (optional)"
                    placeholder="e.g., feature-dark-mode"
                    value={environmentName}
                    onChange={(e) => setEnvironmentName(e.target.value)}
                    disabled={isLoading}
                    className="h-9 rounded-lg border border-border/70 bg-input-surface px-3 py-1 shadow-none"
                  />
                  <div className="flex items-center gap-2">
                    {environmentType === "local" && buildIntent !== "feature" && (
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon"
                        className={cn(
                          "h-7 w-7 shrink-0 text-muted-foreground",
                          worktreeBaseDir && "text-sky-400",
                        )}
                        aria-label="Choose worktree location"
                        title={worktreeBaseDir ?? "Choose where the worktree is created"}
                        disabled={isLoading}
                        onClick={() => void handleChooseWorktreeLocation()}
                      >
                        <FolderOpen className="h-4 w-4" aria-hidden="true" />
                      </Button>
                    )}
                    <p className="font-mono text-[11px] text-muted-foreground sm:px-1">= branch</p>
                  </div>
                </div>
                {environmentType === "local" && buildIntent !== "feature" && worktreeBaseDir && (
                  <div className="mt-2 flex min-w-0 items-center gap-2 text-[11px] text-muted-foreground sm:col-start-2 sm:mt-0">
                    <span className="truncate font-mono" title={worktreeBaseDir}>
                      Worktree in {worktreeBaseDir}
                    </span>
                    <button
                      type="button"
                      className="shrink-0 rounded p-0.5 hover:bg-zinc-800 hover:text-foreground"
                      aria-label="Use the default worktree location"
                      onClick={() => setWorktreeLocation(null)}
                    >
                      <X className="h-3 w-3" aria-hidden="true" />
                    </button>
                  </div>
                )}
              </div>
            </TabsContent>

            {/* Network Access Mode - only for containerized environments */}
            {environmentType === "containerized" && (
              <TabsContent
                value="access"
                forceMount
                data-mobile-transition={mobileTabTransitionDirection ?? undefined}
                className={cn(MOBILE_TAB_CONTENT_CLASSES, "sm:!contents")}
              >
                {/* Network Access Mode - only for containerized environments */}
                <div className="border-b border-divider px-4 py-3 sm:grid sm:grid-cols-[7.5rem_minmax(0,1fr)] sm:items-center sm:gap-4 sm:px-6">
                  <Label className="mb-2 block text-sm font-medium text-muted-foreground sm:mb-0">
                    Access
                  </Label>
                  <div className="flex min-w-0 flex-wrap items-center gap-x-4 gap-y-2">
                    <div className="inline-grid grid-cols-2 rounded-lg border border-divider bg-input-surface p-0.5">
                      <button
                        type="button"
                        onClick={() => setNetworkAccessMode("restricted")}
                        disabled={isLoading}
                        className={cn(
                          "flex h-8 items-center justify-center gap-1.5 rounded-md px-3 text-sm transition-[background-color,color,box-shadow] focus-hairline",
                          networkAccessMode === "restricted"
                            ? SEGMENT_SELECTED_CLASS_NAME
                            : "font-normal text-muted-foreground hover:bg-elevated hover:text-foreground",
                          isLoading && "cursor-not-allowed opacity-50",
                        )}
                      >
                        <Shield className="h-3.5 w-3.5" />
                        Restricted
                      </button>

                      <button
                        type="button"
                        onClick={() => setNetworkAccessMode("full")}
                        disabled={isLoading}
                        className={cn(
                          "flex h-8 items-center justify-center gap-1.5 rounded-md px-3 text-sm transition-[background-color,color,box-shadow] focus-hairline",
                          networkAccessMode === "full"
                            ? SEGMENT_SELECTED_CLASS_NAME
                            : "font-normal text-muted-foreground hover:bg-elevated hover:text-foreground",
                          isLoading && "cursor-not-allowed opacity-50",
                        )}
                      >
                        <Globe className="h-3.5 w-3.5" />
                        Full access
                      </button>
                    </div>
                    {networkAccessMode === "restricted" && (rootSetupSteps ?? 0) > 0 ? (
                      <p role="status" className="flex items-start gap-1.5 text-xs text-amber-300">
                        <TriangleAlert className="mt-px h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                        <span>
                          orkestrator-ai.json has root setup steps. They run only with Full access,
                          because root could get round the restriction, so setup will stop there.
                        </span>
                      </p>
                    ) : (
                      <p className="text-xs text-muted-foreground">
                        {networkAccessMode === "restricted"
                          ? "Only GitHub, npm, and agent APIs"
                          : "Unrestricted internet access"}
                      </p>
                    )}
                    {aptNotice ? (
                      <p
                        role="status"
                        className={cn(
                          "flex items-start gap-1.5 text-xs",
                          aptNotice.tone === "warning" ? "text-amber-300" : "text-muted-foreground",
                        )}
                      >
                        {aptNotice.tone === "warning" ? (
                          <TriangleAlert
                            className="mt-px h-3.5 w-3.5 shrink-0"
                            aria-hidden="true"
                          />
                        ) : (
                          <Package className="mt-px h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                        )}
                        <span>{aptNotice.text}</span>
                      </p>
                    ) : null}
                  </div>
                </div>
              </TabsContent>
            )}

            <TabsContent
              value="agent"
              forceMount
              data-mobile-transition={mobileTabTransitionDirection ?? undefined}
              className={cn(MOBILE_TAB_CONTENT_CLASSES, "sm:!contents")}
            >
              {/* Compact agent launch configuration */}
              <div
                className={cn(
                  "border-b border-divider px-4 py-3 sm:grid sm:grid-cols-[7.5rem_minmax(0,1fr)] sm:items-center sm:gap-4 sm:px-6",
                  !launchAgent && buildIntent !== "feature" && "opacity-50",
                )}
              >
                <Label className="mb-2 text-sm font-medium text-muted-foreground sm:mb-0">
                  Agent
                </Label>
                <div className="grid min-w-0 items-center gap-2 sm:grid-cols-[minmax(0,1fr)_7rem] sm:gap-4">
                  <AgentModelPicker
                    id="agent-model"
                    ariaLabel="Agent, model and reasoning"
                    models={pickerModels.filter((option) =>
                      startupPlatforms.includes(option.platform),
                    )}
                    enabledPlatforms={startupPlatforms}
                    selectedPlatform={featurePickerFallback?.agent ?? agentType}
                    favorites={favoriteModels.filter((favorite) =>
                      startupPlatforms.includes(favorite.platform),
                    )}
                    onPlatformChange={selectAgent}
                    onToggleFavorite={toggleFavoriteModel}
                    onReorderFavorites={reorderFavorites}
                    selectedModelId={featurePickerFallback?.model ?? model}
                    selectedModelLabel={
                      (featurePickerFallback ? featurePickerFallbackLabel : selectedModel?.name) ??
                      "Select model"
                    }
                    onModelChange={selectModel}
                    onModelSelect={selectAgentModel}
                    reasoningOptions={featurePickerFallback ? [] : reasoningOptions}
                    selectedReasoningId={featurePickerFallback?.reasoningEffort ?? reasoningEffort}
                    selectedReasoningLabel={
                      featurePickerFallback?.reasoningEffort
                        ? effortLabel(featurePickerFallback.reasoningEffort)
                        : !featurePickerFallback
                          ? reasoningOptions.find((option) => option.id === reasoningEffort)?.label
                          : undefined
                    }
                    onReasoningChange={selectReasoningEffort}
                    speedCapable={!featurePickerFallback && speedCapable}
                    fastModeAvailable={!featurePickerFallback && speedAvailable}
                    fastModeEnabled={
                      featurePickerFallback?.fastMode ??
                      (speedAvailable ? (fastMode ?? false) : false)
                    }
                    onFastModeChange={
                      !featurePickerFallback && speedAvailable ? selectFastMode : undefined
                    }
                    disabled={
                      isLoading ||
                      startupPlatforms.length === 0 ||
                      (!launchAgent && buildIntent !== "feature")
                    }
                    title="Choose agent, model, and reasoning"
                    className={MODAL_MODEL_PICKER_TRIGGER_CLASS_NAME}
                  />
                  <div className="flex items-center gap-2 sm:px-1">
                    <Checkbox
                      id="launch-agent"
                      aria-label="Launch agent"
                      checked={launchAgent}
                      onCheckedChange={(checked) => setLaunchAgent(checked === true)}
                      disabled={isLoading}
                    />
                    <Label
                      htmlFor="launch-agent"
                      className="cursor-pointer text-sm font-normal text-foreground"
                    >
                      Launch
                    </Label>
                  </div>
                </div>
              </div>
              {deferredTerminalPrompt && !launchAgent && (
                <p
                  className="border-b border-divider px-4 py-2 text-sm text-muted-foreground sm:px-6"
                  role="status"
                >
                  {terminalPromptNotice}
                </p>
              )}
            </TabsContent>

            {/* Port configuration - only for containerized environments */}
            {environmentType === "containerized" && (
              <TabsContent
                value="ports"
                forceMount
                data-mobile-transition={mobileTabTransitionDirection ?? undefined}
                className={cn(MOBILE_TAB_CONTENT_CLASSES, "sm:!contents")}
              >
                <div className="border-b border-divider px-4 py-3 sm:grid sm:grid-cols-[7.5rem_minmax(0,1fr)] sm:items-start sm:gap-4 sm:px-6">
                  <Label className="mb-2 block text-sm font-medium text-muted-foreground sm:mb-0 sm:pt-2.5">
                    Ports
                  </Label>
                  <Collapsible open={showPortConfig} onOpenChange={setShowPortConfig}>
                    <CollapsibleTrigger asChild>
                      <Button
                        type="button"
                        variant="ghost"
                        className="h-9 w-full justify-between rounded-lg border border-border/70 bg-input-surface px-3 hover:bg-elevated"
                        disabled={isLoading}
                      >
                        <div className="flex items-center gap-2">
                          <Network className="h-4 w-4" />
                          <span className="text-sm font-medium">Port configuration</span>
                          {portMappings.length > 0 && (
                            <span className="text-xs text-muted-foreground bg-muted px-1.5 py-0.5 rounded">
                              {portMappings.length} port{portMappings.length !== 1 ? "s" : ""}
                            </span>
                          )}
                        </div>
                        <ChevronDown
                          className={cn(
                            "h-4 w-4 transition-transform duration-200",
                            showPortConfig && "rotate-180",
                          )}
                        />
                      </Button>
                    </CollapsibleTrigger>
                    <CollapsibleContent className="space-y-3 pt-3">
                      <p className="text-xs text-muted-foreground">
                        Expose container ports to the host machine. These are set at container
                        creation.
                      </p>
                      {portMappings.length > 0 && (
                        <div className="-mb-1 hidden items-center gap-2 sm:flex">
                          <div className="grid flex-1 grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)_auto] items-center gap-2 sm:grid-cols-[1fr_auto_1fr_auto_auto]">
                            <span className="text-xs text-muted-foreground">Container</span>
                            <span></span>
                            <span className="text-xs text-muted-foreground">Host</span>
                            <span className="w-20"></span>
                            <span className="h-8 w-8"></span>
                          </div>
                        </div>
                      )}
                      {portMappings.map((mapping, index) => (
                        <div key={index} className="flex items-center gap-2">
                          <div className="grid flex-1 grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)_auto] items-center gap-2 sm:grid-cols-[1fr_auto_1fr_auto_auto]">
                            <Input
                              type="number"
                              placeholder="Container"
                              value={mapping.containerPort}
                              onChange={(e) =>
                                updatePortMapping(index, {
                                  containerPort: parseInt(e.target.value) || 0,
                                })
                              }
                              className="text-sm"
                              min={1}
                              max={65535}
                              disabled={isLoading}
                            />
                            <span className="text-muted-foreground">:</span>
                            <Input
                              type="number"
                              placeholder="Host"
                              value={mapping.hostPort}
                              onChange={(e) =>
                                updatePortMapping(index, {
                                  hostPort: parseInt(e.target.value) || 0,
                                })
                              }
                              className="text-sm"
                              min={1}
                              max={65535}
                              disabled={isLoading}
                            />
                            <Select
                              value={mapping.protocol}
                              onValueChange={(value: PortProtocol) =>
                                updatePortMapping(index, { protocol: value })
                              }
                              disabled={isLoading}
                            >
                              <SelectTrigger
                                aria-label="Protocol"
                                className="col-span-3 col-start-1 w-full sm:col-span-1 sm:col-start-auto sm:w-20"
                              >
                                <SelectValue />
                              </SelectTrigger>
                              <SelectContent>
                                <SelectItem value="tcp">TCP</SelectItem>
                                <SelectItem value="udp">UDP</SelectItem>
                              </SelectContent>
                            </Select>
                            <Button
                              type="button"
                              variant="ghost"
                              size="icon"
                              onClick={() => removePortMapping(index)}
                              disabled={isLoading}
                              aria-label="Remove port mapping"
                              className="col-start-4 row-start-2 h-8 w-8 sm:col-start-auto sm:row-start-auto"
                            >
                              <Trash2 className="h-4 w-4" />
                            </Button>
                          </div>
                        </div>
                      ))}
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        onClick={addPortMapping}
                        disabled={isLoading}
                        className="w-full"
                      >
                        <Plus className="h-4 w-4 mr-2" />
                        Add port mapping
                      </Button>
                    </CollapsibleContent>
                  </Collapsible>
                </div>
              </TabsContent>
            )}

            <TabsContent
              value="prompt"
              forceMount
              data-mobile-transition={mobileTabTransitionDirection ?? undefined}
              className={cn(MOBILE_TAB_CONTENT_CLASSES, "sm:!block")}
            >
              {grokTerminalConflict && (
                <div
                  className="flex flex-wrap items-center gap-2 px-4 pt-3 text-sm sm:px-6"
                  role="status"
                >
                  <span>Grok Terminal cannot launch with a prompt or attachments.</span>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => setGrokMode("native")}
                    disabled={isLoading}
                  >
                    Use Grok Native
                  </Button>
                </div>
              )}
              {deferredTerminalPrompt && launchAgent && (
                <p className="px-4 pt-3 text-sm text-muted-foreground sm:px-6" role="status">
                  {terminalPromptNotice}
                </p>
              )}
              <FeatureBuildFields
                intent={buildIntent}
                onIntentChange={handleBuildIntentChange}
                name={featureName}
                onNameChange={setFeatureName}
                description={initialPrompt}
                onDescriptionChange={setInitialPrompt}
                acceptanceCriteria={featureAcceptanceCriteria}
                onAcceptanceCriteriaChange={setFeatureAcceptanceCriteria}
                advancedOpen={advancedOpen}
                onAdvancedOpenChange={setAdvancedOpen}
                customizeModels={customizeModels}
                onCustomizeModelsChange={handleCustomizeModelsChange}
                models={effectiveFeatureModels}
                onModelsChange={handleFeatureModelsChange}
                deliveryPolicy={featureDeliveryPolicy}
                onDeliveryPolicyChange={setFeatureDeliveryPolicy}
                catalog={modelCatalog}
                enabledPlatforms={featurePlatforms}
                disabled={isLoading || featurePlatforms.length === 0}
                featureAttachments={
                  <div className="space-y-1.5">
                    <Label className="text-sm">Reference images</Label>
                    <p className="text-xs text-muted-foreground">
                      Paste or drop images to include them with the feature.
                    </p>
                    {isDraggingAttachments && (
                      <p className="rounded-md border border-dashed border-primary/70 bg-primary/10 px-3 py-2 text-center text-sm text-primary">
                        Drop images to attach them to the feature
                      </p>
                    )}
                    <InitialPromptAttachmentPreviews
                      attachments={initialPromptAttachments.filter(
                        (attachment) => attachment.type !== "file",
                      )}
                      disabled={isLoading}
                      onRemove={removeInitialPromptAttachment}
                    />
                  </div>
                }
                promptFields={
                  launchAgent ? (
                    <div
                      data-slot="initial-prompt-field"
                      className="sm:grid sm:grid-cols-[7.5rem_minmax(0,1fr)] sm:items-start sm:gap-4"
                    >
                      <Label
                        htmlFor="initial-prompt"
                        className="mb-2 block text-sm font-medium text-muted-foreground sm:mb-0 sm:pt-2"
                      >
                        Initial prompt <span className="sr-only">(optional)</span>
                      </Label>
                      <div className="space-y-2">
                        <Textarea
                          ref={promptRef}
                          id="initial-prompt"
                          placeholder={`Enter a task for ${AGENT_PLATFORM_LABELS[agentType]} to work on...`}
                          value={initialPrompt}
                          onChange={(e) => setInitialPrompt(e.target.value)}
                          disabled={isLoading}
                          rows={3}
                          className="min-h-36 max-h-[calc(15*theme(lineHeight.normal)*1em)] resize-y overflow-y-auto rounded-xl border border-border/70 bg-input-surface px-3 py-2 shadow-none"
                        />
                        {isDraggingAttachments && (
                          <p className="rounded-md border border-dashed border-primary/70 bg-primary/10 px-3 py-2 text-center text-sm text-primary">
                            Drop files to attach them to the initial prompt
                          </p>
                        )}
                        <InitialPromptAttachmentPreviews
                          attachments={initialPromptAttachments}
                          disabled={isLoading}
                          onRemove={removeInitialPromptAttachment}
                        />
                      </div>
                    </div>
                  ) : null
                }
              />
            </TabsContent>
          </Tabs>
        </form>

        <LaunchBaseRow
          state={launchBase.state}
          onRefresh={launchBase.refresh}
          disabled={isLoading}
        />
        {startupAgentBlocked && (
          <p
            className="shrink-0 border-t border-divider px-4 py-2 text-sm text-muted-foreground sm:px-6"
            role="status"
          >
            {agentType === "antigravity" && environmentType === "containerized"
              ? "Antigravity is available in local environments only. Choose another agent to launch in this container."
              : "Choose an enabled agent to launch in this environment."}
          </p>
        )}
        {buildIntent === "feature" && featurePlatforms.length === 0 && (
          <p
            className="shrink-0 border-t border-divider px-4 py-2 text-sm text-muted-foreground sm:px-6"
            role="status"
          >
            Enable a pipeline-compatible agent in Settings to start a feature build.
          </p>
        )}
        <DialogFooter className="m-0 grid shrink-0 grid-cols-2 border-t border-divider px-4 py-2.5 sm:m-0 sm:flex sm:flex-row sm:px-6">
          <Button
            type="button"
            variant="outline"
            onClick={() => handleOpenChange(false)}
            disabled={isLoading}
            className="h-9 px-4"
          >
            Cancel
          </Button>
          <Button
            type="button"
            onClick={() => formRef.current?.requestSubmit()}
            disabled={submitDisabled}
            aria-describedby={
              environmentType === "containerized" && dockerHint
                ? "containerized-unavailable"
                : undefined
            }
            className="h-9 px-5 font-bold shadow-[0_8px_24px_rgba(59,130,246,0.22)]"
          >
            {(isLoading || connectingTo) && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
            {isLoading && loadingLabel
              ? loadingLabel
              : connectingTo
                ? `Connecting to ${connectingTo}…`
                : "Create environment"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
