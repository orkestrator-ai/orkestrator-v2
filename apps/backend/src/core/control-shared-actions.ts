/**
 * Discovery, tab-resolution and launch-validation actions shared by the
 * Control MCP adapter and the public command contract (`public_action`).
 *
 * Both transports call these through a command invoker, so they see the same
 * registry commands, the same summaries, and the same validation. Transport-
 * specific concerns stay with each adapter: MCP result formatting, tool
 * annotations and coordinator scope live in `control-mcp/server.ts`; public
 * envelopes, receipts and error codes live in `public-api/`.
 */
import {
  STARTUP_AGENT_TAB_ID,
  tabInitialPromptRequestId,
} from "@orkestrator/protocol/tab-initial-prompt";
import { codexReasoning } from "@orkestrator/protocol/codex-model-catalog";
import { resolveCatalogModelId } from "@orkestrator/protocol/model-id";
import type { AgentPlatform } from "@orkestrator/protocol/agent-platforms";
import type { EnvironmentInteractionMode } from "@orkestrator/protocol/environment-interaction";
import { normalizeAgentPlatforms } from "@orkestrator/protocol/agent-platforms";
import {
  resolveAgentPlatformSettings,
  resolveDefaultAgent,
  type AgentSettingsTier,
  type AgentSettingsTiers,
} from "@orkestrator/protocol/agent-settings";
import {
  nativeAgentCapabilities,
  reasoningOptionLabel,
  type AgentModel,
} from "@orkestrator/protocol/native-agent";
import {
  claudeModelParameters,
  claudeModelReasoningIds,
} from "@orkestrator/protocol/claude-model-catalog";

/**
 * Per-call options of an invoker. `signal` reaches the command as its
 * invocation's signal (`CommandInvocation.signal`); a read routed to
 * another node aborts its request there, which the node sees as the client
 * going away (a routed write runs to its answer). A wrapper that adds checks passes the options on unchanged.
 */
export type InvokeOptions = { readonly signal?: AbortSignal };

export type ControlMcpInvoker = <T>(
  command: string,
  args?: Record<string, unknown>,
  options?: InvokeOptions,
) => Promise<T>;
/** Invokes a registered backend command. */
export type CommandInvoker = ControlMcpInvoker;

type JsonRecord = Record<string, unknown>;

export const MAX_TRANSCRIPT_MESSAGES = 100;
export const MAX_TRANSCRIPT_BYTES = 1024 * 1024;

function isRecord(value: unknown): value is JsonRecord {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function asArray(value: unknown): JsonRecord[] {
  return Array.isArray(value) ? value.filter(isRecord) : [];
}

export function projectSummary(project: JsonRecord): JsonRecord {
  return {
    id: project.id,
    name: project.name,
    addedAt: project.addedAt,
    order: project.order,
    hasLocalCheckout: typeof project.localPath === "string" && project.localPath.length > 0,
  };
}

export function environmentSummary(environment: JsonRecord): JsonRecord {
  return {
    id: environment.id,
    projectId: environment.projectId,
    name: environment.name,
    branch: environment.branch,
    environmentType: environment.environmentType,
    status: environment.status,
    setupPhase: environment.setupPhase,
    lifecycleOperation: environment.lifecycleOperation,
    lifecycleError: environment.lifecycleError,
    agentActivityState: environment.agentActivityState,
    hasUnreadWork: environment.hasUnreadWork,
    pendingAgentLaunch: environment.pendingAgentLaunch,
    startupAgentSession: environment.startupAgentSession,
    prUrl: environment.prUrl,
    prState: environment.prState,
    createdAt: environment.createdAt,
    lastActivityAt: environment.lastActivityAt,
  };
}

export function paneTabs(layout: unknown): JsonRecord[] {
  if (!isRecord(layout)) return [];
  const tabs: JsonRecord[] = [];
  const activePaneId = typeof layout.activePaneId === "string" ? layout.activePaneId : null;
  const visit = (node: unknown): void => {
    if (!isRecord(node)) return;
    if (node.kind === "leaf" && typeof node.id === "string" && Array.isArray(node.tabs)) {
      for (const rawTab of node.tabs) {
        if (!isRecord(rawTab) || typeof rawTab.id !== "string") continue;
        const native = isRecord(rawTab.nativeAgentData) ? rawTab.nativeAgentData : undefined;
        tabs.push({
          id: rawTab.id,
          type: rawTab.type,
          title: rawTab.displayTitle,
          paneId: node.id,
          active: activePaneId === node.id && node.activeTabId === rawTab.id,
          ...(native
            ? {
                agent: native.platform,
                hasProviderSession:
                  typeof native.sessionId === "string" && native.sessionId.length > 0,
              }
            : {}),
        });
      }
      return;
    }
    if (node.kind === "split" && Array.isArray(node.children)) {
      for (const child of node.children) visit(child);
    }
  };
  visit(layout.root);
  return tabs;
}

export function terminalSessionId(
  environment: JsonRecord,
  environmentId: string,
  tabId: string,
): string {
  return environment.environmentType === "local"
    ? `local-${environmentId}:${tabId}`
    : `${String(environment.containerId ?? "")}:${tabId}`;
}

export function nativeTab(
  layout: unknown,
  tabId: string,
): { tab: JsonRecord; agent: AgentPlatform } | null {
  if (!isRecord(layout)) return null;
  let result: { tab: JsonRecord; agent: AgentPlatform } | null = null;
  const visit = (node: unknown): void => {
    if (result || !isRecord(node)) return;
    if (node.kind === "leaf" && Array.isArray(node.tabs)) {
      const tab = node.tabs.find((candidate) => isRecord(candidate) && candidate.id === tabId);
      if (!isRecord(tab) || tab.type !== "agent-native" || !isRecord(tab.nativeAgentData)) return;
      const platform = tab.nativeAgentData.platform;
      if (
        platform === "claude" ||
        platform === "codex" ||
        platform === "cursor" ||
        platform === "grok" ||
        platform === "opencode" ||
        platform === "pi" ||
        platform === "antigravity"
      ) {
        result = { tab, agent: platform };
      }
      return;
    }
    if (node.kind === "split" && Array.isArray(node.children)) {
      for (const child of node.children) visit(child);
    }
  };
  visit(layout.root);
  return result;
}

export function compactMessages(messages: unknown[]): {
  messages: JsonRecord[];
  truncated: boolean;
} {
  const compact: JsonRecord[] = [];
  let bytes = 2;
  let truncated = false;
  for (const raw of messages.slice(-MAX_TRANSCRIPT_MESSAGES).reverse()) {
    if (!isRecord(raw)) continue;
    const content = typeof raw.content === "string" ? raw.content.slice(0, 100_000) : "";
    const parts = Array.isArray(raw.parts)
      ? raw.parts.slice(0, 100).flatMap((part) => {
          if (!isRecord(part)) return [];
          return [
            {
              type: part.type,
              ...(typeof part.toolName === "string" ? { toolName: part.toolName } : {}),
              ...(typeof part.name === "string" ? { name: part.name } : {}),
              ...(typeof part.status === "string" ? { status: part.status } : {}),
            },
          ];
        })
      : [];
    const message: JsonRecord = {
      id: raw.id,
      role: raw.role,
      content,
      createdAt: raw.createdAt,
      ...(typeof raw.modelId === "string" ? { modelId: raw.modelId } : {}),
      ...(parts.length > 0 ? { parts } : {}),
    };
    const size = Buffer.byteLength(JSON.stringify(message), "utf8") + 1;
    if (bytes + size > MAX_TRANSCRIPT_BYTES) {
      truncated = true;
      break;
    }
    bytes += size;
    compact.push(message);
  }
  compact.reverse();
  return {
    messages: compact,
    truncated: truncated || messages.length > compact.length,
  };
}

export async function allEnvironments(
  invoke: ControlMcpInvoker,
  projectId?: string,
): Promise<JsonRecord[]> {
  if (projectId) return asArray(await invoke("get_environment_snapshots", { projectId }));
  const projects = asArray(await invoke("get_projects"));
  const groups = await Promise.all(
    projects.map((project) =>
      invoke("get_environment_snapshots", { projectId: project.id }).then(asArray),
    ),
  );
  return groups.flat();
}

export function reasoningOptions(ids: unknown): Array<{ id: string; label: string }> {
  if (!Array.isArray(ids)) return [];
  return ids.flatMap((id) => {
    if (typeof id !== "string" || !id.trim()) return [];
    return [{ id, label: reasoningOptionLabel(id) }];
  });
}

export async function cachedLaunchModels(
  invoke: ControlMcpInvoker,
  projectId: string,
): Promise<AgentModel[]> {
  const [rawCache, rawOpenCode] = await Promise.all([
    invoke<unknown>("get_agent_model_catalog_cache"),
    invoke<unknown>("get_opencode_model_catalog_cache", { projectId }),
  ]);
  const cache = isRecord(rawCache) ? rawCache : {};
  const catalogModels = (key: string): JsonRecord[] => {
    const catalog = isRecord(cache[key]) ? cache[key] : undefined;
    return catalog ? asArray(catalog.models) : [];
  };
  const claude = catalogModels("claude").flatMap((model): AgentModel[] => {
    if (typeof model.id !== "string" || typeof model.name !== "string") return [];
    const efforts = reasoningOptions(model.supportedEffortLevels ?? ["low", "medium", "high"]);
    const parameterModel = {
      id: model.id,
      ...(typeof model.resolvedModel === "string" ? { resolvedModel: model.resolvedModel } : {}),
      supportedEffortLevels: efforts.map(({ id }) => id),
    };
    const reasoning = reasoningOptions(
      claudeModelReasoningIds(parameterModel, parameterModel.supportedEffortLevels),
    );
    return [
      {
        platform: "claude",
        id: model.id,
        label: model.name,
        providerLabel: "Claude",
        reasoning,
        defaultReasoningId: reasoning.some(({ id }) => id === "high") ? "high" : reasoning[0]?.id,
        parameters: claudeModelParameters(parameterModel),
        supportsSpeed: model.supportsFastMode !== false,
        supportsMode: true,
      },
    ];
  });
  const codex = catalogModels("codex").flatMap((model): AgentModel[] => {
    if (typeof model.id !== "string" || typeof model.name !== "string") return [];
    return [
      {
        platform: "codex",
        id: model.id,
        label: model.name,
        providerLabel: "Codex",
        ...codexReasoning(model),
        supportsSpeed: true,
        supportsMode: true,
      },
    ];
  });
  const openCodeSnapshot = isRecord(rawOpenCode) ? rawOpenCode : {};
  const openCode = asArray(openCodeSnapshot.models).flatMap((model): AgentModel[] => {
    if (
      typeof model.id !== "string" ||
      typeof model.name !== "string" ||
      typeof model.provider !== "string"
    ) {
      return [];
    }
    const variants = Array.isArray(model.variants)
      ? model.variants.filter((variant): variant is string => typeof variant === "string")
      : [];
    return [
      {
        platform: "opencode",
        id: model.id,
        label: model.name,
        providerLabel: model.provider,
        reasoning: [{ id: "default", label: "Default" }, ...reasoningOptions(variants)],
        defaultReasoningId: "default",
        supportsSpeed: false,
        supportsMode: false,
        ...(typeof model.contextWindow === "number" ? { contextWindow: model.contextWindow } : {}),
        ...(typeof model.supportsImageInput === "boolean"
          ? { supportsImageInput: model.supportsImageInput }
          : {}),
      },
    ];
  });
  const providerNeutral = ["cursor", "grok", "pi", "antigravity"].flatMap((key) =>
    catalogModels(key).filter(
      (model): model is JsonRecord & AgentModel =>
        typeof model.id === "string" &&
        typeof model.label === "string" &&
        typeof model.platform === "string",
    ),
  );
  return [...claude, ...codex, ...openCode, ...providerNeutral];
}

export async function launchOptions(
  invoke: ControlMcpInvoker,
  projectId: string,
  preferredEnvironmentId?: string,
): Promise<{ enabledAgents: AgentPlatform[]; models: AgentModel[] }> {
  const project = await invoke<unknown>("get_project", { projectId });
  if (!isRecord(project)) throw new Error(`Project not found: ${projectId}`);
  const config = await invoke<unknown>("get_config");
  const global = isRecord(config) && isRecord(config.global) ? config.global : {};
  const enabledAgents = normalizeAgentPlatforms(global.enabledAgentPlatforms);
  const environments = await allEnvironments(invoke, projectId);
  // The project home is never a worker, and coordinator credentials may not
  // touch it, so it cannot stand in as the model catalog source.
  const fallback = environments.find(
    (environment) => environment.projectHome !== true && typeof environment.id === "string",
  );
  const environmentId = preferredEnvironmentId ?? (fallback?.id as string | undefined);
  let models: AgentModel[] = [];
  if (environmentId) {
    const raw = await invoke<unknown>("get_native_agent_model_catalog", { environmentId });
    if (Array.isArray(raw)) models = raw as AgentModel[];
  } else {
    models = await cachedLaunchModels(invoke, projectId);
  }
  return { enabledAgents, models };
}

export async function validateSelection(
  invoke: ControlMcpInvoker,
  input: {
    projectId: string;
    environmentId?: string;
    agent: AgentPlatform;
    modelId?: string;
    reasoningId?: string;
    fastMode?: boolean;
  },
): Promise<{ enabledAgents: AgentPlatform[]; models: AgentModel[] }> {
  const options = await launchOptions(invoke, input.projectId, input.environmentId);
  if (!options.enabledAgents.includes(input.agent)) {
    throw new Error(`Agent platform is disabled: ${input.agent}`);
  }
  if (input.reasoningId && !input.modelId) throw new Error("reasoningId requires modelId");
  if (input.fastMode === true && !nativeAgentCapabilities(input.agent).composer.speed) {
    throw new Error(`Fast mode is not available for ${input.agent}`);
  }
  const modelId = input.modelId;
  if (!modelId) return options;
  // A saved or requested provider model ID the catalogue lists as an alias is
  // the same model, as the native job launch accepts it.
  const model = options.models.find(
    (candidate) =>
      candidate.platform === input.agent &&
      (candidate.id === modelId || candidate.aliases?.includes(modelId) === true),
  );
  if (!model) throw new Error(`Model is not available for ${input.agent}: ${input.modelId}`);
  if (input.reasoningId && !(model.reasoning ?? []).some(({ id }) => id === input.reasoningId)) {
    throw new Error(`Reasoning option is not available for ${input.modelId}: ${input.reasoningId}`);
  }
  if (input.fastMode === true && model.supportsSpeed !== true) {
    throw new Error(`Fast mode is not available for ${input.modelId}`);
  }
  return options;
}

/** The settings tiers a launch inherits, read the same way the startup launch reads them. */
export async function launchSettingsTiers(
  invoke: ControlMcpInvoker,
  projectId: string,
  environment?: JsonRecord,
): Promise<AgentSettingsTiers> {
  const [config, repository] = await Promise.all([
    invoke<unknown>("get_config"),
    invoke<unknown>("get_repository_config", { projectId }),
  ]);
  const global = isRecord(config) && isRecord(config.global) ? config.global : {};
  return {
    environment: isRecord(environment?.agentSettings)
      ? (environment.agentSettings as AgentSettingsTier)
      : undefined,
    repository:
      isRecord(repository) && isRecord(repository.agentSettings)
        ? (repository.agentSettings as AgentSettingsTier)
        : undefined,
    global: isRecord(global.agentSettings)
      ? (global.agentSettings as AgentSettingsTier)
      : undefined,
  };
}

/**
 * The agent a launch that names none runs, out of the enabled platforms: the
 * saved default agent (environment, then repository, then app settings) when
 * it is enabled, else the first enabled platform. This is `defaults.agent` in
 * `get_launch_options`, so the default a model reads is the one that runs.
 */
export function defaultLaunchAgent(
  tiers: AgentSettingsTiers,
  enabledAgents: readonly AgentPlatform[],
): AgentPlatform | null {
  const configured = resolveDefaultAgent(tiers);
  return enabledAgents.includes(configured) ? configured : (enabledAgents[0] ?? null);
}

/**
 * The agent a launch runs: the caller's choice, or the saved default when it
 * left `agent` out. Read from the same tiers the startup launch reads, on the
 * node whose invoker this is, so a launch on another node takes that node's
 * default.
 */
export async function resolveLaunchAgent(
  invoke: ControlMcpInvoker,
  projectId: string,
  requested: AgentPlatform | undefined,
  environment?: JsonRecord,
): Promise<{ agent: AgentPlatform; defaulted: boolean }> {
  if (requested) return { agent: requested, defaulted: false };
  const [config, tiers] = await Promise.all([
    invoke<unknown>("get_config"),
    launchSettingsTiers(invoke, projectId, environment),
  ]);
  const global = isRecord(config) && isRecord(config.global) ? config.global : {};
  const agent = defaultLaunchAgent(tiers, normalizeAgentPlatforms(global.enabledAgentPlatforms));
  if (!agent) throw new Error("No agent platform is enabled; enable one in Settings first");
  return { agent, defaulted: true };
}

function catalogModel(
  models: readonly AgentModel[],
  agent: AgentPlatform,
  modelId: string,
): AgentModel | undefined {
  const offered = models.filter((model) => model.platform === agent);
  const id = resolveCatalogModelId(agent, offered, modelId);
  return offered.find((model) => model.id === id);
}

/** What a launch that names no model or reasoning level runs for one agent. */
export interface PlatformLaunchDefault {
  /** Null when no tier pins a model and the agent picks its own. */
  modelId: string | null;
  reasoningId: string | null;
}

/**
 * The model and reasoning level an omitted selection resolves to.
 *
 * Mirrors the startup launch: the tier's model and effort, else the agent's
 * own default. An unpinned Claude session runs the catalogue's `default`
 * entry, so that is named when the catalogue offers it.
 */
export function platformLaunchDefault(
  tiers: AgentSettingsTiers,
  agent: AgentPlatform,
  models: readonly AgentModel[],
): PlatformLaunchDefault {
  const settings = resolveAgentPlatformSettings(tiers, agent);
  const modelId =
    settings.model ??
    (agent === "claude" && catalogModel(models, agent, "default") ? "default" : null);
  const model = modelId ? catalogModel(models, agent, modelId) : undefined;
  return {
    modelId: model?.id ?? modelId,
    reasoningId: settings.reasoningEffort ?? model?.defaultReasoningId ?? null,
  };
}

/** The selection a launch will run, and whether the caller chose it. */
export interface LaunchSelectionReport {
  agent: AgentPlatform;
  model: string | null;
  reasoning: string | null;
  source: "default" | "requested";
}

export function launchSelectionReport(
  tiers: AgentSettingsTiers,
  models: readonly AgentModel[],
  input: { agent: AgentPlatform; modelId?: string; reasoningId?: string },
  filterInheritedEffort = true,
): LaunchSelectionReport {
  const fallback = platformLaunchDefault(tiers, input.agent, models);
  const source = input.modelId || input.reasoningId ? "requested" : "default";
  if (!input.modelId) {
    return {
      agent: input.agent,
      model: fallback.modelId,
      reasoning: input.reasoningId ?? fallback.reasoningId,
      source,
    };
  }
  // Jobs filter inherited effort against a pinned model. Environment startup
  // dispatches the configured effort directly, so its report disables filtering.
  const model = catalogModel(models, input.agent, input.modelId);
  const inherited = resolveAgentPlatformSettings(tiers, input.agent).reasoningEffort;
  const inheritedOffered =
    inherited !== undefined &&
    (!filterInheritedEffort ||
      !model ||
      (model.reasoning ?? []).some(({ id }) => id === inherited));
  return {
    agent: input.agent,
    model: input.modelId,
    reasoning:
      input.reasoningId ??
      (inheritedOffered ? inherited : undefined) ??
      model?.defaultReasoningId ??
      null,
    source,
  };
}

export interface LaunchEnvironmentInput {
  projectId: string;
  name?: string;
  networkAccessMode?: "restricted" | "full";
  prompt: string;
  environmentType: "local" | "containerized";
  agent: AgentPlatform;
  modelId?: string;
  reasoningId?: string;
  fastMode?: boolean;
  conversationMode: "plan" | "build";
  /** Task or Interactive; absent leaves the environment without a kind. */
  interactionMode?: EnvironmentInteractionMode;
  baseBranch?: string;
  baseCommit?: string;
}

/**
 * The `create_environment` arguments of an environment whose startup agent
 * receives one first prompt. The backend's startup reconciliation owns the
 * rest: once setup is ready it dispatches exactly one initial prompt to the
 * `startup-agent` session under a stable request ID.
 */
export function launchEnvironmentCreateInput(input: LaunchEnvironmentInput): JsonRecord {
  return {
    projectId: input.projectId,
    name: input.name,
    networkAccessMode: input.networkAccessMode,
    initialPrompt: input.prompt,
    environmentType: input.environmentType,
    namingPrompt: input.name ? undefined : input.prompt,
    agentSettings: {
      defaultAgent: input.agent,
      platforms: {
        [input.agent]: {
          mode: "native",
          ...(typeof input.fastMode === "boolean" ? { fastMode: input.fastMode } : {}),
        },
      },
    },
    ...(input.interactionMode
      ? { promptLaunch: { interactionMode: input.interactionMode, pendingAgentLaunch: true } }
      : { pendingAgentLaunch: true }),
    initialAgentModel: input.modelId,
    initialReasoningEffort: input.reasoningId,
    initialConversationMode: input.conversationMode,
    ...(input.baseBranch ? { delegationBaseBranch: input.baseBranch } : {}),
    ...(input.baseCommit ? { delegationBaseCommit: input.baseCommit } : {}),
  };
}

/** Stable request ID of the startup agent's single initial prompt. */
export function initialPromptRequestId(environmentId: string): string {
  return tabInitialPromptRequestId(environmentId, STARTUP_AGENT_TAB_ID);
}
