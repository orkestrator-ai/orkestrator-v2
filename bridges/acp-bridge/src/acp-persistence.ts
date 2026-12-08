import { parseCapabilityPluginBindings } from "@orkestrator/protocol/node/capability-session-plugin";
import { promises as fs } from "node:fs";
import { RuntimeHealthRecorder } from "@orkestrator/protocol/runtime-health";
import {
  hasMeasuredChanges,
  parseMeasuredWorkspaceChange,
} from "@orkestrator/protocol/node/command-change-journal";
import { effectiveExecutionPolicy } from "./acp-policy.js";
import {
  interruptionNoticeText,
  isNativeAgentCostSource,
  isNativeAgentExecutionPolicy,
  parseNativeAgentInterruption,
  type NativeAgentComposerState,
  type NativeAgentExecutionPolicy,
} from "@orkestrator/protocol/native-agent";
import {
  emptyComposerState,
  mergeComposerCatalog,
  normalizeAcpSessionConfig,
  parsePersistedAcpSessionConfig,
  parsePersistedComposerState,
  type AcpNormalizedSessionConfig,
} from "./session-config.js";
import { parsePersistedAcpTurnUsage } from "./usage.js";
import { restoreSessionCost } from "./acp-usage-cost.js";
import { acpSignInEpoch } from "./acp-credentials.js";
import {
  AcpProcess,
  HttpError,
  MAX_MESSAGE_TEXT_BYTES,
  MAX_MESSAGES,
  MAX_PARTS_PER_MESSAGE,
  MAX_PROMPT_JOURNAL,
  MAX_PERSISTED_GROK_INTERJECTION_BYTES,
  MAX_SESSIONS,
  MAX_STATE_FILE_BYTES,
  MAX_STRUCTURED_RESULT_BYTES,
  MAX_STRUCTURED_RESULTS,
  MAX_TOOL_DIFF_BYTES,
  MAX_TOOL_ID_BYTES,
  MAX_TOOL_INLINE_FILE_BYTES,
  MAX_TOOL_NAME_BYTES,
  MAX_TOOL_OUTPUT_BYTES,
  MAX_TOOL_PATH_BYTES,
  MAX_TOOL_TITLE_BYTES,
  RPC_TIMEOUT_MS,
  catalogCache,
  clientSessionKeys,
  isObject,
  provider,
  rememberCatalog,
  sessions,
  stateFile,
  workingDirectory,
  type BridgeMessage,
  type BridgeMessagePart,
  type BridgeToolDiff,
  type JsonObject,
  type PersistedUsage,
  type PromptJournalEntry,
  type SessionState,
} from "./acp-context.js";
import {
  MAX_GROK_INTERJECTION_JOURNAL,
  setGrokInterjectionJournal,
  type GrokInterjectionJournalEntry,
} from "./grok-interjection.js";
import { indexActiveSubagentsFromTranscript, restoreCursorTodosFromMessages } from "./acp-tools.js";
import { boundedModelId } from "./acp-rows.js";
import { reconcileStaleToolParts } from "./acp-reconciliation.js";
import { restorePersistedCommands } from "./acp-commands.js";
import {
  boundTranscript,
  boundedString,
  boundedToolArguments,
  sessionTitle,
  truncateUtf8,
} from "./acp-transcript.js";
import { createLogger, formatLogError } from "@orkestrator/protocol/logger";

const log = createLogger("bridge.acp");

/**
 * How long an Antigravity model list is reused. Its catalogue depends on the
 * account, so it comes from a probe child rather than the shared catalogue,
 * and a probe is a whole agent start and teardown; a picker that asks several
 * times in a row reuses one answer instead (efficiency 1003, B-9). A change in
 * the recorded sign-in state (`acpSignInEpoch`) ends the reuse at once.
 */
export const ANTIGRAVITY_MODEL_REUSE_MS = 30_000;
/** At most one entry: the last successful, non-empty listing. */
let reusableAntigravityModels:
  { models: NativeAgentComposerState["models"]; listedAt: number; signInEpoch: number } | undefined;

async function antigravityModels(
  signal?: AbortSignal,
): Promise<NativeAgentComposerState["models"]> {
  const reusable = reusableAntigravityModels;
  const age = Date.now() - (reusable?.listedAt ?? 0);
  if (
    reusable &&
    reusable.signInEpoch === acpSignInEpoch() &&
    age >= 0 &&
    age < ANTIGRAVITY_MODEL_REUSE_MS
  ) {
    return reusable.models;
  }
  reusableAntigravityModels = undefined;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const {
      composer: { models },
      signInEpoch,
    } = await probeCatalog(signal);
    if (signInEpoch !== acpSignInEpoch()) continue;
    if (models.length > 0) {
      reusableAntigravityModels = { models, listedAt: Date.now(), signInEpoch };
    }
    return models;
  }
  throw new HttpError(503, "Antigravity sign-in state changed during model discovery");
}

export async function listNormalizedModels(
  signal?: AbortSignal,
): Promise<NativeAgentComposerState["models"]> {
  if (provider === "antigravity") return antigravityModels(signal);
  const live = mergeComposerCatalog(provider, [
    ...(catalogCache ? [catalogCache] : []),
    ...[...sessions.values()].map((state) => state.sessionConfig.composer),
  ]);
  if (live.length > 0) return live;
  try {
    const probed = await probeCatalog(signal);
    return probed.composer.models;
  } catch {
    return [];
  }
}

interface CatalogProbeResult {
  composer: NativeAgentComposerState;
  signInEpoch: number;
}

let catalogProbe: Promise<CatalogProbeResult> | undefined;

async function probeCatalog(signal?: AbortSignal): Promise<CatalogProbeResult> {
  if (provider !== "antigravity" && catalogCache && catalogCache.models.length > 0)
    return { composer: catalogCache, signInEpoch: acpSignInEpoch() };
  if (catalogProbe) return catalogProbe;
  const operation = (async () => {
    let child: AcpProcess | undefined;
    try {
      child = new AcpProcess();
      await child.initialize(signal);
      const created = await child.request(
        "session/new",
        {
          cwd: workingDirectory,
          additionalDirectories: [],
          mcpServers: child.configuredMcpServers(),
        },
        RPC_TIMEOUT_MS,
        signal,
      );
      const sessionConfig = normalizeAcpSessionConfig(provider, created);
      rememberCatalog(sessionConfig.composer);
      if (isObject(created) && typeof created.sessionId === "string") {
        child.notify("session/cancel", { sessionId: created.sessionId });
      }
      // The RPC has recorded its sign-in outcome. Preserve that epoch across
      // teardown, which can overlap another child's sign-in response.
      return { composer: sessionConfig.composer, signInEpoch: acpSignInEpoch() };
    } finally {
      await child?.close();
    }
  })();
  catalogProbe = operation;
  try {
    return await operation;
  } finally {
    catalogProbe = undefined;
  }
}

/**
 * Composer configuration is a cache in front of the agent's own catalogue: the
 * next `session/load` re-normalizes it. Malformed configuration therefore
 * resets *that* session's composer and nothing else. Throwing here would take
 * out the whole state file — every other session's transcript and, worse, its
 * prompt journal, which is what keeps a resubmitted requestId from dispatching
 * twice.
 */
export function restoreSessionConfig(candidate: JsonObject): AcpNormalizedSessionConfig {
  if (candidate.sessionConfig !== undefined) {
    const restored = parsePersistedAcpSessionConfig(provider, candidate.sessionConfig);
    if (restored) return restored;
    log.warn("state.session-config-reset");
    return emptySessionConfig();
  }
  if (candidate.composer !== undefined) {
    const composer = parsePersistedComposerState(provider, candidate.composer);
    if (composer) return { ...emptySessionConfig(), composer };
    log.warn("state.composer-reset");
  }
  return emptySessionConfig();
}

/**
 * Re-validate persisted usage through the same parser that accepted it live, so
 * a hand-edited or truncated state file cannot put arbitrary numbers into the
 * panel. Anything unrecognised restores as "no usage reported yet".
 */
export function restorePersistedUsage(value: unknown): PersistedUsage | null {
  if (!isObject(value)) return null;
  const turn = parsePersistedAcpTurnUsage(value.turn);
  const cost = restoreSessionCost(value.cost);
  if (
    (!turn && !cost) ||
    typeof value.updatedAt !== "string" ||
    !Number.isFinite(Date.parse(value.updatedAt))
  ) {
    return null;
  }
  return {
    turn: turn ?? {},
    ...(cost ? { cost } : {}),
    ...(Array.isArray(value.turns)
      ? {
          turns: value.turns.slice(-20).flatMap((candidate) => {
            if (!isObject(candidate) || typeof candidate.turnId !== "string") return [];
            const turnId = candidate.turnId.trim().slice(0, 256);
            if (!turnId) return [];
            const entry: NonNullable<PersistedUsage["turns"]>[number] = { turnId };
            // Restored so a turn kept across a restart is still dated by when
            // it ran, not by when the reattached session republishes it.
            if (
              typeof candidate.revision === "number" &&
              Number.isSafeInteger(candidate.revision) &&
              candidate.revision > 0
            )
              entry.revision = candidate.revision;
            if (typeof candidate.at === "string" && candidate.at) entry.at = candidate.at;
            for (const key of [
              "costUsd",
              "inputTokens",
              "outputTokens",
              "cacheReadTokens",
              "cacheWriteTokens",
              "reasoningTokens",
              "totalTokens",
              "durationMs",
              "apiDurationMs",
            ] as const) {
              if (
                key === "costUsd" &&
                !cost &&
                ("lastTurnCostUsdTicks" in value ||
                  "sessionCostUsdTicks" in value ||
                  turn?.costUsdTicks !== undefined ||
                  turn?.costUsdTicksUnknown)
              )
                continue;
              const number = candidate[key];
              if (typeof number === "number" && Number.isFinite(number) && number >= 0) {
                entry[key] = number;
              }
            }
            if (entry.costUsd !== undefined && isNativeAgentCostSource(candidate.costSource)) {
              entry.costSource = candidate.costSource;
            }
            if (typeof candidate.requestId === "string") {
              entry.requestId = candidate.requestId.slice(0, 256);
            }
            if (typeof candidate.modelId === "string") {
              entry.modelId = candidate.modelId.slice(0, 256);
            }
            return [entry];
          }),
        }
      : {}),
    ...(Number.isSafeInteger(value.lastTurnTokens) && Number(value.lastTurnTokens) >= 0
      ? { lastTurnTokens: Number(value.lastTurnTokens) }
      : {}),
    ...(Number.isSafeInteger(value.sessionTokens) && Number(value.sessionTokens) >= 0
      ? { sessionTokens: Number(value.sessionTokens) }
      : {}),
    ...(typeof value.modelId === "string" ? { modelId: value.modelId.slice(0, 1_024) } : {}),
    ...(Number.isSafeInteger(value.durationMs) && Number(value.durationMs) >= 0
      ? { durationMs: Number(value.durationMs) }
      : {}),
    updatedAt: value.updatedAt,
  };
}

const FAIL_CLOSED_LEGACY_POLICY: NativeAgentExecutionPolicy = {
  id: "interactive-host",
  sandbox: "provider",
  approvals: "deny",
  projectResources: false,
  toolPolicy: { deny: ["write", "edit", "apply_patch", "shell"] },
  networkAccess: "restricted",
  note: "Restored from legacy ACP state without a policy; restrictions defaulted closed.",
};

export function restorePersistedPolicy(value: unknown): NativeAgentExecutionPolicy {
  if (isNativeAgentExecutionPolicy(value)) {
    // A persisted permissive policy must not survive into a coordinator
    // process, which is exactly what a restart would otherwise restore.
    return effectiveExecutionPolicy(structuredClone(value)) ?? structuredClone(value);
  }
  return structuredClone(FAIL_CLOSED_LEGACY_POLICY);
}

export function emptySessionConfig(): AcpNormalizedSessionConfig {
  // `emptyComposerState()` rather than a spread of the shared constant: a
  // shallow copy would alias its `models` and `modes` arrays across sessions.
  return {
    composer: emptyComposerState(),
    wire: { configOptions: [], availableModeIds: {}, usesSetModel: false },
  };
}

/**
 * Persisted state is a cache of transcripts, not a source of truth. Refusing to
 * start on a damaged file would be unrecoverable: only a running bridge ever
 * rewrites it, so the environment's bridge would fail on every subsequent start
 * until a human deleted the file. Quarantine it and start clean instead.
 */
export async function restorePersistedState(): Promise<void> {
  try {
    await loadPersistedState();
  } catch (error) {
    sessions.clear();
    clientSessionKeys.clear();
    log.warn("state.discarded", { error: formatLogError(error, { stack: false }) });
    const file = stateFile;
    if (!file) return;
    await fs
      .rename(file, `${file}.corrupt-${process.pid}`)
      .catch(() => fs.rm(file, { force: true }).catch(() => undefined));
  }
}

export async function loadPersistedState(): Promise<void> {
  const file = stateFile;
  if (!file) return;
  let bytes: Buffer;
  try {
    const stat = await fs.stat(file);
    if (stat.size > MAX_STATE_FILE_BYTES) throw new Error("ACP persisted state is too large");
    bytes = await fs.readFile(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(bytes.toString("utf8"));
  } catch {
    throw new Error("ACP persisted state is malformed");
  }
  if (
    !isObject(parsed) ||
    parsed.version !== 3 ||
    parsed.provider !== provider ||
    !Array.isArray(parsed.sessions)
  ) {
    throw new Error("ACP persisted state is incompatible");
  }
  const restored: SessionState[] = [];
  for (const candidate of parsed.sessions.slice(0, MAX_SESSIONS)) {
    if (
      !isObject(candidate) ||
      typeof candidate.id !== "string" ||
      typeof candidate.acpSessionId !== "string" ||
      !Array.isArray(candidate.messages)
    )
      continue;
    const bindings = parseCapabilityPluginBindings(candidate.capabilityPlugins);
    if (
      candidate.capabilityPlugins !== undefined &&
      (!Array.isArray(candidate.capabilityPlugins) ||
        bindings.length !== candidate.capabilityPlugins.length)
    )
      continue;
    const messages = candidate.messages
      .flatMap((message) => {
        const normalized = normalizeBridgeMessage(message);
        return normalized ? [normalized] : [];
      })
      .slice(-MAX_MESSAGES);
    const usage = restorePersistedUsage(candidate.usage);
    // A session persisted by an older build's fatal transcript trim is healed
    // rather than restored. Trimming an interactive turn is no longer a
    // failure, `boundTranscript` below re-applies the bound to whatever was
    // persisted, and the status is otherwise unclearable: the tab renders it as
    // a connection failure whose only control reads the same state back.
    const healed =
      candidate.status === "error" &&
      typeof candidate.error === "string" &&
      candidate.error.endsWith("output exceeded the transcript limit");
    const state: SessionState = {
      id: candidate.id.slice(0, 128),
      ...(typeof candidate.clientSessionKey === "string"
        ? { clientSessionKey: candidate.clientSessionKey.slice(0, 512) }
        : {}),
      acpSessionId: candidate.acpSessionId.slice(0, 512),
      ...(provider === "grok" && bindings.length ? { capabilityPlugins: bindings } : {}),
      status: healed || candidate.status === "idle" ? "idle" : "error",
      ...(!healed && typeof candidate.error === "string"
        ? { error: candidate.error.slice(0, 4_000) }
        : {}),
      messages,
      activeSubagentToolIds: new Set(),
      activeSubagentDescriptors: new Map(),
      subagentLimitExceeded: candidate.subagentLimitExceeded === true,
      subagentToolIds: new Map(),
      cursorTodos: restoreCursorTodosFromMessages(messages),
      historyMessageIds: new Map(),
      child: null,
      revision: Number.isSafeInteger(candidate.revision) ? Number(candidate.revision) : 0,
      structured: new Map(
        Array.isArray(candidate.structured)
          ? candidate.structured
              .filter(
                (entry): entry is [string, unknown] =>
                  isStringTuple(entry) &&
                  Buffer.byteLength(JSON.stringify(entry[1])) <= MAX_STRUCTURED_RESULT_BYTES,
              )
              .slice(-MAX_STRUCTURED_RESULTS)
          : [],
      ),
      promptJournal: new Map(),
      grokInterjectionJournal: new Map(),
      approvals: new Map(),
      interactions: new Map(),
      outputTruncated: false,
      uncheckedTranscriptBytes: 0,
      currentTurnOutput: null,
      promptSequence: 0,
      droppedMessages:
        Number.isSafeInteger(candidate.droppedMessages) && Number(candidate.droppedMessages) >= 0
          ? Number(candidate.droppedMessages)
          : 0,
      droppedParts:
        Number.isSafeInteger(candidate.droppedParts) && Number(candidate.droppedParts) >= 0
          ? Number(candidate.droppedParts)
          : 0,
      transcriptTruncated:
        candidate.transcriptTruncated === true ||
        (Number.isSafeInteger(candidate.droppedMessages) &&
          Number(candidate.droppedMessages) > 0) ||
        (Number.isSafeInteger(candidate.droppedParts) && Number(candidate.droppedParts) > 0),
      sessionConfig: restoreSessionConfig(candidate),
      policy: restorePersistedPolicy(candidate.policy),
      policyPending: true,
      // The boundary outlives the process that recorded it: the next child is
      // spawned lazily from this state, so losing it would restore a review
      // session as permissive.
      ...(typeof candidate.readOnly === "boolean" ? { readOnly: candidate.readOnly } : {}),
      dispatching: false,
      historyReplay: false,
      // Drift and notices describe a process that is gone. A restored session
      // starts clean and re-observes whatever the agent still sends.
      health: new RuntimeHealthRecorder(),
      ...(usage ? { usage } : {}),
      // Shown as stale until the live agent re-reports; `commandsLive` stays
      // unset, so these rows never authorize running a command.
      ...(Array.isArray(candidate.availableCommands)
        ? (() => {
            const restored = restorePersistedCommands(candidate.availableCommands);
            return {
              availableCommands: restored.commands,
              ...(restored.truncated || candidate.commandsTruncated === true
                ? { commandsTruncated: true }
                : {}),
            };
          })()
        : {}),
      ...(Number.isSafeInteger(candidate.commandsRevision) &&
      Number(candidate.commandsRevision) >= 0
        ? { commandsRevision: Number(candidate.commandsRevision) }
        : {}),
      // Re-sanitized rather than trusted from disk, like the command rows.
      ...(sessionTitle(candidate.title) ? { title: sessionTitle(candidate.title) } : {}),
    };
    // `absent` trusts the restored journal to hold every id this session ever
    // took, so any doubt about the record leaves it incomplete: no flag (an
    // older bridge, a `session/load` adoption, or a write that already knew
    // it was incomplete), an entry dropped below, a truncated session id, or
    // a second record for the same id.
    let journalComplete =
      candidate.promptJournalComplete === true &&
      Array.isArray(candidate.promptJournal) &&
      candidate.promptJournal.length <= MAX_PROMPT_JOURNAL &&
      candidate.id.length <= 128 &&
      !sessions.has(state.id);
    if (Array.isArray(candidate.promptJournal)) {
      for (const rawEntry of candidate.promptJournal.slice(-MAX_PROMPT_JOURNAL)) {
        if (!isObject(rawEntry) || typeof rawEntry.requestId !== "string") {
          journalComplete = false;
          continue;
        }
        const journalState = rawEntry.state;
        if (
          journalState !== "prepared" &&
          journalState !== "accepted" &&
          journalState !== "completed" &&
          journalState !== "failed" &&
          journalState !== "ambiguous"
        ) {
          journalComplete = false;
          continue;
        }
        if (rawEntry.requestId.length > 512) journalComplete = false;
        const entry: PromptJournalEntry = {
          requestId: rawEntry.requestId.slice(0, 512),
          state:
            journalState === "prepared" || journalState === "accepted" ? "ambiguous" : journalState,
          acceptedAt: Number.isSafeInteger(rawEntry.acceptedAt) ? Number(rawEntry.acceptedAt) : 0,
          ...((journalState === "completed" || journalState === "failed") &&
          typeof rawEntry.terminalError === "string" &&
          rawEntry.terminalError
            ? { terminalError: rawEntry.terminalError.slice(0, 500) }
            : {}),
        };
        state.promptJournal.set(entry.requestId, entry);
      }
    }
    if (journalComplete) state.promptJournalComplete = true;
    if (Array.isArray(candidate.grokInterjectionJournal)) {
      let retainedBytes = 0;
      for (const rawEntry of candidate.grokInterjectionJournal.slice(
        -MAX_GROK_INTERJECTION_JOURNAL,
      )) {
        if (!isObject(rawEntry)) continue;
        const stateValue = rawEntry.state;
        if (
          typeof rawEntry.requestId !== "string" ||
          typeof rawEntry.expectedRunId !== "string" ||
          typeof rawEntry.inputDigest !== "string" ||
          !/^[a-f0-9]{64}$/.test(rawEntry.inputDigest) ||
          (stateValue !== "prepared" &&
            stateValue !== "queued" &&
            stateValue !== "delivered" &&
            stateValue !== "ambiguous")
        ) {
          continue;
        }
        const entry: GrokInterjectionJournalEntry = {
          requestId: rawEntry.requestId.slice(0, 512),
          expectedRunId: rawEntry.expectedRunId.slice(0, 512),
          inputDigest: rawEntry.inputDigest,
          state: stateValue === "prepared" || stateValue === "queued" ? "ambiguous" : stateValue,
          createdAt: Number.isSafeInteger(rawEntry.createdAt) ? Number(rawEntry.createdAt) : 0,
          updatedAt: Number.isSafeInteger(rawEntry.updatedAt) ? Number(rawEntry.updatedAt) : 0,
        };
        const bytes = Buffer.byteLength(JSON.stringify(entry));
        if (retainedBytes + bytes > MAX_PERSISTED_GROK_INTERJECTION_BYTES) continue;
        retainedBytes += bytes;
        setGrokInterjectionJournal(state.grokInterjectionJournal, entry);
      }
    }
    indexActiveSubagentsFromTranscript(state);
    boundTranscript(state);
    rememberCatalog(state.sessionConfig.composer);
    restored.push(state);
    sessions.set(state.id, state);
    if (state.clientSessionKey) clientSessionKeys.set(state.clientSessionKey, state.id);
  }
  for (const state of restored) {
    // A child from a dead ACP process cannot still report through this bridge.
    reconcileStaleToolParts(state, true);
  }
}
export function normalizeBridgeMessage(value: unknown): BridgeMessage | null {
  if (!(
    isObject(value) &&
    typeof value.id === "string" &&
    (value.role === "user" || value.role === "assistant") &&
    typeof value.content === "string" &&
    Array.isArray(value.parts) &&
    typeof value.createdAt === "string"
  ))
    return null;
  const messageId = value.id.slice(0, 256);
  const modelId = boundedModelId(value.modelId);
  return {
    id: messageId,
    role: value.role,
    content: truncateUtf8(value.content, MAX_MESSAGE_TEXT_BYTES),
    parts: value.parts.slice(-MAX_PARTS_PER_MESSAGE).flatMap((part, index) => {
      const normalized = normalizeBridgePart(part, index, messageId);
      return normalized ? [normalized] : [];
    }),
    createdAt: value.createdAt.slice(0, 64),
    ...(modelId ? { modelId } : {}),
  };
}

export function normalizeBridgePart(
  value: unknown,
  index: number,
  messageId: string,
): BridgeMessagePart | null {
  if (!isObject(value)) return null;
  const sourcePartId =
    typeof value.sourcePartId === "string"
      ? value.sourcePartId.slice(0, 1024)
      : `${messageId}:${index}`;
  const sourceMessageId =
    typeof value.sourceMessageId === "string" ? value.sourceMessageId.slice(0, 256) : messageId;
  const createdAt =
    typeof value.createdAt === "string" && Number.isFinite(Date.parse(value.createdAt))
      ? value.createdAt.slice(0, 64)
      : undefined;

  if (value.type === "text" || value.type === "reasoning" || value.type === "thinking") {
    const content =
      typeof value.content === "string"
        ? value.content
        : typeof value.text === "string"
          ? value.text
          : undefined;
    if (content === undefined) return null;
    const parentTaskUseId = boundedString(value.parentTaskUseId, MAX_TOOL_ID_BYTES)?.trim();
    return {
      type: value.type === "reasoning" ? "thinking" : value.type,
      content: truncateUtf8(content, MAX_MESSAGE_TEXT_BYTES),
      sourcePartId,
      sourceMessageId,
      ...(createdAt ? { createdAt } : {}),
      ...(parentTaskUseId ? { parentTaskUseId } : {}),
    };
  }

  if (value.type === "retry") {
    const content = boundedString(value.content, MAX_TOOL_TITLE_BYTES);
    if (content === undefined) return null;
    const interrupted = value.toolState !== "success" && value.toolState !== "failure";
    return {
      type: "retry",
      content: interrupted
        ? "Provider temporarily unavailable, automatic retry interrupted by restart"
        : content,
      toolState: interrupted ? "failure" : (value.toolState as "success" | "failure"),
      sourcePartId,
      sourceMessageId,
      ...(createdAt ? { createdAt } : {}),
    };
  }

  if (value.type === "status") {
    const interruption = parseNativeAgentInterruption(value.interruption);
    const content = interruption
      ? interruptionNoticeText(interruption)
      : boundedString(value.content, MAX_TOOL_TITLE_BYTES);
    if (!content) return null;
    const severity =
      value.severity === "info" || value.severity === "warning" || value.severity === "error"
        ? value.severity
        : undefined;
    return {
      type: "status",
      content,
      ...(severity ? { severity } : {}),
      ...(interruption ? { interruption } : {}),
      sourcePartId,
      sourceMessageId,
      ...(createdAt ? { createdAt } : {}),
    };
  }

  if (value.type === "compaction") {
    const compactionId = boundedString(value.compactionId, MAX_TOOL_ID_BYTES)?.trim();
    if (!compactionId || typeof value.content !== "string") return null;
    // One still running when the process stopped never finishes: nothing will
    // report it again, so it is shown as ended rather than as live work.
    const settled = value.toolState === "success" || value.toolState === "failure";
    const toolError = settled ? boundedString(value.toolError, MAX_TOOL_TITLE_BYTES) : undefined;
    return {
      type: "compaction",
      content: truncateUtf8(value.content, MAX_MESSAGE_TEXT_BYTES),
      toolState: settled ? (value.toolState as "success" | "failure") : "failure",
      ...(settled
        ? toolError
          ? { toolError }
          : {}
        : { toolError: "Compaction interrupted by a restart" }),
      compactionId,
      sourcePartId,
      sourceMessageId,
      ...(createdAt ? { createdAt } : {}),
    };
  }

  if (value.type === "file") {
    const content = boundedString(value.content, MAX_TOOL_PATH_BYTES);
    if (!content) return null;
    const fileUrl = boundedString(value.fileUrl, MAX_TOOL_PATH_BYTES);
    return {
      type: "file",
      content,
      ...(fileUrl ? { fileUrl } : {}),
      sourcePartId,
      sourceMessageId,
      ...(createdAt ? { createdAt } : {}),
    };
  }

  if (value.type !== "tool-invocation" || typeof value.toolUseId !== "string") return null;
  const toolUseId = truncateUtf8(value.toolUseId, MAX_TOOL_ID_BYTES);
  if (!toolUseId) return null;
  const toolState =
    value.toolState === "success" || value.toolState === "failure" || value.toolState === "pending"
      ? value.toolState
      : undefined;
  const agentState =
    value.agentState === "active" ||
    value.agentState === "finished" ||
    value.agentState === "failed"
      ? value.agentState
      : undefined;
  const toolOutput = boundedString(value.toolOutput, MAX_TOOL_OUTPUT_BYTES);
  const toolError = boundedString(value.toolError, MAX_TOOL_OUTPUT_BYTES);
  const commandFailureCode =
    typeof value.commandFailureCode === "number" &&
    Number.isInteger(value.commandFailureCode) &&
    value.commandFailureCode !== 0
      ? value.commandFailureCode
      : undefined;
  const toolDiff = normalizeBridgeToolDiff(value.toolDiff);
  // Held to the journal's bounds, so a restored badge and a reloaded one agree.
  const commandChanges = parseMeasuredWorkspaceChange(value.commandChanges);
  const toolName = boundedString(value.toolName, MAX_TOOL_NAME_BYTES);
  const toolTitle = boundedString(value.toolTitle, MAX_TOOL_TITLE_BYTES);
  const parentTaskUseId = boundedString(value.parentTaskUseId, MAX_TOOL_ID_BYTES)?.trim();
  return {
    type: "tool-invocation",
    content: boundedString(value.content, MAX_TOOL_TITLE_BYTES) ?? "Tool call",
    sourcePartId,
    sourceMessageId,
    toolUseId,
    ...(toolName ? { toolName } : {}),
    ...(isObject(value.toolArgs) ? { toolArgs: boundedToolArguments(value.toolArgs) } : {}),
    ...(toolState ? { toolState } : {}),
    ...(agentState ? { agentState } : {}),
    ...(toolTitle ? { toolTitle } : {}),
    ...(toolOutput !== undefined ? { toolOutput } : {}),
    ...(toolError !== undefined ? { toolError } : {}),
    ...(commandFailureCode !== undefined ? { commandFailureCode } : {}),
    ...(toolDiff ? { toolDiff } : {}),
    ...(commandChanges && hasMeasuredChanges(commandChanges) ? { commandChanges } : {}),
    ...(parentTaskUseId ? { parentTaskUseId } : {}),
    ...(createdAt ? { createdAt } : {}),
  };
}

export function normalizeBridgeToolDiff(value: unknown): BridgeToolDiff | undefined {
  if (!isObject(value)) return undefined;
  const filePath = boundedString(value.filePath, MAX_TOOL_PATH_BYTES);
  const rawBefore = typeof value.before === "string" ? value.before : undefined;
  const rawAfter = typeof value.after === "string" ? value.after : undefined;
  const keepInline =
    Buffer.byteLength(rawBefore ?? "") <= MAX_TOOL_INLINE_FILE_BYTES &&
    Buffer.byteLength(rawAfter ?? "") <= MAX_TOOL_INLINE_FILE_BYTES;
  const before = keepInline ? rawBefore : undefined;
  const after = keepInline ? rawAfter : undefined;
  const additions =
    Number.isSafeInteger(value.additions) && Number(value.additions) >= 0
      ? Number(value.additions)
      : undefined;
  const deletions =
    Number.isSafeInteger(value.deletions) && Number(value.deletions) >= 0
      ? Number(value.deletions)
      : undefined;
  const diff = boundedString(value.diff, MAX_TOOL_DIFF_BYTES);
  if (
    !filePath &&
    additions === undefined &&
    deletions === undefined &&
    before === undefined &&
    after === undefined &&
    diff === undefined
  )
    return undefined;
  return {
    ...(filePath ? { filePath } : {}),
    ...(additions !== undefined ? { additions } : {}),
    ...(deletions !== undefined ? { deletions } : {}),
    ...(keepInline && diff === undefined && before !== undefined ? { before } : {}),
    ...(keepInline && diff === undefined && after !== undefined ? { after } : {}),
    ...(diff !== undefined ? { diff } : {}),
  };
}

export function isStringTuple(value: unknown): value is [string, unknown] {
  return Array.isArray(value) && value.length === 2 && typeof value[0] === "string";
}
