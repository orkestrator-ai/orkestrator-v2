/** Shared provider factory used by interactive native-agent sessions. */
import { isAgentAccountPlatform } from "@orkestrator/protocol/agent-accounts";
import {
  ProviderSessionFailedError,
  type BridgeConnection,
  type NativeAgentRuntimeProvider,
  type ProviderCommonDependencies,
} from "../agent-provider-contract.js";
import { HttpBridgeProvider, type HttpBridgeProviderDependencies } from "../http-bridge/index.js";
import type { AppConfig } from "../models.js";
import type { NativeAgentReadiness } from "@orkestrator/protocol/native-agent";
import { createHash } from "node:crypto";
import {
  OpenCodeEnvironmentProvider,
  type OpenCodeEnvironmentDependencies,
  OPENCODE2_CONTAINER_DIRECTORY,
} from "../opencode2/index.js";
import {
  readCodexBridgeLoginModels,
  resolveCodexBridgeDefaultModel,
} from "../session-held-model.js";
import { followProjectNotes, type CompactionNotesSource } from "./compaction-notes.js";
import type { UsageLimitStops } from "./usage-limit-resend.js";
import type { WorkflowResultReader } from "../workflows/index.js";
import { createLogger, formatLogError } from "@orkestrator/protocol/logger";

const log = createLogger("native-agent");

export * from "../agent-provider-contract.js";

/**
 * What the shared native-agent service knows about the environment a provider
 * serves, in platform-neutral terms. `createNativeAgentProvider` derives each
 * platform's environment-scoped dependencies from it, so the service never
 * assembles them itself.
 */
export interface NativeAgentProviderEnvironment {
  environmentId: string;
  /**
   * Backend data directory. Absent for storage doubles without one, which then
   * get no on-disk provider state rather than git runs in fixture directories.
   */
  dataDir?: string;
  /**
   * Reads the persisted configuration. Called per use rather than once:
   * providers are cached for the life of a bridge connection, so a settings
   * edit would otherwise not reach them until the environment restarted.
   */
  loadConfig?: () => Promise<Pick<AppConfig, "global">>;
  /**
   * What the tab should say when this agent's login lapses, in place of the
   * bridge's own sign-in message; undefined keeps it. Read only when a
   * snapshot reports a sign-in problem.
   */
  signInGuidance?: (agent: string) => Promise<string | undefined>;
}

/**
 * Replace the message of a confirmed sign-out (readiness
 * `authentication-required`) with the environment's guidance: a container's
 * imported login cannot be renewed inside it. The bridge's sign-in route is
 * kept. Turn-time auth notices are left as the bridge wrote them.
 */
async function withSignInGuidance<T extends { readiness?: NativeAgentReadiness }>(
  snapshot: T,
  guidance: () => Promise<string | undefined>,
): Promise<T> {
  const readiness = snapshot.readiness;
  if (readiness?.state !== "authentication-required") return snapshot;
  const message = await guidance().catch(() => undefined);
  return message ? { ...snapshot, readiness: { ...readiness, message } } : snapshot;
}

function applySignInGuidance(
  provider: NativeAgentRuntimeProvider,
  guidance: () => Promise<string | undefined>,
): void {
  const interactive = provider.interactiveSnapshot?.bind(provider);
  if (interactive) {
    provider.interactiveSnapshot = async (sessionId, options) =>
      withSignInGuidance(await interactive(sessionId, options), guidance);
  }
  const state = provider.sessionStateSnapshot?.bind(provider);
  if (state) {
    provider.sessionStateSnapshot = async (sessionId, options) =>
      withSignInGuidance(await state(sessionId, options), guidance);
  }
}

export type ProviderDependencies = HttpBridgeProviderDependencies &
  Pick<ProviderCommonDependencies, "onObservationHint"> & {
    workflowResults?: WorkflowResultReader;
    /** Stable bridge identity shared by all workflow owners, even after URL replacement. */
    bridgeEnvironmentId?: string;
    /** Resolve the bridge before a new workflow turn; local startup preserves busy bridges. */
    refreshConnection?: () => Promise<BridgeConnection>;
    /** Project notes kept ready for the compactions of the sessions it prompts. */
    compactionNotes?: CompactionNotesSource;
    /** Platform-specific dependencies are derived from this; explicit ones win. */
    environment?: NativeAgentProviderEnvironment;
    /** Automatic account switching, which turns a workflow's weekly-limit stop into a resend. */
    usageLimitStops?: Pick<
      UsageLimitStops,
      "handleLimitStop" | "noteUnresentStop" | "hasPendingLimitStop"
    >;
    /**
     * The environment's OpenCode server (`opencode2/environment-provider.ts`).
     * The interactive native-agent service passes it for one environment.
     */
    openCode?: OpenCodeEnvironmentDependencies;
    /**
     * The same for a workflow provider (build pipelines, Multi Review,
     * graphs), built for its `bridgeEnvironmentId`
     * (`openCodeWorkflowDependencies`).
     */
    openCodeWorkflow?: (environmentId: string) => OpenCodeEnvironmentDependencies | undefined;
  };

/**
 * The OpenCode server a bridge connection names, for a caller that passes no
 * {@link ProviderDependencies.openCode}: `start_*_opencode_server` answers
 * the environment's OpenCode server, whose password is the connection's token.
 * Its generation is derived from a hash of that token, never the token
 * itself, so a replaced server (new password) is a new generation.
 * Exported for its tests.
 */
export function openCodeServerFromConnection(
  connection: BridgeConnection,
): OpenCodeEnvironmentDependencies {
  const tag = createHash("sha256")
    .update(connection.authToken ?? "")
    .digest("hex")
    .slice(0, 12);
  const server = {
    baseUrl: connection.baseUrl,
    password: connection.authToken ?? "",
    directory: connection.directory ?? OPENCODE2_CONTAINER_DIRECTORY,
    generation: `${connection.baseUrl}#${tag}`,
  };
  return { connection: async () => server };
}

/** A workflow polls its turns every few seconds; one not looked at for this long is not counted. */
const RUNNING_TURN_SEEN_MS = 2 * 60_000;

/**
 * Which turns on this provider's bridge its workflow last saw running. Reviewers
 * of one harness share a provider and a bridge, and replacing that bridge to move
 * one of them onto a new account would kill the others. Native activity
 * observation does not see these turns, so they are read from the workflow's own
 * polls. A turn that stopped reads as not running on the poll that reports it, so
 * two stopped turns never wait on each other.
 */
export function trackRunningTurns(provider: NativeAgentRuntimeProvider): () => boolean {
  const seen = new Map<string, number>();
  const reads = new Map<string, { pending: number; lastApplied: number }>();
  let nextUpdate = 0;
  const note = (sessionId: string, status: string) => {
    if (status === "running" || status === "blocked") seen.set(sessionId, Date.now());
    else seen.delete(sessionId);
  };
  const reading = async <T>(
    sessionId: string,
    read: () => Promise<T>,
    statusOf: (result: T) => string,
  ): Promise<T> => {
    const state = reads.get(sessionId) ?? { pending: 0, lastApplied: 0 };
    reads.set(sessionId, state);
    state.pending += 1;
    const update = ++nextUpdate;
    const apply = (status: string) => {
      // A fresh post-answer read can settle before the pre-answer read it supersedes.
      if (update <= state.lastApplied) return;
      state.lastApplied = update;
      note(sessionId, status);
    };
    try {
      const result = await read();
      apply(statusOf(result));
      return result;
    } catch (error) {
      // Bridges report failed turns by throwing.
      if (error instanceof ProviderSessionFailedError) apply("error");
      throw error;
    } finally {
      state.pending -= 1;
      if (state.pending === 0) reads.delete(sessionId);
    }
  };
  const send = provider.send?.bind(provider);
  provider.send = async (sessionId, ...args) => {
    const state = reads.get(sessionId);
    if (state) state.lastApplied = ++nextUpdate;
    note(sessionId, "running");
    return send?.(sessionId, ...args);
  };
  const status = provider.status.bind(provider);
  provider.status = (sessionId) =>
    reading(
      sessionId,
      () => status(sessionId),
      (current) => current,
    );
  const observeSession = provider.observeSession?.bind(provider);
  if (observeSession) {
    // Forward the options: a post-answer `{ fresh: true }` read must reach the
    // bridge's state reads rather than join an earlier, possibly stale one.
    provider.observeSession = (sessionId, ...options) =>
      reading(
        sessionId,
        () => observeSession(sessionId, ...options),
        (observation) => observation.status,
      );
  }
  return () => {
    const horizon = Date.now() - RUNNING_TURN_SEEN_MS;
    for (const [sessionId, at] of seen) {
      if (at >= horizon) return true;
      seen.delete(sessionId);
    }
    return false;
  };
}

const workflowBridges = new Map<
  string,
  {
    observers: Set<() => boolean>;
    connection: BridgeConnection;
    refreshing?: Promise<void>;
  }
>();

/**
 * A runtime restart retires every shared workflow transport for the
 * environment. A provider still leased from the old generation keeps its own
 * entry (and the dead address with it); a provider created afterwards starts a
 * fresh entry from its own, newly resolved connection.
 */
export function detachWorkflowBridges(environmentId: string): void {
  for (const key of Array.from(workflowBridges.keys())) {
    if (key.slice(key.indexOf(":") + 1) === environmentId) workflowBridges.delete(key);
  }
}

export function workflowBridgeRunning(environmentId: string, agent: string): boolean {
  return [...(workflowBridges.get(`${agent}:${environmentId}`)?.observers ?? [])].some((running) =>
    running(),
  );
}

export function createNativeAgentProvider(
  connection: BridgeConnection,
  dependencies: ProviderDependencies = {},
): NativeAgentRuntimeProvider {
  const environmentId = dependencies.bridgeEnvironmentId ?? dependencies.environment?.environmentId;
  const { claudeDefaultModel } = dependencies;
  const openCode = (): NativeAgentRuntimeProvider => {
    const server =
      dependencies.openCode ??
      (environmentId ? dependencies.openCodeWorkflow?.(environmentId) : undefined) ??
      openCodeServerFromConnection(connection);
    // A pipeline step's configured model travels on its connection.
    const defaults =
      connection.model && connection.model !== "default"
        ? { model: connection.model, ...(connection.effort ? { effort: connection.effort } : {}) }
        : undefined;
    return new OpenCodeEnvironmentProvider(defaults ? { ...server, defaults } : server);
  };
  const provider: NativeAgentRuntimeProvider =
    connection.agent === "opencode"
      ? openCode()
      : new HttpBridgeProvider(
          connection,
          dependencies.fetch ?? fetch,
          dependencies.stageImages,
          dependencies.onObservationHint,
          dependencies.planUsage,
          undefined,
          claudeDefaultModel && (() => claudeDefaultModel(environmentId)),
        );
  if (dependencies.compactionNotes) followProjectNotes(provider, dependencies.compactionNotes);
  const platform = connection.agent;
  const tracksTurns =
    isAgentAccountPlatform(platform) &&
    (dependencies.usageLimitStops || dependencies.refreshConnection);
  const siblingTurnRunning = tracksTurns ? trackRunningTurns(provider) : () => false;
  const bridgeKey = `${connection.agent}:${environmentId ?? connection.baseUrl}`;
  const shared = workflowBridges.get(bridgeKey) ?? {
    observers: new Set<() => boolean>(),
    connection: { ...connection },
  };
  const observers = shared.observers;
  const bridgeRunning = () => [...observers].some((running) => running());
  const adoptConnection = () => {
    // Share transport identity, preserving each owner's model and execution defaults.
    connection.baseUrl = shared.connection.baseUrl;
    connection.authToken = shared.connection.authToken;
    connection.accountId = shared.connection.accountId;
  };
  if (tracksTurns) {
    workflowBridges.set(bridgeKey, shared);
    adoptConnection();
    observers.add(siblingTurnRunning);
    const dispose = provider.dispose?.bind(provider);
    provider.dispose = () => {
      observers.delete(siblingTurnRunning);
      // A late disposal of a retired generation never removes its successor.
      if (!observers.size && workflowBridges.get(bridgeKey) === shared)
        workflowBridges.delete(bridgeKey);
      return dispose?.();
    };
    if (dependencies.refreshConnection) {
      const refresh = async () => {
        if (shared.refreshing) await shared.refreshing;
        if (!bridgeRunning()) {
          // A detached (retired) entry only ever updates itself, never its successor.
          shared.refreshing = (async () => {
            shared.connection = await dependencies.refreshConnection!();
          })();
          try {
            await shared.refreshing;
          } finally {
            shared.refreshing = undefined;
          }
        }
        adoptConnection();
      };
      const create = provider.createSession.bind(provider);
      provider.createSession = async (...args) => {
        await refresh();
        return create(...args);
      };
      const prepare = provider.prepareDispatch?.bind(provider);
      provider.prepareDispatch = async (...args) => {
        await refresh();
        await prepare?.(...args);
      };
    }
  }
  if (dependencies.usageLimitStops && isAgentAccountPlatform(platform)) {
    provider.hasPendingLimitStop = (requestId) =>
      dependencies.usageLimitStops!.hasPendingLimitStop?.(requestId) ?? false;
    provider.usageLimitStop = (input) =>
      dependencies.usageLimitStops!.handleLimitStop({
        ...input,
        platform,
        siblingTurnRunning: bridgeRunning,
      });
  } else if (dependencies.usageLimitStops?.noteUnresentStop) {
    // A provider without accounts has nothing to move to, but its stop still counts.
    provider.usageLimitStop = async ({ resends: _resends, ...input }) => {
      await dependencies.usageLimitStops?.noteUnresentStop?.({ ...input, platform });
      return "stop";
    };
  }
  // Codex runs the model its session was created with; the other bridges carry
  // the model on each prompt and keep the configured one.
  if (connection.agent === "codex") {
    provider.resolveDefaultModel = (modelId) =>
      resolveCodexBridgeDefaultModel(connection, dependencies.fetch ?? fetch, modelId);
    provider.loginModelCatalog = () =>
      readCodexBridgeLoginModels(connection, dependencies.fetch ?? fetch);
  }
  const signInGuidance = dependencies.environment?.signInGuidance;
  if (signInGuidance && (connection.agent === "codex" || connection.agent === "grok")) {
    applySignInGuidance(provider, () => signInGuidance(connection.agent));
  }
  if (dependencies.workflowResults) {
    const providerStructured = provider.structured.bind(provider);
    provider.structured = async <T>(sessionId: string, requestId: string) => {
      try {
        const lookup = dependencies.workflowResults!.lookup
          ? await dependencies.workflowResults!.lookup<T>(requestId)
          : {
              result: await dependencies.workflowResults!.structured<T>(requestId),
              registered: await dependencies.workflowResults!.registered(requestId),
            };
        if (lookup.result || lookup.registered) return lookup.result;
      } catch (error) {
        log.warn("workflow-result.store-unavailable", { error: formatLogError(error) });
      }
      return providerStructured<T>(sessionId, requestId);
    };
  }
  return provider;
}
