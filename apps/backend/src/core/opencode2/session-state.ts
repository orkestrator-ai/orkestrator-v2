/**
 * The action-critical state of one OpenCode 2.x session and its full
 * interactive snapshot (to-do 0008, retired (`git show 17d28238c:docs/todo/agent-engines/0008-opencode-v2.md`), build
 * plan phase 4).
 *
 * Read from the server on every call, never from mounted state, so an
 * inactive tab or a restarted backend rehydrates from the same answer:
 *
 * - **Status** from `/api/session/active` plus the pending permission and
 *   form lists (the provider's `status`). A settled run whose `outcome` is
 *   `failed` reads `error` with the run's own error message, and one that was
 *   `interrupted` carries a `stopped` notice, as 1.x reports a failed or
 *   stopped last turn. A run its server's death cut short (`restart-cut.ts`)
 *   reads `error` too: the session's `outcome` is still the run before it.
 * - **Usage** from the session's lifetime totals plus the newest response
 *   (`usage.ts`).
 * - **Model** from the session's current model and the newest response's.
 *
 * The state read costs `GET /api/session/:id` plus one-row reads of the
 * newest assistant row (and, after a failed run or while one runs, the newest
 * idle row), so it never reads the transcript itself. One state round reads
 * the session once (`OpenCode2SessionRound`): the lifecycle status, this
 * state and the composer share it.
 */
import type {
  NativeAgentBackgroundTaskSummary,
  NativeAgentContextUsage,
  NativeAgentNotice,
  NativeAgentTurnPhase,
} from "@orkestrator/protocol/native-agent";
import {
  ProviderUnavailableError,
  TURN_STOPPED_BY_USER_MESSAGE,
  type ProviderStatus,
} from "../agent-provider-contract.js";
import { asRecord, nonEmptyString } from "../agent-provider-runtime.js";
import { OpenCode2RequestError, type OpenCode2Client } from "./client.js";
import { OPENCODE2_RESTART_CUT_MESSAGE, type OpenCode2CutRun } from "./restart-cut.js";
import { normalizeOpenCode2Transcript } from "./transcript.js";
import type { OpenCode2Message, OpenCode2Session } from "./types.js";
import { openCode2ContextUsage } from "./usage.js";

/**
 * One `GET /api/session/:id` shared by the reads of one state round (efficiency
 * 2005, T-2): the lifecycle status, {@link openCode2SessionState} and the
 * composer. Lazy, so the first reader decides when it is read: the status reads
 * it after the run boundary and the running set, as it always has. It lives
 * only as long as the round that made it, so a shared answer never outlives
 * the snapshot it belongs to. The memo holds the promise as answered, a
 * rejection included; each reader maps a 404 its own way.
 */
export class OpenCode2SessionRound {
  private read: Promise<OpenCode2Session> | undefined;
  /** Requests this round sent: 0 or 1 (content-free, for tests). */
  reads = 0;

  constructor(
    private readonly client: Pick<OpenCode2Client, "getSession">,
    readonly sessionId: string,
  ) {}

  session(): Promise<OpenCode2Session> {
    if (!this.read) {
      this.reads += 1;
      this.read = this.client.getSession(this.sessionId);
    }
    return this.read;
  }
}

/** Children hydrated into sub-agent cards, and rows read per child. */
const MAX_SUBAGENT_SESSIONS = 8;
const SUBAGENT_MESSAGE_LIMIT = 50;
const SUBAGENT_FETCH_CONCURRENCY = 4;

export interface OpenCode2SessionState {
  status: ProviderStatus;
  phase: NativeAgentTurnPhase;
  title?: string;
  error?: string;
  /** The cut run behind `error`, dated by its start: the server left no end time. */
  failedTurn?: { id: string; occurredAt: string };
  notices?: NativeAgentNotice[];
  contextUsage?: NativeAgentContextUsage;
  turnStartedAt?: number;
  sessionModelId?: string;
  sessionReasoningId?: string;
  lastAssistantModelId?: string;
  lastAssistantReasoningId?: string;
  /** The running run's id ({@link openCode2RunId}) while the session is running or waiting. */
  turnRunId?: string;
  /** The background jobs of the session and its descendants (`jobs.ts`). */
  backgroundTasks?: NativeAgentBackgroundTaskSummary[];
}

/** Reads the session's background tasks; a failure leaves them out of the snapshot. */
export type OpenCode2BackgroundTaskReader = (
  sessionId: string,
) => Promise<NativeAgentBackgroundTaskSummary[]>;

/**
 * The id of a session's current run: the session plus the newest `idle` row
 * before it (the run boundary), `start` before the first run settles. The
 * steer check (`activeSteerRun`) and the session projection read it the same
 * way, one one-row read, so the run a view shows is the run a steer is
 * checked against (to-do 8107 (retired)) however long the run's history grows.
 */
export function openCode2RunIdFrom(sessionId: string, newestIdle: OpenCode2Message | undefined) {
  return `${sessionId}:${newestIdle?.id ?? "start"}`;
}

/** {@link openCode2RunIdFrom} with its own one-row read of the newest `idle` row. */
export async function openCode2RunId(client: OpenCode2Client, sessionId: string): Promise<string> {
  return openCode2RunIdFrom(sessionId, await newest(client, sessionId, "idle"));
}

/**
 * The newest `idle` row as a run boundary for {@link openCode2SessionState}:
 * `null` before the first run settles, `false` when it could not be read.
 */
export type OpenCode2RunBoundary = OpenCode2Message | null | false;

/**
 * Read the run boundary. A snapshot reads it before the lifecycle status, never
 * after: boundaries only move forward, so a boundary read first can name only
 * the run the status then reports or an earlier one. An earlier one is a
 * mismatch at the steer check, which queues the steer. Read after the status,
 * a run that settled in between would lend its own terminal row as the anchor
 * of a snapshot still showing it running, and that anchor is the next run's
 * id, so a steer from the stale view would join the next run.
 */
export function openCode2RunBoundary(
  client: OpenCode2Client,
  sessionId: string,
): Promise<OpenCode2RunBoundary> {
  return newest(client, sessionId, "idle").then(
    (row) => row ?? null,
    () => false as const,
  );
}

function modelId(value: unknown): { modelId?: string; reasoningId?: string } {
  const model = asRecord(value);
  const provider = nonEmptyString(model?.providerID);
  const id = nonEmptyString(model?.id);
  const variant = nonEmptyString(model?.variant);
  return {
    ...(provider && id ? { modelId: `${provider}/${id}` } : {}),
    ...(variant ? { reasoningId: variant } : {}),
  };
}

async function newest(
  client: OpenCode2Client,
  sessionId: string,
  type: string,
): Promise<OpenCode2Message | undefined> {
  const page = await client.listMessages(sessionId, { limit: 1, order: "desc", type });
  return page.messages[0];
}

/**
 * State for `sessionStateSnapshot` and the head of `interactiveSnapshot`.
 * `status` is the provider's lifecycle answer; `recentRows` (oldest first),
 * when the caller already read them, replaces the one-row assistant read.
 * `runBoundary` is the boundary {@link openCode2RunBoundary} read *before*
 * `status`; without one an active snapshot names no run, because a boundary
 * read here, after the status, can belong to the next run.
 */
export async function openCode2SessionState(
  client: OpenCode2Client,
  sessionId: string,
  status: ProviderStatus,
  recentRows?: readonly OpenCode2Message[],
  runBoundary?: OpenCode2RunBoundary,
  backgroundTasks?: OpenCode2BackgroundTaskReader,
  /**
   * The round's one session read (`OpenCode2SessionRound`), when the caller
   * already read the session after the lifecycle status; else read here.
   */
  readSession?: () => Promise<OpenCode2Session>,
  /** The newest run, when a stop of the server cut it short; `status` is then `idle`. */
  cut?: OpenCode2CutRun,
): Promise<OpenCode2SessionState> {
  let session: OpenCode2Session;
  try {
    session = await (readSession ? readSession() : client.getSession(sessionId));
  } catch (error) {
    if (error instanceof OpenCode2RequestError && error.status === 404) {
      return { status: "missing", phase: "idle" };
    }
    throw new ProviderUnavailableError("OpenCode 2 session state is unavailable", { cause: error });
  }
  const settled = status === "idle";
  const active = status === "running" || status === "blocked";
  const [assistant, idle, tasks] = await Promise.all([
    recentRows
      ? Promise.resolve(recentRows.filter((row) => row.type === "assistant"))
      : newest(client, sessionId, "assistant").then((row) => (row ? [row] : [])),
    // A failed run's reason. The running run's boundary was read before the
    // status (`runBoundary`), never here.
    settled && !cut && session.outcome === "failed"
      ? newest(client, sessionId, "idle")
      : Promise.resolve(undefined),
    backgroundTasks
      ? backgroundTasks(sessionId).catch(() => undefined)
      : Promise.resolve(undefined),
  ]);
  // The run id is optional metadata: an unreadable or absent boundary leaves it out.
  const turnRunId =
    active && runBoundary !== undefined && runBoundary !== false
      ? openCode2RunIdFrom(sessionId, runBoundary ?? undefined)
      : undefined;
  const last = assistant.at(-1);
  const lastModel = modelId(asRecord(last)?.model);
  const sessionModel = modelId(session.model);
  const contextUsage = openCode2ContextUsage(session, assistant);
  const cutShort = settled && cut !== undefined;
  const failed = cutShort || (settled && session.outcome === "failed");
  const interrupted = settled && !cutShort && session.outcome === "interrupted";
  const error = cutShort
    ? OPENCODE2_RESTART_CUT_MESSAGE
    : failed
      ? (nonEmptyString(asRecord(asRecord(idle)?.error)?.message) ??
        "OpenCode 2 reported that the turn failed")
      : undefined;
  const busy = session.time?.busy;
  return {
    status: failed ? "error" : status,
    phase: failed
      ? "error"
      : status === "running"
        ? "running"
        : status === "blocked"
          ? "blocked"
          : "idle",
    ...(error ? { error } : {}),
    ...(cutShort && typeof busy === "number" && busy > 0
      ? {
          failedTurn: {
            id: cut.requestId ?? `${sessionId}:${busy}`,
            occurredAt: new Date(busy).toISOString(),
          },
        }
      : {}),
    ...(interrupted
      ? {
          notices: [
            { kind: "stopped", message: TURN_STOPPED_BY_USER_MESSAGE } as NativeAgentNotice,
          ],
        }
      : failed
        ? { notices: [{ kind: "error", message: error! } as NativeAgentNotice] }
        : {}),
    ...(session.title ? { title: session.title } : {}),
    ...(contextUsage ? { contextUsage } : {}),
    ...(status === "running" && typeof busy === "number" && busy > 0
      ? { turnStartedAt: busy }
      : {}),
    ...(turnRunId ? { turnRunId } : {}),
    ...(sessionModel.modelId ? { sessionModelId: sessionModel.modelId } : {}),
    ...(sessionModel.reasoningId ? { sessionReasoningId: sessionModel.reasoningId } : {}),
    ...(lastModel.modelId ? { lastAssistantModelId: lastModel.modelId } : {}),
    ...(lastModel.reasoningId ? { lastAssistantReasoningId: lastModel.reasoningId } : {}),
    ...(tasks && tasks.length > 0 ? { backgroundTasks: tasks } : {}),
  };
}

/** Child session ids of the normalized sub-agent cards, nested ones included. */
function collectNormalizedOpenCodeSubagentIds(
  messages: readonly Record<string, unknown>[],
): string[] {
  const ids = new Set<string>();
  const visit = (parts: unknown, depth: number) => {
    if (!Array.isArray(parts) || depth > 8) return;
    for (const candidate of parts) {
      const part = asRecord(candidate);
      if (!part) continue;
      const id = nonEmptyString(part.subagentId);
      if (part.type === "subagent" && id) ids.add(id);
      visit(part.subagentActions, depth + 1);
    }
  };
  for (const message of messages) visit(message.parts, 0);
  return [...ids];
}

/**
 * Copies of `messages` whose sub-agent cards carry their child's assistant
 * actions (`subagentActions`, with their tool count), nested children
 * included. A card whose child is unknown, or already an ancestor, stays bare.
 */
function hydrateNormalizedOpenCodeSubagents(
  messages: readonly Record<string, unknown>[],
  childMessages: ReadonlyMap<string, readonly Record<string, unknown>[]>,
): Record<string, unknown>[] {
  const countTools = (parts: readonly Record<string, unknown>[]): number =>
    parts.reduce(
      (count, part) =>
        count +
        (part.type === "tool-invocation" ? 1 : 0) +
        (Array.isArray(part.subagentActions)
          ? countTools(
              part.subagentActions.flatMap((entry) => {
                const record = asRecord(entry);
                return record ? [record] : [];
              }),
            )
          : 0),
      0,
    );
  const hydrateParts = (
    rawParts: unknown,
    ancestry: ReadonlySet<string>,
  ): Record<string, unknown>[] => {
    if (!Array.isArray(rawParts)) return [];
    return rawParts.flatMap((candidate) => {
      const part = asRecord(candidate);
      if (!part) return [];
      const id = part.type === "subagent" ? nonEmptyString(part.subagentId) : null;
      if (!id || ancestry.has(id)) return [{ ...part }];
      const transcript = childMessages.get(id);
      if (!transcript) return [{ ...part }];
      const nextAncestry = new Set(ancestry);
      nextAncestry.add(id);
      const actions = transcript.flatMap((message) =>
        message.role === "assistant" ? hydrateParts(message.parts, nextAncestry) : [],
      );
      return [
        {
          ...part,
          subagentActions: actions,
          subagentActionCount: countTools(actions),
        },
      ];
    });
  };
  return messages.map((message) => ({
    ...message,
    parts: hydrateParts(message.parts, new Set()),
  }));
}

/**
 * Normalized rows with each sub-agent card filled from its child session,
 * breadth first and bounded (eight children, fifty rows each). A
 * child that cannot be read keeps its bare card.
 */
export async function hydrateOpenCode2Subagents(
  client: OpenCode2Client,
  rows: Record<string, unknown>[],
): Promise<Record<string, unknown>[]> {
  const queued = collectNormalizedOpenCodeSubagentIds(rows).slice(0, MAX_SUBAGENT_SESSIONS);
  if (queued.length === 0) return rows;
  const seen = new Set<string>();
  const children = new Map<string, Record<string, unknown>[]>();
  while (queued.length > 0 && seen.size < MAX_SUBAGENT_SESSIONS) {
    const batch = queued
      .splice(0, SUBAGENT_FETCH_CONCURRENCY)
      .filter((id) => !seen.has(id))
      .slice(0, MAX_SUBAGENT_SESSIONS - seen.size);
    const results = await Promise.allSettled(
      batch.map(async (childId) => {
        const page = await client.listMessages(childId, {
          limit: SUBAGENT_MESSAGE_LIMIT,
          order: "desc",
        });
        return normalizeOpenCode2Transcript([...page.messages].reverse());
      }),
    );
    batch.forEach((childId, index) => {
      seen.add(childId);
      const result = results[index];
      if (result?.status !== "fulfilled") return;
      children.set(childId, result.value);
      for (const nested of collectNormalizedOpenCodeSubagentIds(result.value)) {
        if (
          !seen.has(nested) &&
          !queued.includes(nested) &&
          seen.size + queued.length < MAX_SUBAGENT_SESSIONS
        ) {
          queued.push(nested);
        }
      }
    });
  }
  return hydrateNormalizedOpenCodeSubagents(rows, children);
}
