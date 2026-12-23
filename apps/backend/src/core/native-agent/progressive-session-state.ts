import { recordStateSnapshotBase } from "./lean-live-update.js";
import type {
  StorageService,
  ProviderSessionStateSnapshot,
  NativeAgentProgressiveInput,
} from "./service-shared.js";
import {
  nativeAgentSessionStorageKey,
  nativeCapabilities,
  readProviderStatus,
  createHash,
  nativeComposerControls,
} from "./service-shared.js";
import {
  NATIVE_AGENT_PROGRESSIVE_VIEW_VERSION,
  withoutSuppressedComposerControls,
  type NativeAgentSessionStateUpdate,
  type NativeAgentSessionStateView,
} from "@orkestrator/protocol/native-agent";
import { sessionIncompleteTurnNotice, type PersistedNativeAgentSession } from "../models.js";
import type { NativeAgentCatalogCache } from "./catalog-cache.js";
import { lastAssistantModelRef } from "./composer-selection.js";
import { nativeAgentPlatformPolicy } from "./platform-policy.js";
import { limitNativeAgentCapabilities } from "./capability-limits.js";
import { projectedRetiredDispatch } from "./retired-dispatch.js";
import { ProgressiveReadPhaseTimer, monotonicMs } from "./progressive-metrics.js";
import { nativeTerminalMessages } from "./terminal-messages.js";
import {
  mergeNativeAgentQueueItems,
  normalizeInteractionKinds,
  sessionModelSubstitutionNotice,
  visibleProjectionNotices,
  withProviderContextWindow,
} from "./projection-helpers.js";
import { createLogger } from "@orkestrator/protocol/logger";
import {
  type NativeAgentTranscriptProjectionHost,
  type NativeAgentProjectionContext,
  goalProjectionField,
  planDecisionsProjectionField,
  waitingSteersProjectionField,
  usageLimitStopProjectionField,
} from "./projection-context.js";
import { readSteerSupport, withSteerSupport } from "./steer-support.js";
import { projectedAsyncQuestionResponses } from "./async-question-responses.js";
import { nativeAgentQueueEditingField } from "./queue-editing.js";
import { sameJsonEncoding } from "./json-equality.js";

const log = createLogger("native-agent");

/** Earlier state views kept per key for lean reads (network-bytes 2010). */
const RECENT_STATE_VIEWS = 3;

/**
 * The progressive session-state view (`get_native_agent_session_state_update`):
 * turn phase, composer, capabilities, pending interactions and queue, usage and
 * notices, read beside the transcript so a running turn's state does not wait
 * on, or re-send, its rows.
 */
export class NativeAgentProgressiveSessionState {
  private readonly host: NativeAgentTranscriptProjectionHost;
  private readonly storage: StorageService;
  private readonly catalogs: NativeAgentCatalogCache;

  constructor(private readonly context: NativeAgentProjectionContext) {
    this.host = context.host;
    this.storage = context.storage;
    this.catalogs = context.catalogs;
  }

  /** Whole-view hashes computed for state tokens; a reused view adds none. */
  private stateTokenHashes = 0;

  /** Key count of the state cache, for `native-projection` diagnostics. */
  cacheGauges(): Record<string, number> {
    return { progressiveStates: this.progressiveStateCache.size };
  }

  /** Content-free count of state-token hashes, for tests and the efficiency harness. */
  stateTokenHashCount(): number {
    return this.stateTokenHashes;
  }

  /** Drop every cached state view (shutdown). */
  clear(): void {
    this.progressiveStateCache.clear();
  }

  /** Drop the state views of a session whose identity changed. */
  forgetSession(sessionKey: string): void {
    const progressivePrefix = `${sessionKey}\0progressive-v1\0`;
    for (const candidate of Array.from(this.progressiveStateCache.keys())) {
      if (candidate.startsWith(progressivePrefix)) this.progressiveStateCache.delete(candidate);
    }
  }

  /** Collect the sessions of a deleted environment that have a cached state view. */
  collectEnvironmentSessions(environmentId: string, sessionKeys: Set<string>): void {
    for (const { value } of this.progressiveStateCache.values()) {
      if (value.identity.environmentId !== environmentId) continue;
      sessionKeys.add(
        nativeAgentSessionStorageKey(
          environmentId,
          value.identity.platform,
          value.identity.logicalSessionKey,
        ),
      );
    }
  }

  private readonly progressiveStateCache = new Map<
    string,
    {
      token: string;
      value: NativeAgentSessionStateView;
      /**
       * The views this key held before, newest first and at most
       * {@link RECENT_STATE_VIEWS}, so a lean read can be answered by field
       * against the view it holds (network-bytes 2010). A push observer's read
       * usually moves the cache before the viewer's own read arrives.
       */
      recent?: Array<{ token: string; value: NativeAgentSessionStateView }>;
    }
  >();

  /**
   * The parked dispatch or steer as storage holds it now, without taking the
   * session lease. A failed or mismatched read keeps the record loaded first.
   */
  private async latestParkedRecord(
    key: string,
    loaded: PersistedNativeAgentSession,
  ): Promise<
    Pick<PersistedNativeAgentSession, "pendingDispatch" | "pendingSteer" | "waitingSteers">
  > {
    const latest = await this.storage.getNativeAgentSession(key).catch(() => null);
    return latest && latest.providerSessionId === loaded.providerSessionId ? latest : loaded;
  }

  private async readProgressiveSessionState(
    input: NativeAgentProgressiveInput,
    timer: ProgressiveReadPhaseTimer,
    awaitModelCatalog: boolean,
  ): Promise<NativeAgentSessionStateView | null> {
    const resolved = input.seedSession ?? (await this.host.resolveProjectionSession(input));
    if (!resolved) return null;
    const advertisedCapabilities = nativeCapabilities(input.agent);
    // Until Codex has its first thread, runtime health probes global inventory
    // (MCP, hooks, skills and rate limits). Let the next state read fetch the
    // thread's inventory once the opening send has been acknowledged. The same
    // read must not wait for its thread identity to be stored either: that
    // write queues on the session lease the opening send holds. It is still
    // queued in order before this read answers, so teardown observes it.
    const deferRuntimeHealth =
      input.agent === "codex" &&
      !awaitModelCatalog &&
      this.host.hasPendingSessionMutation(resolved.key) &&
      !resolved.session.dispatchedRequestIds?.length &&
      !resolved.session.resumeIdentity;
    // A parked steer holds the same session lease during delivery and journal
    // checks. Queue the identity in order, but don't tie up a read slot waiting
    // for that lease: the state view itself carries the recovery controls. A
    // steer can start while the snapshot is read, so this is asked again when
    // the identity write is handed off rather than decided from the session
    // loaded before the snapshot.
    const steerInFlight = () => this.host.hasPendingSteerMutation?.(resolved.key) === true;
    const deferCapture = () => Boolean(resolved.session.pendingSteer) || steerInFlight();
    timer?.sourceStarted();
    const readSnapshot = () =>
      resolved.provider.sessionStateSnapshot
        ? resolved.provider.sessionStateSnapshot(
            resolved.session.providerSessionId,
            deferRuntimeHealth ? { deferRuntimeHealth: true } : undefined,
          )
        : resolved.provider.interactiveSnapshot
          ? this.context.reads.sharedInteractiveSnapshot(
              input,
              resolved.provider,
              resolved.session.providerSessionId,
            )
          : readProviderStatus(resolved.provider, resolved.session.providerSessionId);
    const sourceReads = Promise.all([
      input.seedSession
        ? readSnapshot()
        : this.context.resumeIdentity.read(
            resolved.session,
            readSnapshot,
            deferRuntimeHealth ? { awaitCapture: false } : { deferCapture },
          ),
      this.context.parts.pendingInteractions(
        input.seedSession ? { ...resolved, transient: true } : resolved,
      ),
      advertisedCapabilities.queue
        ? this.storage.getPromptQueue(`${input.agent}\0${input.logicalSessionKey}`)
        : Promise.resolve(null),
      readSteerSupport(
        advertisedCapabilities,
        resolved.provider,
        resolved.session.providerSessionId,
      ),
    ]);
    // A failed source read ends the phase too, so `unavailable` keeps its time.
    const [snapshot, interactionSnapshot, queue, steerSupport] = await sourceReads.finally(() =>
      timer?.sourceEnded(),
    );
    if (snapshot.status === "missing") return null;
    // The parked-request controls come from the session loaded before the
    // snapshot. A steer that began since has persisted its record under the
    // lease before delivering, so read it again rather than publish a state
    // that hides the request now blocking the composer.
    const parked =
      !input.seedSession &&
      !resolved.session.pendingDispatch &&
      !resolved.session.pendingSteer &&
      steerInFlight()
        ? await this.latestParkedRecord(resolved.key, resolved.session)
        : resolved.session;
    const commandRevision = (snapshot as ProviderSessionStateSnapshot).commandCatalogueRevision;
    if (!input.seedSession && commandRevision !== undefined) {
      this.catalogs.observeCommandRevision(
        input,
        resolved.provider,
        resolved.session.providerSessionId,
        commandRevision,
      );
    }
    const liveInteractionKinds = normalizeInteractionKinds(
      (snapshot as ProviderSessionStateSnapshot).interactionKinds,
    );
    const sessionCapabilities = limitNativeAgentCapabilities(
      advertisedCapabilities,
      (snapshot as ProviderSessionStateSnapshot).capabilityLimits,
    );
    let capabilities =
      liveInteractionKinds === undefined
        ? sessionCapabilities
        : { ...sessionCapabilities, interactions: { kinds: liveInteractionKinds } };
    if (capabilities.actions?.steer && !steerSupport.steer) {
      log.debug("steer.capability-cleared", {
        agent: input.agent,
        environmentId: input.environmentId,
        status: snapshot.status,
      });
    }
    capabilities = withSteerSupport(capabilities, steerSupport);
    const stateSnapshot = snapshot as ProviderSessionStateSnapshot;
    const lastAssistant = lastAssistantModelRef(
      "messages" in stateSnapshot && Array.isArray(stateSnapshot.messages)
        ? stateSnapshot.messages
        : [],
    );
    const composer = await this.context.parts.projectionComposer(
      input,
      resolved.session,
      stateSnapshot.composer,
      stateSnapshot.controls,
      !awaitModelCatalog,
      {
        lastAssistantModelId: stateSnapshot.lastAssistantModelId ?? lastAssistant.modelId,
        lastAssistantReasoningId:
          stateSnapshot.lastAssistantReasoningId ?? lastAssistant.reasoningId,
        sessionModelId: stateSnapshot.sessionModelId,
        sessionReasoningId: stateSnapshot.sessionReasoningId,
        // A body-free OpenCode state view may see session.model before the
        // stronger last-assistant evidence arrives with transcript hydration.
        readOnly: !!input.seedSession,
        persistSelection:
          !input.seedSession &&
          (!nativeAgentPlatformPolicy(input.agent).infersComposerSelection ||
            !!(stateSnapshot.lastAssistantModelId ?? lastAssistant.modelId)),
      },
    );
    // Body-free: it shows the title already chosen, never chooses one.
    const stateTitle = this.context.sessionTitles.resolve({
      sessionKey: resolved.key,
      session: resolved.session,
      agent: input.agent,
      ...(stateSnapshot.title ? { providerTitle: stateSnapshot.title } : {}),
      reachesStart: false,
      transient: !!input.seedSession || resolved.transient,
      ...(resolved.provider.setSessionTitle
        ? {
            setProviderTitle: (id: string, value: string) =>
              resolved.provider.setSessionTitle!(id, value),
          }
        : {}),
    });
    const selectedModel = composer.models.find((model) => model.id === composer.selectedModelId);
    // A provider that reports no composer (OpenCode) resolves its model window
    // from the catalogue, which may still be loading on the first state read.
    // Fall back to the usage the last full projection already filled — from
    // whichever representation this tab last read — both to keep the window and
    // to keep the counters when a state read races ahead of the provider's
    // transcript cache.
    const storedContextUsage = [
      this.context.full.projectionCache.get(resolved.key)?.projection,
      this.context.full.projectionCache.get(`${resolved.key}\0detail-recovery`)?.projection,
    ].find(
      (projection) => projection?.sessionId === resolved.session.providerSessionId,
    )?.contextUsage;
    const contextUsage = withProviderContextWindow(
      stateSnapshot.contextUsage ?? storedContextUsage,
      selectedModel?.contextWindow,
      storedContextUsage,
    );
    // The provider's own report only: the stored fallback came from a full
    // projection, which already recorded it. A CLI-driven session may never
    // get one, so this read is what counts its turns.
    if (!input.seedSession)
      this.context.observeSessionUsage(resolved.session, stateSnapshot.contextUsage);
    const blocked = interactionSnapshot.requests.some((request) => request.blocking !== false);
    const providerGeneration = this.host.providerGeneration(input) ?? `in-process:${input.agent}`;
    const sourceGeneration = providerGeneration;
    const sessionKey = nativeAgentSessionStorageKey(
      input.environmentId,
      input.agent,
      input.logicalSessionKey,
    );
    if (!input.seedSession && resolved.session.pendingDispatch) {
      this.host.scheduleAmbiguousDispatchSettle(
        input,
        sessionKey,
        resolved.session.pendingDispatch.requestId,
        resolved.provider,
      );
    }
    if (!input.seedSession && resolved.session.pendingSteer) {
      this.host.scheduleAmbiguousSteerSettle(
        input,
        sessionKey,
        resolved.session.pendingSteer.requestId,
        resolved.provider,
      );
    }
    if (!input.seedSession) this.host.watchWaitingSteers(resolved.session);
    const asyncQuestionResponses = projectedAsyncQuestionResponses(resolved.session, queue);
    const retiredDispatch = projectedRetiredDispatch(
      input.agent,
      resolved.session,
      this.host.now(),
    );
    const notices = visibleProjectionNotices(
      input.agent,
      stateSnapshot.notices,
      sessionIncompleteTurnNotice(resolved.session),
      retiredDispatch,
      sessionModelSubstitutionNotice(resolved.session, this.host.now()),
    );
    // The transcript read never sees session state, so the rows saying how the
    // turn ended travel here. A kept stop result stays with the full read the
    // stop answers with, which consumes it.
    const terminalMessages = nativeTerminalMessages({
      notices: stateSnapshot.notices,
      error: stateSnapshot.error,
      failedTurn: stateSnapshot.failedTurn,
      failureRequestId: resolved.session.dispatchedRequestIds?.at(-1),
      ...(stateSnapshot.failureReason ? { failureReason: stateSnapshot.failureReason } : {}),
      ...(stateSnapshot.rateLimits ? { rateLimits: stateSnapshot.rateLimits } : {}),
      turnStartedAt: stateSnapshot.turnStartedAt,
      now: this.host.now(),
    });
    return {
      identity: this.context.reads.progressiveIdentity(
        input,
        resolved.session.providerSessionId,
        sourceGeneration,
      ),
      connection: "connected",
      turn: {
        phase:
          stateSnapshot.phase === "cancelling" ||
          stateSnapshot.phase === "recovering" ||
          stateSnapshot.phase === "error"
            ? stateSnapshot.phase
            : blocked
              ? "blocked"
              : (stateSnapshot.phase ??
                (stateSnapshot.status === "error"
                  ? "error"
                  : stateSnapshot.status === "blocked"
                    ? "blocked"
                    : stateSnapshot.status === "running"
                      ? "running"
                      : "idle")),
        ...(stateSnapshot.turnStartedAt === undefined
          ? {}
          : { startedAt: stateSnapshot.turnStartedAt }),
        ...(stateSnapshot.error ? { error: stateSnapshot.error } : {}),
        // Both projection reads carry it, so a progressive refresh cannot
        // strip an indicator the full read just showed.
        ...(stateSnapshot.turnActivity && stateSnapshot.status === "running"
          ? { activity: stateSnapshot.turnActivity }
          : {}),
        // The run a steer from this view is bound to (to-do 8107 (retired)).
        ...(stateSnapshot.turnRunId &&
        (stateSnapshot.status === "running" || stateSnapshot.status === "blocked" || blocked)
          ? { runId: stateSnapshot.turnRunId }
          : {}),
        ...this.context.parts.quietObservationFlag(resolved.session),
      },
      interactions: interactionSnapshot.requests,
      // The progressive read feeds the same rendered projection as the full
      // one, so it must apply the identical suppression table.
      composerControls: withoutSuppressedComposerControls(
        input.agent,
        nativeComposerControls(
          composer,
          stateSnapshot.status === "running" || blocked,
          capabilities,
          input.agent,
        ),
      ),
      composer,
      capabilities,
      ...(stateSnapshot.readiness ? { readiness: stateSnapshot.readiness } : {}),
      ...(stateSnapshot.shareUrl === undefined ? {} : { shareUrl: stateSnapshot.shareUrl }),
      ...(stateTitle ? { title: stateTitle } : {}),
      ...(queue
        ? {
            queue: {
              items: mergeNativeAgentQueueItems(
                stateSnapshot.providerQueue?.items ?? [],
                queue.messages,
              ),
              ...(queue.inFlight ? { inFlightRequestId: queue.inFlight.requestId } : {}),
              ...nativeAgentQueueEditingField(queue),
              ...(queue.dispatchError
                ? {
                    blocked: {
                      messageId: queue.dispatchError.messageId,
                      requestId: queue.dispatchError.requestId,
                      messageFingerprint: queue.dispatchError.messageFingerprint,
                      error: queue.dispatchError.message,
                    },
                  }
                : {}),
            },
          }
        : stateSnapshot.providerQueue
          ? { queue: stateSnapshot.providerQueue }
          : {}),
      ...(contextUsage ? { contextUsage } : {}),
      ...goalProjectionField(resolved.session),
      ...planDecisionsProjectionField(resolved.session),
      ...usageLimitStopProjectionField(resolved.session),
      ...this.context.parts.suborkProjectionField(resolved.session),
      ...(asyncQuestionResponses.length > 0 ? { asyncQuestionResponses } : {}),
      ...((stateSnapshot.policy ?? resolved.session.policy)
        ? { policy: stateSnapshot.policy ?? resolved.session.policy }
        : {}),
      ...(stateSnapshot.rateLimits ? { rateLimits: stateSnapshot.rateLimits } : {}),
      ...(stateSnapshot.runtimeHealthAuthoritative === undefined
        ? {}
        : { runtimeHealthAuthoritative: stateSnapshot.runtimeHealthAuthoritative }),
      notices,
      ...(parked.pendingDispatch || parked.pendingSteer
        ? {
            recoverableDispatch: {
              requestId: parked.pendingDispatch?.requestId ?? parked.pendingSteer!.requestId,
              createdAt: parked.pendingDispatch?.createdAt ?? parked.pendingSteer!.createdAt,
              kind: parked.pendingDispatch ? ("prompt" as const) : ("steer" as const),
              status: this.context.parts.recoverableDispatchStatus(
                parked.pendingDispatch?.createdAt ?? parked.pendingSteer!.createdAt,
                parked.pendingDispatch ? "prompt" : "steer",
              ),
            },
          }
        : {}),
      ...(retiredDispatch ? { retiredDispatch } : {}),
      ...waitingSteersProjectionField(parked),
      ...(stateSnapshot.backgroundTasks ? { backgroundTasks: stateSnapshot.backgroundTasks } : {}),
      ...(stateSnapshot.suggestedPrompt ? { suggestedPrompt: stateSnapshot.suggestedPrompt } : {}),
      ...(stateSnapshot.completionBlockedByBackgroundTasks === undefined
        ? {}
        : {
            completionBlockedByBackgroundTasks: stateSnapshot.completionBlockedByBackgroundTasks,
          }),
      ...(terminalMessages.length > 0 ? { terminalMessages } : {}),
    };
  }

  getSessionStateUpdate(
    input: NativeAgentProgressiveInput,
    awaitModelCatalog = false,
  ): Promise<NativeAgentSessionStateUpdate> {
    return this.context.reads.trackProgressiveRequest(input, () =>
      this.getSessionStateUpdateOnce(input, awaitModelCatalog),
    );
  }

  private async getSessionStateUpdateOnce(
    input: NativeAgentProgressiveInput,
    awaitModelCatalog: boolean,
  ): Promise<NativeAgentSessionStateUpdate> {
    this.host.assertProjectionInput(input);
    if (input.viewVersion !== NATIVE_AGENT_PROGRESSIVE_VIEW_VERSION) {
      throw new Error("Native agent progressive view version is unsupported");
    }
    const viewKey = this.context.reads.progressiveKey(input, "state");
    // Validation cannot join a source read that may return before discovery.
    const key = input.seedSession
      ? viewKey + "\0seed"
      : awaitModelCatalog
        ? `${viewKey}\0catalogue`
        : viewKey;
    const sessionKey = nativeAgentSessionStorageKey(
      input.environmentId,
      input.agent,
      input.logicalSessionKey,
    );
    const epoch = this.context.projectionEpochs.get(sessionKey) ?? 0;
    const startedAt = monotonicMs();
    const phases = new ProgressiveReadPhaseTimer();
    try {
      const held = await this.context.reads.heldCoordinatorRead(input);
      const built = held
        ? await this.context.reads.heldCoordinatorSessionState(input, held.message)
        : await phases.covering(() =>
            this.context.reads.progressiveReadCovering(
              key,
              sessionKey,
              epoch,
              input.forceSnapshot === true,
              phases.own(() => this.readProgressiveSessionState(input, phases, awaitModelCatalog)),
              input.freshSource,
              input.pushObservation,
            ),
          );
      if (!built) {
        this.context.reads.recordProgressiveMetric(
          "state",
          startedAt,
          "provider",
          "missing",
          phases.phases(),
        );
        return { viewVersion: 1, status: "missing" };
      }
      const previous = this.progressiveStateCache.get(key);
      // An unchanged view (a bridge that answered `unchanged`, with the same
      // backend-side inputs) builds a view that encodes exactly like the cached
      // one. Keep that view and its token instead of serializing and hashing
      // the whole view again, composer models and queue included (efficiency
      // 2005, T-5). Any difference, however small, hashes as before.
      const reused = previous && sameJsonEncoding(previous.value, built) ? previous : undefined;
      const value = reused ? reused.value : built;
      this.context.queuedTurnLog.observe({
        agent: input.agent,
        environmentId: input.environmentId,
        sessionKey,
        phase: value.turn.phase,
        queued: value.queue?.items.length ?? 0,
      });
      const token =
        reused?.token ??
        phases.normalize(() => {
          this.stateTokenHashes += 1;
          return createHash("sha256")
            .update(JSON.stringify(value))
            .digest("base64url")
            .slice(0, 43);
        });
      const recent =
        previous && previous.token !== token
          ? [{ token: previous.token, value: previous.value }, ...(previous.recent ?? [])].slice(
              0,
              RECENT_STATE_VIEWS,
            )
          : (previous?.recent ?? []);
      this.progressiveStateCache.delete(key);
      this.progressiveStateCache.set(key, { token, value, recent });
      while (this.progressiveStateCache.size > 128) {
        const oldest = this.progressiveStateCache.keys().next().value as string | undefined;
        if (!oldest || oldest === key) break;
        this.progressiveStateCache.delete(oldest);
      }
      if (!input.forceSnapshot && input.knownToken === token) {
        this.context.reads.recordProgressiveMetric(
          "state",
          startedAt,
          "provider",
          "unchanged",
          phases.phases(),
        );
        return { viewVersion: 1, status: "unchanged", token, identity: value.identity };
      }
      this.context.reads.recordProgressiveMetric(
        "state",
        startedAt,
        "provider",
        "snapshot",
        phases.phases(),
      );
      const snapshot: NativeAgentSessionStateUpdate = {
        viewVersion: 1,
        status: "snapshot",
        token,
        value,
        resetReason:
          input.forceSnapshot || !previous
            ? input.forceSnapshot
              ? "forced"
              : "initial"
            : input.knownToken
              ? "unknown-token"
              : "initial",
      };
      const base =
        input.forceSnapshot || !input.knownToken
          ? undefined
          : recent.find((entry) => entry.token === input.knownToken);
      if (base) recordStateSnapshotBase(snapshot, base.value);
      return snapshot;
    } catch (error) {
      this.context.reads.recordProgressiveMetric(
        "state",
        startedAt,
        "provider",
        "unavailable",
        phases.phases(),
      );
      const cached = this.progressiveStateCache.get(key);
      return {
        viewVersion: 1,
        status: "unavailable",
        retryable: true,
        ...(cached ? { identity: cached.value.identity } : {}),
        error: error instanceof Error ? error.message.slice(0, 4_000) : "Session state unavailable",
      };
    }
  }
}
