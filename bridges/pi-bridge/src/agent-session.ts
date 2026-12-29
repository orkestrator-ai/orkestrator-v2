/**
 * Session lifecycle: creating, attaching, resuming, forking and detaching.
 *
 * A bridge session is durable; the Pi `AgentSession` that serves it is not.
 * The bridge keeps the rendered transcript, the prompt journal and the composer
 * selection, and attaches a Pi session lazily around them. That split is what
 * lets a bridge restart, an idle detach or a crashed process all recover
 * without the renderer seeing anything other than a session that was briefly
 * connecting.
 *
 * The model's own memory does not live here at all: Pi persists it to its own
 * JSONL session file, and re-attaching reopens that file. Losing this bridge's
 * state costs a rendered transcript; it never costs the conversation.
 */
import { replayRecorder } from "./replay-recorder.js";
import { randomBytes } from "node:crypto";
import {
  newContextGeneration,
  noteContextRewritten,
} from "@orkestrator/protocol/context-generation";
import { existsSync, statSync } from "node:fs";
import {
  agentSystemInstructions,
  gitHubRepositoryInstruction,
} from "@orkestrator/protocol/agent-system-instructions";
import type { GitHubRepositoryRef } from "@orkestrator/protocol/github-repository";
import { readWorkspaceGitHubRepository } from "@orkestrator/protocol/node/workspace-github-repository";
import { followCompactionNotes } from "./compaction-notes.js";
import { createLogger, formatLogError } from "@orkestrator/protocol/logger";
import { foldMentionReferences } from "@orkestrator/protocol/mention-references";
import { assertExecutionPolicyNotWidened } from "@orkestrator/protocol/execution-policy-narrowing";
import { realpath, stat } from "node:fs/promises";
import { join, resolve, sep } from "node:path";
import type {
  AgentSession,
  ExtensionAPI,
  LoadExtensionsResult,
  SessionEntry,
} from "@earendil-works/pi-coding-agent";
import type { ToolResultMessage } from "@earendil-works/pi-ai";
import type {
  NativeAgentCommandRefreshOutcome,
  NativeAgentExecutionPolicy,
  NativeAgentReadiness,
  NativeAgentResumeEntry,
} from "@orkestrator/protocol/native-agent";
import { ORKESTRATOR_HOME_PROCESS_ENV } from "@orkestrator/protocol/coordinator";
import {
  agentDirectory,
  CATALOG_TIMEOUT_MS,
  fallbackDefaultModelId,
  MAX_RESUME_ENTRIES,
  sessionDirectory,
  workingDirectory,
} from "./config.js";
import {
  commandChangeExtension,
  discardToolCall,
  overlayCommandChanges,
} from "./command-changes.js";
import {
  markCommandCatalogueStale,
  noteCommandError,
  readSessionCommandCatalogue,
} from "./commands.js";
import { assertAuthenticated, NOT_AUTHENTICATED_MESSAGE, PI_SIGN_IN } from "./credentials.js";
import { piWithheldGitHubCredential, withheldShellToolDefinitions } from "./github-credential.js";
import { requestToolApproval } from "./interactions.js";
import { excludeConfiguredPackages } from "./project-extensions.js";
import {
  capabilitySkillsNeedRebuild,
  effectiveCapabilityResources,
  noteCapabilityLoad,
  preferCapabilityPrompts,
  preferCapabilitySkills,
  type CapabilityResourcePaths,
} from "./capability-skills.js";
import {
  closePiMcp,
  mcpConfigNeedsRefresh,
  mcpConnectionNeedsRefresh,
  piMcpExtension,
  piMcpInstructions,
  preparePiMcp,
} from "./mcp.js";
import {
  createAgentSessionFromServices,
  createAgentSessionRuntime,
  createAgentSessionServices,
  getAgentDir,
  SessionManager,
  SettingsManager,
} from "./pi-sdk.js";
import {
  boundedModelId,
  catalogReadFailed,
  composeModelId,
  hydrateComposer,
  reconcileComposerSelection,
  resolveModel,
  responseModelId,
  thinkingLevel,
  type ThinkingLevelDefaults,
} from "./models.js";
import { modelRuntime } from "./runtime.js";
import { cachedSessionList, rememberSessionList, sessionFilesStamp } from "./session-list-cache.js";
import {
  listSessionsFromHeaders,
  UnrecognisedSessionFormat,
  type ListedSession,
} from "./session-headers.js";
import { TimeoutError, withTimeout } from "./timeout.js";
import {
  appendLostWriteNotice,
  appendResumeFallbackNotice,
  applySessionEvent,
  interruptionPart,
  providerDuration,
  replayNestedToolCalls,
} from "./translate.js";
import {
  boundTranscript,
  chargeTranscript,
  forgetRevisedRows,
  forgetRowSize,
} from "./transcript.js";
import { renderToolCall } from "./tool-rendering.js";
import { newSessionState } from "./session-factory.js";
import {
  assertBranchSummaryActive,
  assertSummaryCanFollow,
  beginBranchSummary,
  BranchSwitchCancelledError,
  endBranchSummary,
  navigateBranch,
} from "./branch-switch.js";
import {
  HistoryTargetError,
  lastUserTarget,
  readContentText,
  captureHistoryEntries,
  rememberHistoryLeaf,
  resolveHistoryTarget,
  restoreHistoryLeaf,
} from "./history-target.js";
import {
  abortCancelledCompactionOnStart,
  installAutoCompactionOverride,
  parseAutoCompaction,
  readAutoCompactionSetting,
} from "./compaction-controls.js";

export { newSessionState };
import {
  clientSessionKeys,
  isObject,
  nonBlank,
  sessionCreations,
  sessions,
  type BridgeMessage,
  type BridgeMessagePart,
  type SessionState,
} from "./state.js";
import { extensionDialogBindings } from "./extension-dialogs.js";
import { reportRuntimeDiagnostics } from "./pi-diagnostics.js";
import { recordProviderResponse } from "./provider-limits.js";
import { revisionChanged, stateChanged } from "./observation.js";

const log = createLogger("bridge.pi");

/** Bridge sessions that have been permanently closed by their owner. */
const closingSessions = new WeakSet<SessionState>();

/**
 * Whether this bridge session has been permanently closed.
 * Marked synchronously, before the close's first await, so a prompt still
 * preparing can observe it at its next boundary and never reach Pi.
 */
/** Work refused because the session's permanent close has begun. Answered 409. */
export class SessionClosingError extends Error {
  override readonly name = "SessionClosingError";

  constructor() {
    super("This Pi session is closing; retry once the close completes");
  }
}

/** A policy change a turn in flight stops from applying. The route answers 409. */
export class SessionBusyError extends Error {
  override readonly name = "SessionBusyError";

  constructor() {
    super("The Pi session is already running");
  }
}

export function isSessionClosed(state: SessionState): boolean {
  return closingSessions.has(state);
}

/**
 * Mark a bridge session permanently closed, synchronously.
 *
 * Close calls this before its first await: from here on no prompt
 * is admitted (409), a prompt already preparing settles at its next boundary,
 * and a cold attach in flight refuses to publish. Idempotent.
 */
export function markSessionClosed(state: SessionState): void {
  closingSessions.add(state);
}

/** One in-flight adoption per canonical Pi session file. */
const sessionResumptions = new Map<string, Promise<SessionState>>();

/** One live-catalogue repair per restored bridge session. */
const composerHydrations = new WeakMap<SessionState, Promise<void>>();
/** Empty catalogues are retryable, but not on every 500ms status poll. */
const composerHydrationRetryAfter = new WeakMap<SessionState, number>();

/**
 * Narrow dependency seam for lifecycle tests and HTTP contract fakes.
 *
 * Production never sets this. Tests may replace the expensive SDK construction
 * while still exercising this module's attach ownership, subscription,
 * composer reconciliation and disposal paths.
 */
export interface AgentSessionTestHooks {
  createAgentSession?: (state: SessionState) => Promise<AgentSession>;
  hydrateComposer?: typeof hydrateComposer;
  resolveModel?: typeof resolveModel;
  mcpConfigNeedsRefresh?: typeof mcpConfigNeedsRefresh;
}

let agentSessionTestHooks: AgentSessionTestHooks = {};

export function setAgentSessionTestHooks(hooks: AgentSessionTestHooks | undefined): void {
  agentSessionTestHooks = hooks ?? {};
}

/**
 * Test seam: drop a session's hydration retry deadline.
 *
 * The deadline is `CATALOG_TIMEOUT_MS` in the future, which no test should
 * wait out and none should fake a clock for — `Date.now` is read on the
 * request path here, not through an injectable one.
 */
export function expireComposerHydrationRetryForTests(state: SessionState): void {
  composerHydrationRetryAfter.delete(state);
}

function hydrateComposerForSession(
  composer: SessionState["composer"],
  defaults: ThinkingLevelDefaults | undefined,
  preferredModelIds: readonly string[],
): ReturnType<typeof hydrateComposer> {
  return (agentSessionTestHooks.hydrateComposer ?? hydrateComposer)(
    composer,
    defaults,
    preferredModelIds,
  );
}

function resolveModelForSession(
  modelId: string | undefined,
  preferredModelIds: readonly string[],
): ReturnType<typeof resolveModel> {
  return (agentSessionTestHooks.resolveModel ?? resolveModel)(modelId, preferredModelIds);
}

/**
 * Where a session with no explicit model starts, best first, as
 * `provider/modelId`.
 *
 * Pi's saved default comes first: it is what `/model` writes in a Pi terminal
 * tab and what `pi` itself starts on, so a native tab and a terminal agree.
 * Without it the bridge started on the catalogue's first model, which a login
 * may not be allowed to use. The backend's fallback follows, which only an
 * agent-test profile sharing the host's login receives. Project settings count
 * only when the session trusts the project, the same rule its resources follow.
 * After these, callers use `lastResortModelId` in models.ts: the catalogue's
 * first model, or, when its provider uses a ChatGPT subscription login, the
 * newest ChatGPT-backend model the catalogue offers.
 */
export function defaultModelIds(
  state: Pick<SessionState, "policy" | "readOnly">,
  cwd: string = workingDirectory,
  agentDir: string = agentDirectory() ?? getAgentDir(),
): string[] {
  const ids: string[] = [];
  try {
    const settings = SettingsManager.create(cwd, agentDir, {
      projectTrusted: piResourceLoaderPolicy(state).projectTrusted,
    });
    const provider = settings.getDefaultProvider()?.trim();
    const model = settings.getDefaultModel()?.trim();
    if (provider && model) ids.push(composeModelId(provider, model));
  } catch {
    // Unreadable settings name no default; the fallbacks still apply.
  }
  const fallback = fallbackDefaultModelId();
  if (fallback && !ids.includes(fallback)) ids.push(fallback);
  return ids;
}

/**
 * Re-read Pi's own auto-compaction setting, which the composer toggle shows
 * as its default. Read with the same project trust as `defaultModelIds`; an
 * unreadable file keeps the last value read.
 */
function refreshAutoCompactionSetting(state: SessionState): void {
  const setting = readAutoCompactionSetting(() =>
    SettingsManager.create(workingDirectory, agentDirectory() ?? getAgentDir(), {
      projectTrusted: piResourceLoaderPolicy(state).projectTrusted,
    }),
  );
  if (setting !== undefined && setting !== state.autoCompactionSetting) {
    state.autoCompactionSetting = setting;
    revisionChanged(state);
  }
}

/**
 * Merge a freshly read catalogue into whatever the composer is *now*.
 *
 * The read this result came from is unbounded, and nothing serializes it
 * against the other composer writers: attaching reconciles the selection
 * against the model the turn will really run, `applyComposerPatch` records the
 * user's pick, and Pi's own `thinking_level_changed` echoes the level it
 * clamped to. Assigning the object the read was *derived* from would silently
 * revert whichever of those landed while it was in flight — including the
 * reconciliation that exists precisely so the picker cannot name a model the
 * turn is not running. Only the rows this read is the authority for cross over.
 */
function adoptHydratedComposer(state: SessionState, hydrated: SessionState["composer"]): void {
  const current = state.composer;
  const selectedModelId = current.selectedModelId ?? hydrated.selectedModelId;
  state.composer = {
    ...current,
    models: hydrated.models,
    ...(selectedModelId ? { selectedModelId } : {}),
    selectedReasoningId: current.selectedReasoningId ?? hydrated.selectedReasoningId,
    fastModeAvailable: false,
  };
  revisionChanged(state);
}

/**
 * Put the live model catalogue back into a restored session composer.
 *
 * Persistence deliberately retains only the user's selection: provider auth
 * can change while the bridge is down, so restoring yesterday's model rows
 * would offer models the account can no longer run. That makes the first
 * status/config read after a restart responsible for rehydrating the rows.
 * Sharing the work prevents the backend's parallel projection reads from
 * multiplying SDK availability probes, while the retry deadline prevents an
 * unauthenticated session from probing on every projection poll.
 */
export async function hydrateSessionComposer(
  state: SessionState,
  options: { force?: boolean } = {},
): Promise<void> {
  if (!options.force && state.composer.models.length > 0) return;
  if (!options.force && (composerHydrationRetryAfter.get(state) ?? 0) > Date.now()) {
    return;
  }
  const pending = composerHydrations.get(state);
  if (pending && !options.force) return pending;
  // A forced refresh must not *adopt* an in-flight read. That read started
  // before `/global/refresh-catalog` dropped the catalogue, so it answers with
  // exactly the rows the refresh was asked to replace — and once it lands the
  // session has models again, which is the condition that stops every later
  // unforced hydration from running. The tab would then stay stale until the
  // user refreshed a second time. Wait for it, then read the catalogue afresh.
  const settled = pending?.catch(() => undefined);

  const operation = (async () => {
    if (settled) await settled;
    refreshAutoCompactionSetting(state);
    const hydrated = await hydrateComposerForSession(
      state.composer,
      undefined,
      defaultModelIds(state),
    );
    if (hydrated.models.length === 0) {
      composerHydrationRetryAfter.set(state, Date.now() + CATALOG_TIMEOUT_MS);
      // `piReadiness` reads the retry mark.
      stateChanged(state);
      // An empty list from a read that *failed* is not evidence that the
      // account has no models, and the refresh route has already dropped the
      // cache that would otherwise have absorbed the failure. Emptying a
      // working picker because a provider timed out is worse than leaving it
      // stale for one retry interval.
      if (options.force && !catalogReadFailed() && state.composer.models.length > 0) {
        adoptHydratedComposer(state, hydrated);
      }
      return;
    }
    composerHydrationRetryAfter.delete(state);
    adoptHydratedComposer(state, hydrated);
  })().finally(() => {
    if (composerHydrations.get(state) === operation) composerHydrations.delete(state);
  });
  composerHydrations.set(state, operation);
  return operation;
}

/**
 * Prompt admission for this session, read off the composer hydration the
 * status route has just run, so it costs no extra probe.
 *
 * Locked only when a catalogue read *succeeded* with no models: that is the
 * same verdict `assertAuthenticated` refuses a turn on. A failed read proves
 * nothing, and a session with models is runnable, so both stay unreported.
 * The empty answer is re-read after its retry deadline, so a `/login` made in
 * a terminal unlocks the tab without a send.
 */
export function piReadiness(state: SessionState): NativeAgentReadiness | undefined {
  if (state.composer.models.length > 0) return undefined;
  if (!composerHydrationRetryAfter.has(state) || catalogReadFailed()) return undefined;
  return {
    state: "authentication-required",
    message: NOT_AUTHENTICATED_MESSAGE,
    signIn: PI_SIGN_IN,
  };
}

/**
 * Create a session, or return the one this client key already owns.
 *
 * Idempotent by `clientSessionKey` because the backend retries session
 * creation through a short bridge-startup race: without this, a retry that
 * lands after the first call succeeded would leave the user with two Pi
 * sessions and a tab pointed at only one of them.
 */
export async function createSession(
  clientSessionKey: string | undefined,
  patch: ComposerPatch | undefined,
  policy?: import("@orkestrator/protocol/native-agent").NativeAgentExecutionPolicy,
): Promise<SessionState> {
  if (clientSessionKey) {
    const existingId = clientSessionKeys.get(clientSessionKey);
    const existing = existingId ? sessions.get(existingId) : undefined;
    // A session whose close is in flight is never handed back: the caller
    // would receive an id that is about to disappear. Once the close settles
    // the key is released and a deliberate create gets a new session.
    if (existing && isSessionClosed(existing)) throw new SessionClosingError();
    if (existing) {
      const resolved = resolvePiExecutionPolicy(policy);
      if (policy || resolved.id === "coordinator-read-only") {
        await applyRequestedPolicy(existing, resolved);
      }
      if (resolved.id === "coordinator-read-only" && existing.readOnly !== true) {
        await setSessionReadOnly(existing, true);
      }
      await hydrateSessionComposer(existing);
      return existing;
    }
    const inFlight = sessionCreations.get(clientSessionKey);
    if (inFlight) {
      const existing = await inFlight;
      if (isSessionClosed(existing)) throw new SessionClosingError();
      const resolved = resolvePiExecutionPolicy(policy);
      if (policy || resolved.id === "coordinator-read-only") {
        await applyRequestedPolicy(existing, resolved);
      }
      if (resolved.id === "coordinator-read-only" && existing.readOnly !== true) {
        await setSessionReadOnly(existing, true);
      }
      return existing;
    }
  }

  const work = (async () => {
    const resolved = resolvePiExecutionPolicy(policy);
    const state = newSessionState(clientSessionKey, resolved);
    state.policyPending = !policy;
    // The only session whose whole prompt history this journal has seen: it
    // has no Pi session file yet, so nothing could have prompted it elsewhere.
    // Resume and fork adopt an existing file and keep the default, false.
    state.promptJournalComplete = true;
    // Pi's read-only gate is the enforcement point, and it is read at session
    // construction. A coordinator policy has to set it here rather than
    // through the separate `readOnly` request field, which the coordinator
    // path does not send.
    if (resolved.id === "coordinator-read-only") state.readOnly = true;
    applyComposerPatch(state, patch);
    refreshAutoCompactionSetting(state);
    state.composer = await hydrateComposerForSession(
      state.composer,
      undefined,
      defaultModelIds(state),
    );
    sessions.set(state.id, state);
    if (clientSessionKey) clientSessionKeys.set(clientSessionKey, state.id);
    return state;
  })();

  if (!clientSessionKey) return work;
  sessionCreations.set(clientSessionKey, work);
  try {
    return await work;
  } finally {
    sessionCreations.delete(clientSessionKey);
  }
}

/**
 * Attach a Pi session to this bridge session, reusing an in-flight attach.
 *
 * Without the shared promise this is a check-then-act race: the function reads
 * `state.session`, then awaits a create, so two concurrent callers each see
 * null and each build a session — and each would open its own JSONL file for
 * the same conversation. Attach is reachable from the prompt route, the config
 * route and the explicit attach route, so that race is ordinary concurrency
 * rather than a corner case.
 */
export async function ensureSession(state: SessionState): Promise<AgentSession> {
  if (policyChanges.has(state)) throw new SessionBusyError();
  if (closingSessions.has(state)) throw new SessionClosingError();
  if (state.session) return state.session;
  state.attaching ??= attach(state).finally(() => {
    state.attaching = undefined;
  });
  return state.attaching;
}

/** The skills and prompt templates a built session's resource loader resolved. */
function loadedResources(session: AgentSession): Parameters<typeof noteCapabilityLoad>[2] {
  return {
    skills: session.resourceLoader?.getSkills?.().skills ?? [],
    prompts: session.resourceLoader?.getPrompts?.().prompts ?? [],
  };
}

async function attach(state: SessionState): Promise<AgentSession> {
  // The private skill and template sets this build's resource loader takes
  // (read by `piResourceLoaderPolicy` below); recorded with what it resolved.
  const capabilityResources = effectiveCapabilityResources(state);
  try {
    const session = agentSessionTestHooks.createAgentSession
      ? await agentSessionTestHooks.createAgentSession(state)
      : await createPiAgentSession(state, capabilityResources);

    // Before `publishAttachedSession`, which is where the command list is read:
    // binding is what runs `resources_discover`, so an extension-contributed
    // prompt template only exists on the session afterwards.
    await bindSessionExtensions(state, session);
    applyPiToolPolicy(session, state.policy);
    const published = publishAttachedSession(state, session);
    noteCapabilityLoad(state, capabilityResources, loadedResources(session));
    return published;
  } catch (error) {
    await closePiMcp(state);
    throw error;
  }
}

/**
 * Rebuild an attached session when its tab-scoped MCP credential or its saved
 * MCP configuration changed.
 *
 * Prompt, create, resume and attach all store a possibly rotated `agentMcp`,
 * but a live Pi session's MCP extension keeps whatever connection it was built
 * with. Pi fixes tool registrations at `createAgentSession`, so the only
 * reliable way to move the connection is to detach and let the next
 * `ensureSession` prepare from the new credential. A session with no live
 * runtime is left alone: the next attach prepares it.
 */
export async function reconcileAgentMcp(
  state: SessionState,
  options: { atTurnStart?: boolean } = {},
): Promise<void> {
  if (!state.session) return;
  if (mcpConnectionNeedsRefresh(state)) {
    await detachSession(state);
    return;
  }
  // A saved configuration change is adopted only between turns. The prompt
  // path has already claimed `dispatching` for the turn it is about to start,
  // which is exactly the boundary; any other busy state keeps the current
  // generation, and its tools, until the work finishes.
  const busy =
    state.status === "running" || state.compacting || (!options.atTurnStart && state.dispatching);
  if (busy) return;
  // The read yields, so everything checked above can change underneath it.
  // Another caller may already have detached this generation and started the
  // replacement attach, whose MCP runtime is the one `detachSession` would now
  // close — leaving the new session live without its tools. Only the caller
  // that still sees the generation it read, with no attach in flight, owns
  // the detach.
  const live = state.session;
  if (
    (await (agentSessionTestHooks.mcpConfigNeedsRefresh ?? mcpConfigNeedsRefresh)(state)) &&
    state.session === live &&
    !state.attaching &&
    (options.atTurnStart || (state.status !== "running" && !state.compacting && !state.dispatching))
  ) {
    await detachSession(state);
  }
}

/**
 * Rebuild an attached session whose session-private skill or prompt template
 * set (Agent Capabilities) differs from what the latest prompt named. Pi fixes
 * a session's skills and templates when it builds the resource loader, so the
 * set moves only
 * through a detach, and only at a turn's start, which the prompt path has
 * already claimed. A session with no live runtime takes the set on attach.
 */
export async function reconcileCapabilitySkills(state: SessionState): Promise<void> {
  // An attach in flight read the set when it started; let it publish first.
  await state.attaching?.catch(() => undefined);
  if (!state.session || state.attaching) return;
  if (!capabilitySkillsNeedRebuild(state)) return;
  await detachSession(state);
}

/**
 * What Orkestrator appends to Pi's system prompt: the instructions every
 * provider receives and the GitHub repository's name (not for a read-only
 * coordinator, as on the other providers), then the connected MCP servers' own instructions.
 */
export function piAppendedInstructions(
  state: SessionState,
  repository?: GitHubRepositoryRef,
): string[] {
  const mcp = piMcpInstructions(state);
  const repositoryLine = gitHubRepositoryInstruction(repository);
  return [
    ...(state.policy?.id === "coordinator-read-only"
      ? []
      : [agentSystemInstructions(), ...(repositoryLine ? [repositoryLine] : [])]),
    ...(mcp ? [mcp] : []),
  ];
}

/** Build and reload the actual SDK resources used on every session attach. */
export async function createPiSessionServices(
  state: SessionState,
  options: Omit<
    Parameters<typeof createAgentSessionServices>[0],
    "resourceLoaderOptions" | "resourceLoaderReloadOptions"
  >,
  capabilityResources: CapabilityResourcePaths = effectiveCapabilityResources(state),
): ReturnType<typeof createAgentSessionServices> {
  const loaderPolicy = piResourceLoaderPolicy(state, options.cwd, capabilityResources);
  const settingsManager =
    options.settingsManager ??
    SettingsManager.create(options.cwd, options.agentDir, {
      projectTrusted: loaderPolicy.projectTrusted,
    });
  excludeConfiguredPackages(settingsManager);
  const repository = await readWorkspaceGitHubRepository(options.cwd);
  const services = await createAgentSessionServices({
    ...options,
    settingsManager,
    resourceLoaderOptions: {
      // Project resources can execute arbitrary code or replace built-in tools.
      // Read-only sessions exclude them even inside trusted containers.
      ...loaderPolicy.discovery,
      ...(capabilityResources.skills.length > 0
        ? {
            skillsOverride: preferCapabilitySkills(
              capabilityResources.skills,
              options.cwd,
              options.agentDir ?? getAgentDir(),
            ),
          }
        : {}),
      // Kept after any `APPEND_SYSTEM.md` Pi discovers, which passing
      // `appendSystemPrompt` itself would switch off. Re-run on every reload,
      // after `preparePiMcp`, so it sees this attach's MCP connections.
      appendSystemPromptOverride: (base) => [...base, ...piAppendedInstructions(state, repository)],
      extensionFactories: [
        { name: "orkestrator", factory: approvalExtension(state) },
        { name: "orkestrator-mcp", factory: piMcpExtension(state) },
        // After the gate, so a refused call is never measured.
        { name: "orkestrator-command-changes", factory: commandChangeExtension(state) },
      ],
    },
  });
  await services.resourceLoader.reload({
    resolveProjectTrust: async () => loaderPolicy.projectTrusted,
  });
  return services;
}

async function createPiAgentSession(
  state: SessionState,
  capabilityResources: CapabilityResourcePaths,
): Promise<AgentSession> {
  // Checked before anything expensive: an environment with no authenticated
  // provider must say so, rather than failing inside the first turn the user
  // paid to start.
  await assertAuthenticated();

  await closePiMcp(state);
  const runtime = await modelRuntime();
  const agentDir = agentDirectory() ?? getAgentDir();
  // A session whose policy denies GitHub writes (every graph agent node,
  // item 209) runs its shell commands and MCP servers without the credential.
  const withheld = await piWithheldGitHubCredential(state.policy);
  await preparePiMcp(state, { agentDir });
  const createRuntime = async ({
    cwd,
    agentDir: runtimeAgentDir,
    sessionManager,
    sessionStartEvent,
  }: {
    cwd: string;
    agentDir: string;
    sessionManager: SessionManager;
    sessionStartEvent?: Parameters<typeof createAgentSessionFromServices>[0]["sessionStartEvent"];
  }) => {
    watchSessionFileWrites(state, sessionManager);
    const settingsManager = SettingsManager.create(cwd, runtimeAgentDir, {
      projectTrusted: piResourceLoaderPolicy(state, cwd).projectTrusted,
    });
    // The session's auto-compaction toggle, applied in memory only: Pi's own
    // setter would rewrite the account-wide settings file.
    state.autoCompactionSetting = installAutoCompactionOverride(
      settingsManager,
      () => state.autoCompaction,
    );
    const services = await createPiSessionServices(
      state,
      { cwd, agentDir: runtimeAgentDir, settingsManager, modelRuntime: runtime },
      capabilityResources,
    );
    const preferredModelIds = defaultModelIds(state, cwd, runtimeAgentDir);
    const model = await resolveModelForSession(state.composer.selectedModelId, preferredModelIds);
    state.composer = await hydrateComposerForSession(
      state.composer,
      thinkingDefaults(settingsManager),
      preferredModelIds,
    );
    const created = await createAgentSessionFromServices({
      services,
      sessionManager,
      sessionStartEvent,
      ...(withheld
        ? {
            customTools: withheldShellToolDefinitions(cwd, withheld, {
              commandPrefix: settingsManager.getShellCommandPrefix(),
              shellPath: settingsManager.getShellPath(),
            }),
          }
        : {}),
      ...(model ? { model } : {}),
      thinkingLevel: thinkingLevel(state.composer.selectedReasoningId, model) as never,
    });
    applyPiToolPolicy(created.session, state.policy);
    created.session.setSteeringMode(settingsManager.getSteeringMode());
    created.session.setFollowUpMode(settingsManager.getFollowUpMode());
    if (nonBlank(created.modelFallbackMessage)) {
      state.health.recordNotice({
        message: created.modelFallbackMessage,
        method: "session/modelFallback",
        severity: "warning",
        source: "provider",
      });
    }
    recordExtensionLoadDiagnostics(state, created.extensionsResult);
    return { ...created, services, diagnostics: services.diagnostics };
  };
  const sessionRuntime = await createAgentSessionRuntime(createRuntime, {
    cwd: workingDirectory,
    agentDir,
    sessionManager: sessionManagerFor(state),
  });
  state.runtime = sessionRuntime;
  return sessionRuntime.session;
}

/**
 * Start the extension runtime.
 *
 * Nothing in Pi's extension surface runs until this is called: `session_start`
 * never fires, so `resources_discover` never runs and extension-contributed
 * skills and prompt templates are absent from the command list, and extension
 * errors have no listener and are swallowed. Discarding the create result left
 * every one of those silently off.
 *
 * The UI context bound is Pi's own headless one with its three answerable
 * dialogs (`select`, `confirm`, `input`) routed to interaction cards by their
 * `blockedKind` (`extension-dialogs.ts`). The rest of an `ExtensionUIContext`
 * is a terminal surface — overlays, footers, widgets, raw key handlers — with
 * no counterpart in a session served over HTTP, so it keeps the headless
 * behaviour. `ctx.hasUI` is therefore true.
 */
export async function bindSessionExtensions(
  state: SessionState,
  session: AgentSession,
): Promise<void> {
  try {
    await session.bindExtensions({
      // Not a terminal. `rpc` is the mode Pi's own programmatic host uses.
      mode: "rpc",
      // Dialogs as cards; `ctx.abort()` recorded as the session's interruption.
      ...extensionDialogBindings(state, session),
      onError: (error) => {
        // A command handler that throws is caught by Pi and reported only
        // here; the turn running it needs the failure as its outcome.
        noteCommandError(state, error);
        // Extension paths are absolute and can name a user's home directory,
        // so only the basename is kept; the message is bounded by the recorder.
        const extension = error.extensionPath.split(/[\\/]/).pop() ?? "extension";
        state.health.recordNotice({
          message: `Pi extension ${extension} failed handling ${error.event}`,
          method: `extension/${error.event}`,
          severity: "error",
          source: "provider",
          detail: error.error,
        });
      },
    });
  } catch (error) {
    // A failed bind costs extension commands and resources, not the session.
    // The turn the user is about to send still runs.
    state.health.recordNotice({
      message: "Pi extensions failed to start; extension commands and skills are unavailable",
      method: "session/bindExtensions",
      severity: "error",
      source: "bridge",
      detail: error instanceof Error ? error.message : String(error),
    });
  }
  // What Pi's runtime collected while building this session (Pi 1.6.0+),
  // including an invalid models.json (1.7.0+): reported once each.
  reportRuntimeDiagnostics(state);
}

/**
 * Extensions Pi could not load at all, and packages it could not install, as
 * one notice each.
 *
 * Since Pi 1.5.0 a configured package that fails to install no longer stops
 * the session starting: it is reported only in `warnings`, so without this its
 * extensions would vanish without a trace.
 */
export function recordExtensionLoadDiagnostics(
  state: SessionState,
  result: LoadExtensionsResult | undefined,
): void {
  for (const failure of result?.errors ?? []) {
    state.health.recordNotice({
      message: `Pi extension ${extensionLabel(failure.path)} failed to load`,
      method: "extension/load",
      severity: "error",
      source: "provider",
      ...(failure.error ? { detail: failure.error } : {}),
    });
  }
  for (const warning of result?.warnings ?? []) {
    state.health.recordNotice({
      message: `Pi package ${extensionLabel(warning.path)} could not be installed; its extensions are unavailable`,
      method: "extension/install",
      severity: "warning",
      source: "provider",
      ...(warning.warning ? { detail: warning.warning } : {}),
    });
  }
}

/** The last path segment of an extension path or package source. */
function extensionLabel(pathOrSource: string): string {
  return pathOrSource.split(/[\\/]/).pop() || "extension";
}

function publishAttachedSession(state: SessionState, session: AgentSession): AgentSession {
  // A close can land while createAgentSession is awaiting credentials, resource
  // loading or a session-file open. Never publish a session after its bridge
  // owner has gone away: it would sit outside `sessions`, so neither idle
  // detaching nor shutdown could ever release it.
  if (closingSessions.has(state)) {
    try {
      session.dispose();
    } catch {
      // The state is already closed. Disposal is best-effort, and the attach
      // still fails authoritatively below rather than resurrecting it.
    }
    throw new SessionClosingError();
  }
  state.session = session;
  state.piSessionId = session.sessionId;
  state.sessionFile = session.sessionFile;
  // The one subscription that builds the transcript. Held so detaching can
  // release it: a listener left attached to a disposed session keeps the whole
  // object graph — messages, tools, extension runner — alive.
  state.agentLoopRunning = false;
  state.unsubscribe = session.subscribe((event) => {
    replayRecorder?.frame(state.id, event);
    captureHistoryEntries(state, session.sessionManager);
    applySessionEvent(state, event);
    // After the translator, which moves the context generation.
    followCompactionNotes(state, event, session);
    abortCancelledCompactionOnStart(state, event, session);
    // Every call that ran was already measured in the `tool_result` hook,
    // which precedes this frame. What is left open here never ran.
    if (event.type === "tool_execution_end") {
      discardToolCall(state, event.toolCallId, event.result);
    }
  });
  // A fresh runtime loaded its resources from scratch, so this read is also
  // the reload any refresh deferred while the session was detached or busy.
  state.commandReloadPending = false;
  // The attached list replaces any resource-only preview, and a preview still
  // reading must not publish over it.
  state.commandPreview = undefined;
  readSessionCommandCatalogue(state, session);
  // The catalogue read at create time may have preceded a provider signing in.
  // Re-selecting from the live session is what makes the picker agree with what
  // the turn will actually use.
  if (session.model) {
    state.composer = reconcileComposerSelection(
      state.composer,
      session.model,
      session.thinkingLevel,
    );
  }
  revisionChanged(state);
  return session;
}

export interface CommandRefreshResult {
  outcome: NativeAgentCommandRefreshOutcome;
  message?: string;
}

const RELOAD_DEFERRED_MESSAGE =
  "Pi is busy; its commands reload when the current turn finishes. The previous list is kept until then.";

/**
 * Whether reloading Pi's resources now could disturb work in flight.
 *
 * `AgentSession.reload()` fires `session_shutdown`, invalidates the extension
 * runner the running turn's hooks belong to (including this bridge's approval
 * gate), resets the API provider registry and rebuilds the tool registry. Pi's
 * own terminal refuses `/reload` while `isStreaming` or `isCompacting`
 * (interactive-mode `handleReloadCommand`), so this bridge does too.
 */
function commandReloadBlocked(state: SessionState, session: AgentSession): boolean {
  return (
    state.status === "running" ||
    state.dispatching ||
    state.compacting ||
    Boolean(state.attaching) ||
    session.isIdle === false
  );
}

function boundReload(operation: Promise<CommandRefreshResult>): Promise<CommandRefreshResult> {
  return withTimeout(operation, CATALOG_TIMEOUT_MS, "Pi is still reloading its commands").catch(
    () => ({
      outcome: "failed" as const,
      message: "Pi is still reloading its commands; the previous list is kept.",
    }),
  );
}

/**
 * Reload Pi's resources and re-read the command list, now.
 *
 * Callers have established the session is idle. The operation is published on
 * the state so a prompt arriving meanwhile waits for it rather than being
 * dispatched into a half-rebuilt extension runtime.
 */
function reloadSessionCommands(
  state: SessionState,
  session: AgentSession,
): Promise<CommandRefreshResult> {
  state.commandReloadPending = false;
  const operation: Promise<CommandRefreshResult> = (async (): Promise<CommandRefreshResult> => {
    try {
      await session.reload();
      // Detached mid-reload: the next attach reads a fresh runtime anyway.
      if (state.session !== session) {
        return { outcome: "deferred", message: "Pi reads its commands again on its next attach." };
      }
      noteCapabilityLoad(
        state,
        {
          skills: state.capabilitySkillPathsLoaded ?? [],
          prompts: state.capabilityPromptPathsLoaded ?? [],
          templates: state.capabilityTemplatesLoaded,
        },
        loadedResources(session),
      );
      // A reload rebuilds the tool registry; the session's tool policy must
      // not be widened by it.
      applyPiToolPolicy(session, state.policy);
      return readSessionCommandCatalogue(state, session)
        ? { outcome: "reloaded" }
        : { outcome: "failed", message: "Pi's command list could not be read." };
    } catch (error) {
      markCommandCatalogueStale(state);
      state.health.recordNotice({
        message: "Pi could not reload its resources; the previous command list is kept",
        method: "session/reload",
        severity: "error",
        source: "provider",
        detail: error instanceof Error ? error.message : String(error),
      });
      return {
        outcome: "failed",
        message: "Pi could not reload its commands; the previous list is kept.",
      };
    }
  })().finally(() => {
    if (state.commandReload === operation) state.commandReload = undefined;
  });
  state.commandReload = operation;
  return boundReload(operation);
}

/**
 * Reload one session's commands, or say why that has to wait.
 *
 * Never aborts a turn: a busy session keeps its current list (reported
 * `stale`) and reloads once the turn settles. A detached session is attached,
 * which loads every resource from scratch.
 */
export async function refreshSessionCommands(state: SessionState): Promise<CommandRefreshResult> {
  const inFlight = state.commandReload as Promise<CommandRefreshResult> | undefined;
  if (inFlight) return boundReload(inFlight);
  const session = state.session;
  if (!session) {
    if (state.dispatching || state.attaching) {
      // An attach is already under way and reads the list when it lands.
      return { outcome: "deferred", message: "Pi reads its commands when this session attaches." };
    }
    try {
      await ensureSession(state);
    } catch (error) {
      return {
        outcome: "failed",
        message: error instanceof Error && error.message.trim() ? error.message.trim() : undefined,
      };
    }
    return state.commandCatalogue.status === "ready"
      ? { outcome: "reloaded" }
      : { outcome: "failed", message: "Pi's command list could not be read." };
  }
  if (commandReloadBlocked(state, session)) {
    state.commandReloadPending = true;
    markCommandCatalogueStale(state);
    return { outcome: "deferred", message: RELOAD_DEFERRED_MESSAGE };
  }
  return reloadSessionCommands(state, session);
}

/**
 * Run a reload a busy refresh deferred, if the session is now idle.
 *
 * Called from the points where a session stops being busy. Never rejects.
 */
export async function runDeferredCommandReload(state: SessionState): Promise<void> {
  const session = state.session;
  if (!state.commandReloadPending || !session || state.commandReload) return;
  if (commandReloadBlocked(state, session)) return;
  await reloadSessionCommands(state, session);
}

/** Project-local resource switches passed to Pi's default loader. */
export function projectResourceDiscoveryOptions(
  _enabled = false,
  readOnly = false,
  _approvals?: NativeAgentExecutionPolicy["approvals"],
): {
  noExtensions: boolean;
  noSkills: boolean;
  noPromptTemplates: boolean;
  noContextFiles: boolean;
} {
  // A project extension can replace a built-in tool under the same name. The
  // tool_call hook sees only that name, not the registration that owns it, so
  // a name allowlist is safe only when untrusted registrations were excluded
  // while the SDK built the session. The repository's own skills and prompt
  // templates are kept out by project trust (`projectTrusted`, from the same
  // switch): the pinned SDK then reads only the user's (`~/.pi/agent`,
  // `~/.agents/skills`), which Agent Capabilities delivers into, as every
  // other provider does. A read-only turn loads neither.
  return {
    // Every policy shares this process, including future ask sessions.
    noExtensions: true,
    noSkills: readOnly,
    noPromptTemplates: readOnly,
    // Branch-controlled instructions must not steer a read-only review.
    noContextFiles: readOnly,
  };
}

/**
 * The checkout's skill directories a coordinator reads without trusting the
 * project: Pi's own `.pi/skills` and `.agents/skills`, and `.claude/skills`, so
 * a project that keeps its procedures there is not invisible to a Pi
 * coordinator. Only those that exist, since Pi reports a missing one.
 */
export function coordinatorProjectSkillPaths(cwd: string = workingDirectory): string[] {
  return [
    join(cwd, ".pi", "skills"),
    join(cwd, ".agents", "skills"),
    join(cwd, ".claude", "skills"),
  ].filter((path) => existsSync(path));
}

/** What a session's resource loader discovers, and whether it trusts the project. */
export function piResourceLoaderPolicy(
  state: Pick<
    SessionState,
    "policy" | "readOnly" | "capabilitySkillPaths" | "capabilityPromptPaths" | "capabilityTemplates"
  >,
  cwd: string = workingDirectory,
  privateResources: CapabilityResourcePaths = effectiveCapabilityResources(state),
): {
  discovery: ReturnType<typeof projectResourceDiscoveryOptions> & {
    additionalSkillPaths?: string[];
    promptsOverride?: ReturnType<typeof preferCapabilityPrompts>;
  };
  projectTrusted: boolean;
  capabilityTemplateRevision?: string;
} {
  const discovery = projectResourceDiscoveryOptions(
    state.policy?.projectResources,
    state.readOnly === true,
    state.policy?.approvals,
  );
  if (process.env[ORKESTRATOR_HOME_PROCESS_ENV] === "1") {
    // Home files, including skill bodies, require a fresh machine permission check.
    return { discovery: projectResourceDiscoveryOptions(false, true), projectTrusted: false };
  }
  // A project coordinator loads the user's skills (`~/.pi/agent/skills`,
  // `~/.agents/skills`) and the checkout's, the way the other platforms'
  // coordinators do, while the project stays untrusted and extensions stay
  // off. A Pi skill is markdown the model reads with `read`; the read-only
  // gate admits no tool that could run anything it ships.
  const coordinator =
    state.policy?.id === "coordinator-read-only" &&
    process.env[BRIDGE_EXECUTION_POLICY_ENV] === "coordinator-read-only";
  if (coordinator) {
    return {
      discovery: {
        ...discovery,
        noSkills: false,
        additionalSkillPaths: coordinatorProjectSkillPaths(cwd),
      },
      projectTrusted: state.policy?.projectResources === true,
    };
  }
  // Skills and prompt templates Agent Capabilities delivered to this session
  // alone: per session in the SDK, never written into the shared Pi home
  // (`capability-skills.ts`).
  return {
    discovery: {
      ...discovery,
      ...(privateResources.skills.length > 0
        ? { additionalSkillPaths: privateResources.skills }
        : {}),
      ...(privateResources.templates
        ? {
            promptsOverride: preferCapabilityPrompts(
              privateResources.templates,
              privateResources.prompts,
            ),
          }
        : {}),
    },
    projectTrusted: state.policy?.projectResources === true,
    capabilityTemplateRevision: privateResources.templates?.revision,
  };
}

function applyPiToolPolicy(
  session: AgentSession,
  policy?: import("@orkestrator/protocol/native-agent").NativeAgentExecutionPolicy,
): void {
  if (!policy?.toolPolicy) return;
  const denied = new Set(policy.toolPolicy.deny ?? []);
  const available = session.getAllTools().map((tool) => tool.name);
  const active = policy.toolPolicy.allow
    ? policy.toolPolicy.allow.filter((name) => available.includes(name) && !denied.has(name))
    : available.filter((name) => !denied.has(name));
  session.setActiveToolsByName(active);
}

/** Provider-neutral process authority, matching the other bridges. */
export const BRIDGE_EXECUTION_POLICY_ENV = "ORKESTRATOR_BRIDGE_EXECUTION_POLICY";

/**
 * The policy a coordinator process runs under, whatever the request said.
 *
 * Pi's own gate is per session and rebuilt on every attach, so a session
 * restored after a restart would otherwise come back under whatever policy it
 * was last configured with — including none.
 */
export function coordinatorProcessPolicy(): import("@orkestrator/protocol/native-agent").NativeAgentExecutionPolicy {
  return {
    id: "coordinator-read-only",
    sandbox: "provider",
    approvals: "deny",
    projectResources: false,
    capabilityPolicy: { deny: ["file.write", "file.patch", "shell.mutate", "network"] },
    networkAccess: "restricted",
  };
}

/** What a request's policy is compared against: nothing until the session has a live one. */
export function liveExecutionPolicy(
  state: Pick<SessionState, "policy" | "policyPending">,
): import("@orkestrator/protocol/native-agent").NativeAgentExecutionPolicy | undefined {
  return state.policyPending ? undefined : state.policy;
}

/**
 * Apply a resolved policy from a request to a session that already exists.
 *
 * Narrow-only (H4): the agent this bridge runs can read the bridge token, so a
 * request may only keep a live policy or make it stricter. A real change has to
 * detach, because Pi fixes tool registrations and project resources when it
 * builds the session.
 */
const policyChanges = new WeakSet<SessionState>();

async function applyRequestedPolicy(
  state: SessionState,
  policy: import("@orkestrator/protocol/native-agent").NativeAgentExecutionPolicy,
): Promise<void> {
  if (policyChanges.has(state)) throw new SessionBusyError();
  assertExecutionPolicyNotWidened(liveExecutionPolicy(state), policy);
  if (JSON.stringify(state.policy) !== JSON.stringify(policy)) {
    if (state.status === "running" || state.dispatching) throw new SessionBusyError();
    // Reserve admission before yielding: no replacement may attach with old options.
    policyChanges.add(state);
    state.dispatching = true;
    try {
      // An explicit attach may be constructing a session concurrently. Let it
      // publish, then dispose it, as `setSessionReadOnly` does.
      await state.attaching?.catch(() => undefined);
      await detachSession(state);
      if (isSessionClosed(state)) throw new SessionClosingError();
      // The detach yields. Another request may have narrowed the policy meanwhile.
      assertExecutionPolicyNotWidened(liveExecutionPolicy(state), policy);
      state.policy = policy;
      stateChanged(state);
    } finally {
      state.dispatching = false;
      policyChanges.delete(state);
    }
  }
  state.policyPending = false;
}

export function resolvePiExecutionPolicy(
  policy?: import("@orkestrator/protocol/native-agent").NativeAgentExecutionPolicy,
): import("@orkestrator/protocol/native-agent").NativeAgentExecutionPolicy {
  // Process authority first: a coordinator bridge serves exactly one
  // conversation, so nothing a caller sends may widen what it runs under.
  if (process.env[BRIDGE_EXECUTION_POLICY_ENV] === "coordinator-read-only") {
    return coordinatorProcessPolicy();
  }
  return (
    policy ?? {
      id: "interactive-host",
      sandbox: "provider",
      approvals: "auto-approve",
      projectResources: false,
      networkAccess: "full",
    }
  );
}

/**
 * Change the tool-policy boundary and rebuild any SDK session created under
 * the previous policy.
 *
 * Pi fixes tool registrations when `createAgentSession` runs. Updating only
 * `state.readOnly` would leave repository extensions loaded when a writable
 * preparation session becomes a read-only consolidation session, or leave
 * them unavailable when that same conversation returns to build mode.
 */
export async function setSessionReadOnly(state: SessionState, readOnly: boolean): Promise<void> {
  if ((state.readOnly === true) === readOnly) return;
  state.readOnly = readOnly;
  revisionChanged(state);
  // An explicit attach may be constructing a registry concurrently. Let it
  // publish, then dispose it before the next prompt obtains a session.
  await state.attaching?.catch(() => undefined);
  await detachSession(state);
}

/**
 * Pi's stored thinking-level preferences, as the catalogue's two lookups.
 *
 * These are exactly what `/thinking` writes in a Pi terminal tab, so reading
 * them is what makes one preference serve both surfaces rather than each
 * remembering its own.
 */
function thinkingDefaults(settingsManager: SettingsManager): ThinkingLevelDefaults {
  return {
    perModel: (providerId, modelId) => settingsManager.getModelThinkingLevel(providerId, modelId),
    global: () => settingsManager.getDefaultThinkingLevel(),
  };
}

/**
 * Where Pi persists this session's own transcript.
 *
 * A session that has run before names its file and is reopened, which is what
 * keeps the model's context across a bridge restart. A file that no longer
 * exists degrades to a fresh session rather than a failed attach: a new
 * conversation with the transcript we already hold is a far better outcome
 * than a tab that can never send again. Either way the transcript says so,
 * because the model no longer remembers what the user can still read.
 */
export function sessionManagerFor(state: SessionState): SessionManager {
  const directory = sessionDirectory();
  if (state.sessionFile) {
    try {
      // Pi opens a missing or empty file as a fresh session without throwing.
      // An unused session has a path before Pi writes its first conversation.
      // Report lost context only when the bridge has evidence of prior activity.
      const hasHistory = (statSync(state.sessionFile, { throwIfNoEntry: false })?.size ?? 0) > 0;
      const manager = SessionManager.open(state.sessionFile, directory, workingDirectory);
      restoreHistoryLeaf(state, manager);
      if (hasHistory) state.resumeFallbackFile = undefined;
      if (
        !hasHistory &&
        state.resumeFallbackFile !== state.sessionFile &&
        (state.messages.length > 0 || state.promptSequence > 0)
      ) {
        state.resumeFallbackFile = state.sessionFile;
        log.warn("session.resume-fell-back", { sessionId: state.id });
        appendResumeFallbackNotice(state);
      }
      return manager;
    } catch (error) {
      log.warn("session.resume-fell-back", {
        sessionId: state.id,
        error: formatLogError(error, { message: false }),
      });
      state.sessionFile = undefined;
      appendResumeFallbackNotice(state);
    }
  }
  return SessionManager.create(workingDirectory, directory);
}

const watchedSessionManagers = new WeakSet<SessionManager>();

/**
 * Raise the lost-write advisory when Pi cannot write its session file.
 *
 * Pi 1.5 appends every entry through `SessionManager._persist` (declared in
 * its types; `_appendEntry` calls it). When that throws (disk full, quota, a
 * read-only or vanished directory) Pi takes the entry back out of memory and
 * rethrows, so the session it resumes never had it. Mid-run the throw fails
 * the run: Pi's `handleRunFailure` emits an error response, whose own write
 * throws again, and the prompt rejects with the file system's error. A model
 * or name change rejects its route instead. Neither says the conversation is
 * now incomplete, so the bridge says it here, where the write fails, whichever
 * path wrote. Synchronous and non-throwing until the rethrow, because it runs
 * inside Pi's own event listener; the error is rethrown unchanged, so Pi's
 * rollback and failure handling stay Pi's.
 */
export function watchSessionFileWrites(state: SessionState, manager: SessionManager): void {
  if (watchedSessionManagers.has(manager)) return;
  const persist = manager._persist;
  // A release without it degrades to no advisory; `sdk-session.test.ts` pins it.
  if (typeof persist !== "function") return;
  watchedSessionManagers.add(manager);
  manager._persist = (entry) => {
    try {
      persist.call(manager, entry);
    } catch (error) {
      if (!state.lostWriteNoticed) {
        log.warn("session.write-lost", {
          sessionId: state.id,
          error: formatLogError(error, { message: false }),
        });
      }
      appendLostWriteNotice(state);
      throw error;
    }
  };
}

/**
 * The approval gate, as a Pi extension.
 *
 * Registered inline rather than discovered, because it is this bridge's own
 * policy and must not be something a workspace can switch off. `tool_call` is
 * allowed to be async, which is the only reason a gate that waits for a human
 * can exist at all.
 */
function approvalExtension(state: SessionState): (pi: ExtensionAPI) => void {
  return (pi) => {
    pi.on("tool_call", async (event) => {
      // Recorded in the shape the replay suite routes back to the approval gate.
      replayRecorder?.frame(state.id, {
        type: "tool_call",
        toolCallId: event.toolCallId,
        toolName: event.toolName,
        input: event.input,
      });
      const decision = await requestToolApproval(
        state,
        event.toolCallId,
        event.toolName,
        event.input,
      );
      return decision.block ? { block: true, reason: decision.reason } : undefined;
    });
    // Pi 1.6.1+: every provider HTTP response, errors and retries included.
    pi.on("after_provider_response", (event, ctx) => {
      recordProviderResponse(state, event, ctx.model?.provider);
    });
  };
}

/**
 * Release the Pi session without touching the bridge session.
 *
 * Called on idle detach and on shutdown. The transcript, journal and session
 * file all survive, so the next request re-attaches transparently — and
 * because the file survives, it re-attaches to the *same* conversation.
 */
export async function detachSession(state: SessionState): Promise<void> {
  const session = state.session;
  const runtime = state.runtime;
  const unsubscribe = state.unsubscribe;
  if (session) captureHistoryEntries(state, session.sessionManager);
  state.pendingHistoryPromptId = undefined;
  state.pendingHistoryResponse = undefined;
  state.historyMessages?.clear();
  state.session = null;
  state.runtime = undefined;
  state.unsubscribe = undefined;
  // The runtime summary now reads `detached`, with no MCP servers.
  stateChanged(state);
  unsubscribe?.();
  await closePiMcp(state);
  if (runtime) {
    await runtime.dispose().catch(() => undefined);
    return;
  }
  if (!session) return;
  try {
    session.dispose();
  } catch {
    // Disposal is best-effort. A session that refuses to release its listeners
    // must not stop the sweep releasing every other session behind it.
  }
}

/**
 * Permanently close a bridge session, including an attach still in flight.
 *
 * Idle detaching deliberately does not use this path: an idle session is meant
 * to attach again. Close does, because a session removed from the registry has
 * no future owner. Marking it before the first await closes the cold-attach
 * race; awaiting the shared attach gives the late session a chance to observe
 * the mark and dispose itself before this function returns.
 */
export async function closeSession(state: SessionState): Promise<void> {
  markSessionClosed(state);
  await state.attaching?.catch(() => undefined);
  await detachSession(state);
}

export interface ComposerPatch {
  modelId?: string;
  reasoningId?: string;
  persistDefaults?: boolean;
  /** The auto-compaction toggle (`parameterValues.autoCompaction`). */
  autoCompaction?: boolean;
}

export function parseComposerPatch(body: unknown): ComposerPatch | undefined {
  if (!isObject(body)) return undefined;
  const patch: ComposerPatch = {};
  if (nonBlank(body.modelId)) patch.modelId = body.modelId.trim();
  if (nonBlank(body.model)) patch.modelId ??= body.model.trim();
  if (nonBlank(body.reasoningId)) patch.reasoningId = body.reasoningId.trim();
  // `reasoningEffort` is the spelling the backend actually sends on
  // `/session/create` and on every prompt; `effort` is the shorter one the
  // config route uses. Reading only the first two dropped the composer's
  // thinking level on every dispatched turn, and — because a patch carrying a
  // model resets the reasoning selection to whatever was parsed here — reset it
  // to undefined as well. The ACP bridge accepts all three spellings for the
  // same reason.
  if (nonBlank(body.reasoningEffort)) patch.reasoningId ??= body.reasoningEffort.trim();
  if (nonBlank(body.effort)) patch.reasoningId ??= body.effort.trim();
  if (typeof body.persistDefaults === "boolean") patch.persistDefaults = body.persistDefaults;
  const autoCompaction = parseAutoCompaction(body.parameterValues);
  if (autoCompaction !== undefined) patch.autoCompaction = autoCompaction;
  return Object.keys(patch).length > 0 ? patch : undefined;
}

/**
 * Apply a composer selection to the bridge state.
 *
 * Recorded here and pushed to the live session by {@link applyComposerToSession},
 * which is async because setting a model validates its auth. Splitting the two
 * keeps this callable from the synchronous prompt path, where the selection has
 * to be recorded before the turn is claimed.
 */
export function applyComposerPatch(state: SessionState, patch: ComposerPatch | undefined): boolean {
  if (!patch) return false;
  let changed = false;
  if (patch.persistDefaults === true) state.persistComposerDefaults = true;
  if (patch.modelId && patch.modelId !== state.composer.selectedModelId) {
    state.composer = {
      ...state.composer,
      selectedModelId: patch.modelId,
      // A model change invalidates the reasoning selection unless the caller
      // sent one alongside: thinking levels are per-model, so carrying the old
      // id over would send a level the new model marks unsupported.
      selectedReasoningId: patch.reasoningId,
    };
    changed = true;
  } else if (patch.reasoningId && patch.reasoningId !== state.composer.selectedReasoningId) {
    state.composer = { ...state.composer, selectedReasoningId: patch.reasoningId };
    changed = true;
  }
  // Read live by the settings override, so an attached session follows it
  // from Pi's next compaction check without re-attaching.
  if (patch.autoCompaction !== undefined && patch.autoCompaction !== state.autoCompaction) {
    state.autoCompaction = patch.autoCompaction;
    changed = true;
  }
  if (changed) revisionChanged(state);
  return changed;
}

/**
 * Push the recorded composer selection onto the attached session.
 *
 * Best-effort by design: a model the runtime rejects (its provider signed out
 * between the picker and the send) leaves the session on the model it already
 * had, which still runs, rather than failing a turn the user has already sent.
 */
export async function applyComposerToSession(state: SessionState): Promise<void> {
  const session = state.session;
  if (!session) return;
  const model = await resolveModelForSession(
    state.composer.selectedModelId,
    defaultModelIds(state),
  );
  const persist = state.persistComposerDefaults === true;
  state.persistComposerDefaults = false;
  if (
    model &&
    (persist || session.model?.id !== model.id || session.model?.provider !== model.provider)
  ) {
    await session.setModel(model as never, { persist }).catch(() => undefined);
  }
  // `off` is a level like any other here — Pi's own `ThinkingLevel` includes it,
  // and skipping it made "Off" the one selection in the picker that could never
  // be applied.
  // `resolveModel` falls back when a persisted or requested id is stale. A
  // failed `setModel` also leaves the session on its previous model. In both
  // cases the live session is authoritative: using `model` here would clamp
  // thinking against a model the turn is not actually going to run.
  const actualModel = session.model ?? model;
  const requestedLevel = thinkingLevel(state.composer.selectedReasoningId, actualModel);
  const availableLevels = session.getAvailableThinkingLevels();
  const level = availableLevels.includes(requestedLevel as never)
    ? requestedLevel
    : (availableLevels[0] ?? requestedLevel);
  if (persist || session.thinkingLevel !== level)
    session.setThinkingLevel(level as never, { persist });

  // Echo what Pi will really run. An unknown selection can execute a preferred
  // model or lastResortModelId (the first available model, except for a ChatGPT
  // subscription login's newest available backend model). A failed setModel
  // keeps the previous model. The picker, transcript and usage must agree.
  const reconciled = reconcileComposerSelection(state.composer, actualModel, session.thinkingLevel);
  if (
    reconciled.selectedModelId !== state.composer.selectedModelId ||
    reconciled.selectedReasoningId !== state.composer.selectedReasoningId
  ) {
    state.composer = reconciled;
    revisionChanged(state);
  }
}

/** What a list that ran out of time answers. Fixed, because it reaches the user. */
export const SESSION_LIST_TIMEOUT_MESSAGE = "Pi took too long to read its session history";

let sessionListTimeoutMs = CATALOG_TIMEOUT_MS;
let lastSessionListRead: Promise<unknown> | undefined;

export function setSessionListTimeoutForTests(timeoutMs?: number): void {
  sessionListTimeoutMs = timeoutMs ?? CATALOG_TIMEOUT_MS;
}

/** Settles once the latest read has stopped, including one a timeout gave up on. */
export async function sessionListReadSettledForTests(): Promise<void> {
  await lastSessionListRead?.catch(() => undefined);
}

/**
 * Sessions this workspace can be resumed into.
 *
 * Scoped to `cwd` so the picker offers this environment's own history rather
 * than every session the user has ever run on this machine.
 */
export async function listResumableSessions(): Promise<NativeAgentResumeEntry[]> {
  const read = new AbortController();
  const work = readResumableSessions(read.signal);
  lastSessionListRead = work;
  try {
    return await withTimeout(work, sessionListTimeoutMs, SESSION_LIST_TIMEOUT_MESSAGE);
  } catch (error) {
    read.abort();
    // A timeout is not an empty history. The route says so; the user would
    // otherwise see no sessions and no reason.
    if (error instanceof TimeoutError) throw error;
    log.warn("session-list.failed", { error: formatLogError(error, { message: false }) });
    return [];
  }
}

async function readResumableSessions(signal: AbortSignal): Promise<NativeAgentResumeEntry[]> {
  // Asked of Pi rather than derived: its default directory's name is its own.
  const directory = SessionManager.create(workingDirectory, sessionDirectory()).getSessionDir();
  const stamp = await sessionFilesStamp(directory);
  signal.throwIfAborted();
  const cached = cachedSessionList(directory, stamp);
  if (cached) return cached;
  // The ceiling may expire while the files are stamped. A read given up on
  // must not go on to parse every session file with nobody waiting for it.
  signal.throwIfAborted();

  const listed = await listNewestSessions(directory, signal);
  const entries = listed.map((info) => {
    // An `@` mention's reference is for the agent; a row shows the mention.
    // Folded before the cuts below, which would leave a partial reference.
    const firstMessage = foldMentionReferences(info.firstMessage ?? "").trim();
    return {
      // The *path* is the resume handle: two sessions can share an id across
      // session directories, and `SessionManager.open` takes a path.
      sessionId: info.path,
      ...(info.name?.trim() ? { title: info.name.trim() } : {}),
      ...(isDate(info.created) ? { createdAt: info.created.toISOString() } : {}),
      ...(isDate(info.modified) ? { updatedAt: info.modified.toISOString() } : {}),
      status: "idle" as const,
      ...(firstMessage ? { detail: firstMessage.slice(0, 200) } : {}),
      ...(info.parentSessionPath ? { parentId: info.parentSessionPath } : {}),
      ...(info.parentSessionPath
        ? { branchLabel: info.name?.trim() || firstMessage.slice(0, 80) || "Fork" }
        : {}),
    };
  });
  rememberSessionList(directory, stamp, entries);
  return entries;
}

function isDate(value: Date | undefined): value is Date {
  return value !== undefined && Number.isFinite(value.getTime());
}

/**
 * The newest `MAX_RESUME_ENTRIES` sessions, read from each file's header and
 * tail (`session-headers.ts`) rather than through `SessionManager.list`, which
 * reads every file in full. A file in a format the header reader does not
 * recognise hands the whole list to Pi's own reader.
 */
async function listNewestSessions(
  directory: string,
  signal: AbortSignal,
): Promise<ListedSession[]> {
  // Pi filters by working directory only for a session directory it was given.
  const cwd = sessionDirectory() === undefined ? undefined : workingDirectory;
  try {
    const listed = await listSessionsFromHeaders({
      directory,
      cwd,
      limit: MAX_RESUME_ENTRIES,
      signal,
    });
    return listed.sessions.slice(0, MAX_RESUME_ENTRIES);
  } catch (error) {
    if (!(error instanceof UnrecognisedSessionFormat)) throw error;
    log.info("session-list.read-by-pi", { reason: error.reason });
  }
  signal.throwIfAborted();
  const listed = await SessionManager.list(workingDirectory, sessionDirectory(), undefined, signal);
  return listed.slice(0, MAX_RESUME_ENTRIES);
}

/**
 * The directory a resume handle is allowed to name.
 *
 * The session list (`session-headers.ts`, or `SessionManager.list` as its
 * fallback) only ever hands out paths from here, so this is where every
 * legitimate handle comes from.
 */
function resumableSessionRoot(): string {
  return sessionDirectory() ?? join(agentDirectory() ?? getAgentDir(), "sessions");
}

/**
 * Confine a resume handle to Pi's own session directory.
 *
 * The handle is a filesystem path rather than an opaque id, and it arrives
 * over HTTP. Passed through unchecked, `SessionManager.open` will read any
 * JSONL-parseable file into a rendered transcript, and — because it "preserves
 * the explicit path" for a file that does not exist yet — will happily create
 * and write a session anywhere this process can write. Neither is something a
 * resume needs, so both are refused here rather than trusted to the caller.
 *
 * Resolved through `realpath` so a symlink inside the session directory cannot
 * point out of it, and required to already exist: a resume names a
 * conversation that happened, and `POST /session/create` is the route for one
 * that has not.
 */
export async function assertResumableSessionFile(sessionFile: string): Promise<string> {
  const root = resumableSessionRoot();
  const requested = resolve(root, sessionFile);
  let real: string;
  let rootReal: string;
  try {
    rootReal = await realpath(root);
    real = await realpath(requested);
  } catch {
    throw new Error("That Pi session file does not exist");
  }
  if (real !== rootReal && !real.startsWith(rootReal.endsWith(sep) ? rootReal : rootReal + sep)) {
    throw new Error("That Pi session file is outside this environment's session directory");
  }
  const info = await stat(real).catch(() => undefined);
  if (!info?.isFile()) throw new Error("That Pi session file does not exist");
  return real;
}

/**
 * Adopt an existing Pi session file as a new bridge session, replaying it.
 *
 * The replay is best-effort and deliberately so. A resumed conversation whose
 * history could not be rendered is still a working session — Pi retains its own
 * context regardless of what this transcript shows — so a failed replay
 * degrades to an empty transcript rather than a failed resume.
 */
export async function resumeSession(
  sessionFile: string,
  patch: ComposerPatch | undefined,
  policy?: import("@orkestrator/protocol/native-agent").NativeAgentExecutionPolicy,
): Promise<SessionState> {
  const resolved = await assertResumableSessionFile(sessionFile);
  // One JSONL file, one bridge session. Two live `AgentSession`s appending to
  // the same file interleave their entries, which corrupts the branch
  // structure Pi resumes and forks from — so a repeat resume adopts the
  // session that already owns the file.
  for (const existing of sessions.values()) {
    const ownedFile = existing.sessionFile;
    if (!ownedFile) continue;
    // Restored and SDK-created sessions may retain /var while `realpath`
    // resolves the requested file through macOS's /private/var alias.
    const sameFile =
      ownedFile === resolved ||
      ownedFile === sessionFile ||
      (await realpath(ownedFile).catch(() => undefined)) === resolved;
    if (sameFile) {
      if (isSessionClosed(existing)) throw new SessionClosingError();
      if (policy) await applyRequestedPolicy(existing, resolvePiExecutionPolicy(policy));
      applyComposerPatch(existing, patch);
      existing.lastAccessed = Date.now();
      return existing;
    }
  }

  // The scan above and the eventual insertion are separated by a catalogue
  // await. Share that whole adoption window, otherwise two concurrent resume
  // requests both see no owner and create distinct sessions that later append
  // to the same JSONL file.
  const inFlight = sessionResumptions.get(resolved);
  if (inFlight) {
    const existing = await inFlight;
    if (isSessionClosed(existing)) throw new SessionClosingError();
    if (policy) await applyRequestedPolicy(existing, resolvePiExecutionPolicy(policy));
    applyComposerPatch(existing, patch);
    existing.lastAccessed = Date.now();
    return existing;
  }

  const work = (async () => {
    const state = newSessionState(undefined, resolvePiExecutionPolicy(policy));
    state.policyPending = !policy;
    state.sessionFile = resolved;
    applyComposerPatch(state, patch);
    refreshAutoCompactionSetting(state);
    state.composer = await hydrateComposerForSession(
      state.composer,
      undefined,
      defaultModelIds(state),
    );
    hydrateHistory(state);
    await overlayCommandChanges(state);
    sessions.set(state.id, state);
    return state;
  })();
  sessionResumptions.set(resolved, work);
  try {
    return await work;
  } finally {
    if (sessionResumptions.get(resolved) === work) sessionResumptions.delete(resolved);
  }
}

/**
 * Fork a session at one of its messages.
 *
 * Every fork goes through `AgentSessionRuntime.fork`, preserving Pi's
 * extension hooks. A prompt is cut before (Pi returns its text as an editable
 * draft); a response is kept with its tool results (`resolveHistoryTarget`).
 *
 * `messageId` is a transcript message id or a Pi entry id. A fork with no id
 * branches at the newest user message, which is what "fork from here" means on
 * a session nobody scrolled. An id that names no message on the active branch
 * is refused: falling back to the newest message forked the wrong turns.
 */
export async function forkSession(
  state: SessionState,
  messageId: string | undefined,
): Promise<SessionState & { forkDraft?: string }> {
  const session = await ensureSession(state);
  const target = messageId?.trim()
    ? resolveHistoryTarget(state, session, messageId)
    : lastUserTarget(session);
  if (messageId?.trim() && !target) throw new HistoryTargetError();
  if (!target) throw new Error("This session has no user message to fork from");
  const entryId = target.entryId;
  const forked = newSessionState(undefined, state.policy);
  forked.sessionFile = state.sessionFile;
  forked.composer = structuredClone(state.composer);
  try {
    await ensureSession(forked);
    const runtime = forked.runtime;
    if (!runtime) throw new Error("Pi session runtime is unavailable for forking");
    forked.unsubscribe?.();
    forked.unsubscribe = undefined;
    forked.session = null;
    const outcome = await runtime.fork(entryId, { position: target.position });
    if (outcome.cancelled) throw new Error("Pi cancelled the session fork");
    await bindSessionExtensions(forked, runtime.session);
    publishAttachedSession(forked, runtime.session);
    resetRenderedHistory(forked);
    hydrateHistory(forked);
    await overlayCommandChanges(forked, { inheritFrom: state.piSessionId });
    sessions.set(forked.id, forked);
    return outcome.selectedText
      ? Object.assign(forked, { forkDraft: outcome.selectedText })
      : forked;
  } catch (error) {
    await detachSession(forked);
    throw error;
  }
}

/**
 * Move the active leaf to a prior entry and rehydrate the authoritative branch.
 *
 * `summarize` asks Pi to summarize the branch being left first (a model call,
 * so only on request; see `branch-switch.ts`). The session is claimed for the
 * whole switch, so no prompt can start on the branch being left while Pi
 * moves off it.
 */
export async function navigateSessionHistory(
  state: SessionState,
  messageOrEntryId: string,
  position: "before" | "at" = "before",
  options: { summarize?: boolean } = {},
): Promise<{ summarized: boolean }> {
  if (
    state.status === "running" ||
    state.dispatching ||
    state.compacting ||
    state.commandReload !== undefined ||
    state.promptClaim !== undefined
  ) {
    throw new SessionBusyError();
  }
  // Claimed before the first await, as the compact route does: a cold attach
  // yields, and a prompt must not slip into it.
  state.dispatching = true;
  // A rewind or a branch switch changes the context the next turn sees. Moved
  // before the attempt: a failed one costs at most one full goal carrier
  // (network-bytes 2032).
  noteContextRewritten((state.contextGeneration ??= newContextGeneration()));
  const run = options.summarize ? beginBranchSummary(state) : undefined;
  let stopped = false;
  try {
    const session = await ensureSession(state).catch((error: unknown) => {
      assertBranchSummaryActive(run);
      throw error;
    });
    assertBranchSummaryActive(run);
    // A branch switch names an entry of another branch, which no row shows.
    const target =
      resolveHistoryTarget(state, session, messageOrEntryId)?.entryId ??
      (session.sessionManager.getEntry(messageOrEntryId.trim())
        ? messageOrEntryId.trim()
        : undefined);
    if (!target) throw new HistoryTargetError();
    if (run && position === "at") assertSummaryCanFollow(session.sessionManager.getEntry(target));
    const { summaryEntryId } = await navigateBranch(session, target, run);
    // Tree navigation edits user/custom messages by stopping at their parent.
    // Branch selection must retain the selected leaf, including reply-less
    // prompts. A summary is Pi's new leaf, a child of the selected entry, and
    // moving past it would drop it from the branch.
    if (position === "at" && !summaryEntryId && session.sessionManager.getLeafId() !== target) {
      session.sessionManager.branch(target);
      session.refreshContext();
    }
    // In memory only until a prompt appends under it; the render below and every
    // later reopen of the file read it from here.
    rememberHistoryLeaf(state, session.sessionManager);
    resetRenderedHistory(state);
    hydrateHistory(state);
    await overlayCommandChanges(state);
    return { summarized: summaryEntryId !== undefined };
  } catch (error) {
    stopped = error instanceof BranchSwitchCancelledError;
    throw error;
  } finally {
    state.dispatching = false;
    state.lastAccessed = Date.now();
    if (run) endBranchSummary(state, run, stopped);
    await runDeferredCommandReload(state);
  }
}

export async function setSessionTitle(state: SessionState, title: string): Promise<void> {
  const session = await ensureSession(state);
  session.setSessionName(title);
  state.title = title;
  revisionChanged(state);
}

/**
 * Forget the rendered transcript before it is rebuilt from another branch.
 *
 * A different history then starts at index 0 again, so the transcript epoch
 * moves and every position, page cursor and token from before expires.
 */
export function resetRenderedHistory(state: SessionState): void {
  state.messages = [];
  // A different history now starts at index 0 again; old positions must expire,
  // and so must the rows noted as revised against the old one.
  state.transcriptEpoch = (state.transcriptEpoch ?? 0) + 1;
  forgetRevisedRows(state);
  state.droppedMessages = 0;
  state.droppedParts = 0;
  state.transcriptTruncated = false;
  state.openTextParts.clear();
  state.toolInputs.clear();
  state.pendingCommandChanges?.clear();
  state.toolCallRows?.clear();
  state.shellCallers?.clear();
  state.historyMessages?.clear();
  state.historyEntries?.clear();
  state.pendingHistoryPromptId = undefined;
  state.pendingHistoryResponse = undefined;
  state.currentAssistantMessageId = undefined;
  state.turnOpenedAssistantRow = undefined;
  state.uncheckedTranscriptBytes = 0;
  // The advisory was a row of the history just dropped; a write lost from the
  // rebuilt one is reported again.
  state.lostWriteNoticed = false;
}

/**
 * Rebuild the rendered transcript from Pi's own session file.
 *
 * Synchronous on purpose: `SessionManager` reads the file eagerly, so there is
 * no await to hide, and keeping it synchronous means a resume cannot interleave
 * with a live turn writing into the same transcript.
 */
function hydrateHistory(state: SessionState): void {
  const file = state.sessionFile;
  if (!file) return;
  let manager: SessionManager;
  try {
    manager = SessionManager.open(file, sessionDirectory(), workingDirectory);
  } catch {
    return;
  }
  restoreHistoryLeaf(state, manager);
  state.piSessionId = manager.getSessionId();
  const name = manager.getSessionName();
  if (name?.trim()) state.title = name.trim();

  let selectedModelId = state.composer.selectedModelId;
  for (const entry of manager.getBranch()) {
    if (entry.type === "model_change") {
      selectedModelId = boundedModelId(entry.provider, entry.modelId) ?? selectedModelId;
    }
    appendHistoricEntry(state, entry, selectedModelId);
    // The turn that ended on this entry was interrupted: the same row the
    // live turn wrote (`appendTurnInterruption`).
    const interrupted = state.interruptedEntries?.get(entry.id);
    if (interrupted) {
      const messageId = randomBytes(12).toString("hex");
      const part = interruptionPart({ source: interrupted }, messageId, entryCreatedAt(entry));
      pushMessage(state, "assistant", part.content, [part], part.createdAt!, messageId);
    }
  }
  boundTranscript(state);
  revisionChanged(state);
}

/**
 * Append a replayed boundary or status row as its own message.
 *
 * Its own message rather than a part on the previous one: these sit *between*
 * turns, and folding one into the assistant message above it would claim the
 * agent said it.
 */
function appendHistoricNotice(
  state: SessionState,
  entry: SessionEntry,
  part:
    | { type: "compaction"; content: string; compactedTokensBefore?: number }
    | {
        type: "status";
        content: string;
        severity: "info" | "warning" | "error";
      },
): void {
  const messageId = randomBytes(12).toString("hex");
  pushMessage(
    state,
    "assistant",
    part.content,
    [{ ...part, sourcePartId: `${messageId}:0`, sourceMessageId: messageId } as BridgeMessagePart],
    entryCreatedAt(entry),
    messageId,
  );
}

/**
 * When an entry was written, as a row's `createdAt`.
 *
 * A replayed row is one Pi entry, as a live row is one model response, so
 * stamping it with the replay time would give a resumed session's every row
 * the same moment.
 */
function entryCreatedAt(entry: SessionEntry): string {
  const time = Date.parse(entry.timestamp);
  return Number.isFinite(time) ? new Date(time).toISOString() : new Date().toISOString();
}

/**
 * Render one persisted session entry.
 *
 * The message entries carry the conversation, and the rest carry what happened
 * *to* it: a compaction boundary the model no longer remembers past, a branch
 * summary, a model or thinking-level change mid-session. Those are exactly the
 * things a resumed transcript was missing — a user who returns to a compacted
 * session and sees an unbroken history has been shown something false, and the
 * live path now records all of them, so replaying only messages made a resumed
 * transcript disagree with the one it was reproducing.
 *
 * `label` and `session_info` entries stay out: they are naming, not history.
 * `usage` entries (a cache-warm refresh's token spend) stay out too: they are
 * accounting, and `getSessionStats` already counts them. `context_edit` entries
 * change what the model sees without changing the conversation — Pi's own UI
 * keeps showing the edited entries — so the transcript does the same.
 */
function appendHistoricEntry(
  state: SessionState,
  entry: SessionEntry,
  selectedModelId: string | undefined,
): void {
  switch (entry.type) {
    case "compaction":
      appendHistoricNotice(state, entry, {
        type: "compaction",
        content: entry.summary,
        compactedTokensBefore: entry.tokensBefore,
      });
      return;
    case "branch_summary":
      if (entry.summary) {
        appendHistoricNotice(state, entry, {
          type: "status",
          content: `Branch summary: ${entry.summary}`,
          severity: "info",
        });
      }
      return;
    case "model_change": {
      const model = `${entry.provider}/${entry.modelId}`;
      if (model !== "/") {
        appendHistoricNotice(state, entry, {
          type: "status",
          content: `Model changed to ${model}`,
          severity: "info",
        });
      }
      return;
    }
    case "thinking_level_change":
      if (entry.thinkingLevel) {
        appendHistoricNotice(state, entry, {
          type: "status",
          content: `Thinking level changed to ${entry.thinkingLevel}`,
          severity: "info",
        });
      }
      return;
    case "custom":
    case "custom_message":
    case "label":
    case "session_info":
    case "usage":
    case "context_edit":
      return;
    case "message":
      break;
  }
  const message = entry.message;

  if (message.role === "user") {
    const text = readContentText(message.content);
    if (text) pushMessage(state, "user", text, [], entryCreatedAt(entry), entry.id);
    return;
  }
  if (message.role === "toolResult") {
    applyHistoricToolResult(state, message);
    return;
  }
  if (message.role !== "assistant") return;

  const messageId = entry.id;
  const parts: BridgeMessagePart[] = [];
  let content = "";
  const blocks = Array.isArray(message.content) ? message.content : [];
  for (const block of blocks) {
    if (block.type === "text" && block.text) {
      content += block.text;
      parts.push({
        type: "text",
        content: block.text,
        sourcePartId: `${messageId}:${parts.length}`,
        sourceMessageId: messageId,
      });
    } else if (block.type === "thinking" && block.thinking) {
      parts.push({
        type: "thinking",
        content: block.thinking,
        sourcePartId: `${messageId}:${parts.length}`,
        sourceMessageId: messageId,
      });
    } else if (block.type === "toolCall") {
      const rendered = renderToolCall({
        toolName: block.name || "tool",
        input: block.arguments,
      });
      parts.push({
        type: "tool-invocation",
        content: rendered.toolTitle ?? rendered.toolName,
        sourcePartId: `${messageId}:${parts.length}`,
        sourceMessageId: messageId,
        // Keyed on the call id when the entry kept one, so a tool result
        // entry later in the branch patches the right card.
        toolUseId: block.id || `${messageId}:tool:${parts.length}`,
        toolName: rendered.toolName,
        toolTitle: rendered.toolTitle,
        ...(rendered.toolArgs ? { toolArgs: rendered.toolArgs } : {}),
        ...(rendered.toolDiff ? { toolDiff: rendered.toolDiff } : {}),
        // Replayed history is settled by definition. A result entry may refine
        // this to a failure; nothing can make it pending again.
        toolState: "success",
      });
    }
  }
  if (parts.length > 0) {
    pushMessage(
      state,
      "assistant",
      content,
      parts,
      entryCreatedAt(entry),
      messageId,
      // The model Pi recorded for this response, as the live row showed it.
      responseModelId(message) ?? selectedModelId,
    );
  }
}

/**
 * Fold a persisted tool-result message onto the card that requested it.
 *
 * Pi stores the call and its result as separate entries, so without this a
 * resumed transcript shows every tool as having produced nothing.
 */
function applyHistoricToolResult(state: SessionState, message: ToolResultMessage): void {
  const toolCallId = message.toolCallId;
  const rendered = renderToolCall({
    // `toolName` is required by Pi's ToolResultMessage type; it is not a
    // best-effort field inferred from the corresponding call.
    toolName: message.toolName,
    input: {},
    result: message,
    isError: message.isError === true,
  });
  for (let index = state.messages.length - 1; index >= 0; index -= 1) {
    for (const part of state.messages[index]!.parts) {
      if (part.type !== "tool-invocation" || part.toolUseId !== toolCallId) continue;
      if (rendered.toolOutput !== undefined) part.toolOutput = rendered.toolOutput;
      if (rendered.toolError !== undefined) part.toolError = rendered.toolError;
      part.toolState = rendered.toolError === undefined ? "success" : "failure";
      const durationMs = providerDuration(message.durationMs);
      if (durationMs !== undefined) part.toolDurationMs = durationMs;
      replayNestedToolCalls(state.messages[index]!, toolCallId, message.nestedCalls);
      // A rebuild, not a revision readers hold: only the bound must re-measure.
      forgetRowSize(state, state.messages[index]!);
      return;
    }
  }
}

function pushMessage(
  state: SessionState,
  role: "user" | "assistant",
  content: string,
  parts: BridgeMessagePart[],
  createdAt: string,
  messageId = randomBytes(12).toString("hex"),
  modelId?: string,
): void {
  const message: BridgeMessage = {
    id: messageId,
    role,
    content,
    parts:
      parts.length > 0 || !content
        ? parts
        : [
            {
              type: "text",
              content,
              sourcePartId: `${messageId}:0`,
              sourceMessageId: messageId,
            },
          ],
    createdAt,
    ...(modelId ? { modelId } : {}),
  };
  state.messages.push(message);
  chargeTranscript(state, Buffer.byteLength(JSON.stringify(message)));
}
