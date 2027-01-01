/**
 * Merge instructions the user sends while the coordinator works, or that wait
 * in the queue (docs/architecture/coordinator.md, "Merge requests").
 *
 * Each is recorded when the user sends it, with the commit and base branch its
 * pull requests have then. The record permits nothing by itself:
 *
 * - steered into a running turn, it makes its request there once the agent was
 *   given the message, and ends with that turn;
 * - delivered as a turn of its own, that turn makes the request.
 *
 * A steer goes out at once and GitHub is read beside it, because a steer that
 * waits for GitHub can miss its turn. The merge call waits for the answer.
 */
import { createHash, randomUUID } from "node:crypto";
import {
  coordinatorConversationIdFromRuntimeId,
  coordinatorIdFromRuntimeId,
  coordinatorMainConversation,
  coordinatorRuntimeId,
  ORKESTRATOR_WORKSPACE_ID,
  type CoordinatorConversation,
  type CoordinatorMergeRequest,
  type CoordinatorSentMerge,
} from "@orkestrator/protocol/coordinator";
import { createLogger, formatLogError } from "@orkestrator/protocol/logger";
import {
  mergeRequestRules,
  sameMergeUrl,
  standingMergeRequest,
  standingMergeRequests,
} from "../merge-requests.js";
import type { PersistedNativeAgentPendingSteer, PersistedNativeAgentSession } from "../models.js";
import type { StorageService } from "../storage/index.js";
import type { CoordinatorCaller } from "./action-scope.js";
import {
  MERGE_SETTING_CHANGED,
  mergeInstructionScope,
  namedPullUrls,
  noMergeAnswer,
  nothingPermitted,
  readMergeInstruction,
  readMergePermission,
  refusalsAbout,
  steeredMergeNote,
  unusedRequestTime,
  withoutWithdrawn,
  type MergeRequestStorage,
  type ReadMergeTarget,
  type SettledMerge,
  type TurnMergeRequest,
} from "./merge-request.js";

const log = createLogger("coordinator");

/** Settled instructions kept for one conversation. Newest last, as all of them. */
const MAX_SENT_MERGES = 20;
/** With those that can still count. Beyond that, a new one permits nothing. */
const MAX_KEPT_MERGES = 200;
/** GitHub's time to answer. Without one by then the message permits nothing. */
const READ_LIMIT_MS = 30_000;
const POLL_MS = 250;

/** A message's own text, so that an edited one is not taken for the one before. */
export const sentTextDigest = (text: string): string =>
  createHash("sha256").update(text.trim()).digest("hex");

type StoredAnswer = NonNullable<CoordinatorSentMerge["answer"]>;

/** An answer as it is recorded; the entry holds its period and time. */
const storedAnswer = (
  { requests, note, refused }: TurnMergeRequest,
  named: readonly string[],
): StoredAnswer => ({
  requests: requests.map(({ url, headSha, baseBranch }) => ({ url, headSha, baseBranch })),
  note,
  refused: refusalsAbout(refused, named),
});

const sentMergesOf = (conversation: CoordinatorConversation | undefined): CoordinatorSentMerge[] =>
  Array.isArray(conversation?.sentMerges) ? conversation.sentMerges : [];

/** Changes one open conversation's records. Returning undefined leaves it as it is. */
async function changeConversation(
  storage: Pick<StorageService, "coordinators">,
  { projectId, coordinatorId, conversationId }: CoordinatorCaller,
  change: (conversation: CoordinatorConversation) => Partial<CoordinatorConversation> | undefined,
): Promise<void> {
  await storage.coordinators.mutateCoordinatorWorkspace(projectId, (workspace) => {
    if (workspace?.id !== coordinatorId) return workspace;
    const conversation = workspace.conversations.find(
      (item) => item.id === conversationId && !item.closedAt,
    );
    const changed = conversation && change(conversation);
    if (!changed) return workspace;
    return {
      ...workspace,
      conversations: workspace.conversations.map((item) =>
        item === conversation ? { ...item, ...changed } : item,
      ),
    };
  });
}

/** A message the user sent themselves. The caller vouches for that. */
export interface SentMessage {
  /** Sent some time ago, so without a record its commits are not known any more. */
  earlier?: true;
  /** An edit of a queued message that was saved: it takes the place of what was sent before. */
  edited?: true;
  /** What it covered when it was sent, if that was read then. It is not read again. */
  settled?: SettledMerge;
  /** The coordinator conversation's runtime id, or any other environment's. */
  environmentId: string;
  /** Every request id it may be delivered under. */
  requestIds: string[];
  text: string;
  attachments: boolean;
  sentAt: number;
}

/** Everything that says whether a message can still be delivered. */
type SentMergeStorage = MergeRequestStorage &
  Pick<StorageService, "getNativeAgentSession" | "listPromptQueues">;

export class SentMergeInstructions {
  /** GitHub reads under way, by conversation and request id. */
  private readonly reads = new Map<string, Promise<void>>();
  /** Edits being saved, by conversation. What they cover is not recorded yet. */
  private readonly saves = new Map<string, Set<Promise<void>>>();
  private readonly stopping = new AbortController();

  constructor(
    private readonly deps: {
      storage: SentMergeStorage;
      readTarget?: ReadMergeTarget;
      now(): number;
    },
  ) {}

  /** Ends the reads under way. What they were for permits nothing. */
  async stop(): Promise<void> {
    this.stopping.abort();
    await Promise.all(this.reads.values());
  }

  /**
   * Records a message that is a merge instruction and answers what the agent
   * is told beside it. Undefined for every other message, and where the setting
   * is not On request. Never throws and never waits for GitHub: whatever fails
   * here, the message itself goes out.
   */
  async note(message: SentMessage, steer: boolean): Promise<string | undefined> {
    try {
      return await this.record(message, steer);
    } catch (error) {
      log.warn("pr.merge-instruction-unrecorded", { error: formatLogError(error) });
      return undefined;
    }
  }

  /**
   * Saves an edit of a queued message and records it, in `save`. The message
   * can be delivered as soon as it is saved, so a delivery waits for the record.
   */
  async whileSaving<T>(environmentId: string, save: () => Promise<T>): Promise<T> {
    const saved = Promise.withResolvers<void>();
    const saves = this.saves.get(environmentId) ?? new Set();
    this.saves.set(environmentId, saves.add(saved.promise));
    try {
      return await save();
    } finally {
      saved.resolve();
      saves.delete(saved.promise);
      if (saves.size === 0) this.saves.delete(environmentId);
    }
  }

  private async savesDone(environmentId: string): Promise<void> {
    await Promise.all(this.saves.get(environmentId) ?? []);
  }

  private async record(message: SentMessage, steer: boolean): Promise<string | undefined> {
    const { storage } = this.deps;
    const coordinatorId = coordinatorIdFromRuntimeId(message.environmentId);
    const conversationId = coordinatorConversationIdFromRuntimeId(message.environmentId);
    if (!coordinatorId || !conversationId || this.stopping.signal.aborted) return undefined;
    const read = readMergeInstruction(message.text, message.attachments);
    if (!read) return undefined;
    if (message.earlier) await this.savesDone(message.environmentId);
    const workspace = await storage.coordinators.getCoordinatorWorkspaceById(coordinatorId);
    const main = workspace ? coordinatorMainConversation(workspace) : undefined;
    if (!workspace || main?.id !== conversationId) return undefined;
    const { projectId } = workspace;
    if (projectId === ORKESTRATOR_WORKSPACE_ID) return undefined;
    // First, as for a turn: a later change of the setting ends what follows.
    const current = await storage.mergeRequestEpoch(projectId);
    const epoch = message.settled ? message.settled.epoch : current;
    if ((await storage.getRepositoryConfig(projectId)).authorizedMerge !== "on-request")
      return undefined;
    const caller = { projectId, coordinatorId, conversationId };
    const textDigest = sentTextDigest(message.text);
    const isIts = (entry: CoordinatorSentMerge) =>
      message.requestIds.some((id) => entry.requestIds.includes(id)) &&
      (message.edited === true || entry.textDigest === textDigest);
    // A repeated delivery of a message keeps what it covered the first time.
    const firstOf = (conversation: CoordinatorConversation | undefined) =>
      message.edited
        ? undefined
        : sentMergesOf(conversation).find(
            (entry) => isIts(entry) && (entry.attachments === true) === read.attachments,
          );
    const keepFirst = (conversation: CoordinatorConversation, first: CoordinatorSentMerge) =>
      steer && !first.offered
        ? {
            sentMerges: sentMergesOf(conversation).map((entry) =>
              entry === first ? { ...entry, offered: true as const } : entry,
            ),
          }
        : undefined;
    // Sent from the queue it is another steer, which need not repeat the note.
    const noteOf = ({ note, answer, withdrawn }: CoordinatorSentMerge) =>
      message.earlier && answer && withdrawn ? withoutWithdrawn(answer, withdrawn).note : note;

    let kept: CoordinatorSentMerge | undefined;
    if (firstOf(main)) {
      await changeConversation(storage, caller, (conversation) => {
        kept = firstOf(conversation);
        return kept && keepFirst(conversation, kept);
      });
      if (kept) return noteOf(kept);
    }

    const named = await namedPullUrls(storage, projectId, read.instruction);
    const scope =
      message.settled !== undefined
        ? { urls: message.settled.answer.requests.map((request) => request.url) }
        : message.earlier
          ? { refused: NO_RECORD }
          : await mergeInstructionScope(
              storage,
              {
                projectId,
                runtimeId: message.environmentId,
                tabId: main.tabId,
                incarnationId: main.mailboxIncarnationId,
                submittedAt: message.sentAt,
              },
              read,
            );
    const urls = named.length > 0 || "refused" in scope ? named : scope.urls;
    const settled = message.settled
      ? message.settled.answer
      : "refused" in scope
        ? nothingPermitted(scope.refused)
        : urls.length === 0
          ? await readMergePermission(undefined, read.instruction, urls)
          : undefined;
    const answer = settled && storedAnswer(settled, named);
    const entry: CoordinatorSentMerge = {
      revision: randomUUID(),
      requestIds: message.requestIds,
      textDigest,
      ...(read.attachments ? { attachments: true as const } : {}),
      sentAt: new Date(message.sentAt).toISOString(),
      ...(epoch === undefined ? {} : { epoch }),
      urls,
      note: answer?.note ?? steeredMergeNote(read.instruction, urls),
      ...(steer ? { offered: true as const } : {}),
      ...(answer ? { answer } : {}),
    };
    const isNeeded = await this.neededEntries(message.environmentId, sentMergesOf(main));
    // One step of the store: of two deliveries at once, the first makes the
    // record, and only what that one covers is read.
    await changeConversation(storage, caller, (conversation) => {
      const first = firstOf(conversation);
      kept = first ?? entry;
      if (first) return keepFirst(conversation, first);
      const entries = [...sentMergesOf(conversation).filter((item) => !isIts(item)), entry];
      const sentMerges = entries.filter(
        (item, index) => index >= entries.length - MAX_SENT_MERGES || isNeeded(item, conversation),
      );
      if (sentMerges.length > MAX_KEPT_MERGES) {
        kept = { ...entry, note: nothingPermitted(TOO_MANY_WAIT).note };
        return undefined;
      }
      return { sentMerges };
    });
    if (kept === entry && !answer)
      this.keepAnswer(message, caller, entry.revision, async () =>
        storedAnswer(
          await readMergePermission(this.deps.readTarget, read.instruction, urls),
          named,
        ),
      );
    return kept && noteOf(kept);
  }

  /**
   * Which recorded instructions can still count: their message waits in the
   * queue, its delivery is not settled, or its turn runs and no merge was tried
   * since. Looked up only once there are more than are kept anyway.
   */
  private async neededEntries(
    environmentId: string,
    entries: CoordinatorSentMerge[],
  ): Promise<(entry: CoordinatorSentMerge, conversation: CoordinatorConversation) => boolean> {
    const { storage } = this.deps;
    const ids = new Set<unknown>();
    if (entries.length >= MAX_SENT_MERGES) {
      for (const { messages, inFlight } of await storage.listPromptQueues(environmentId)) {
        ids.add(inFlight?.requestId);
        for (const message of [...messages, inFlight?.message]) {
          if (typeof message !== "object" || message === null) continue;
          const { id, requestId } = message as { id?: unknown; requestId?: unknown };
          ids.add(id).add(requestId);
        }
      }
      for (const key of new Set(entries.flatMap(({ turn }) => turn?.sessionKey ?? []))) {
        const session = await storage.getNativeAgentSession(key);
        ids.add(session?.pendingDispatch?.requestId);
        for (const steer of [session?.pendingSteer, ...(session?.waitingSteers ?? [])])
          ids.add(steer?.requestId).add(steer?.turnRequestId);
      }
    }
    return ({ requestIds, counted, turn }, { lastTurnStartedAt }) =>
      requestIds.some((id) => ids.has(id)) ||
      (!counted &&
        turn !== undefined &&
        !turn.ended &&
        turn.startedAt === lastTurnStartedAt &&
        storage.coordinators.mergeActivity.runs(environmentId, turn.startedAt));
  }

  private keepAnswer(
    { environmentId, requestIds }: SentMessage,
    caller: CoordinatorCaller,
    revision: string,
    read: () => Promise<StoredAnswer>,
  ): void {
    const keys = requestIds.map((id) => `${environmentId}\0${id}`);
    const reading: Promise<void> = this.withinLimit(read)
      .then(async (answer) => {
        if (!answer) return;
        await changeConversation(this.deps.storage, caller, (conversation) => ({
          sentMerges: sentMergesOf(conversation).map((entry) =>
            entry.revision === revision && !entry.answer
              ? { ...entry, answer, note: entry.offered ? entry.note : answer.note }
              : entry,
          ),
        }));
      })
      .catch((error: unknown) => {
        log.warn("pr.merge-instruction-unanswered", { error: formatLogError(error) });
      })
      .finally(() => {
        for (const key of keys) if (this.reads.get(key) === reading) this.reads.delete(key);
      });
    for (const key of keys) this.reads.set(key, reading);
  }

  /** Null when GitHub takes too long, or Orkestrator stops. */
  private async withinLimit(read: () => Promise<StoredAnswer>): Promise<StoredAnswer | null> {
    const { signal } = this.stopping;
    if (signal.aborted) return null;
    let end: () => void = () => undefined;
    const over = new Promise<null>((resolve) => {
      end = () => resolve(null);
    });
    const timer = setTimeout(end, READ_LIMIT_MS);
    signal.addEventListener("abort", end);
    try {
      const answer = await Promise.race([read(), over]);
      return signal.aborted ? null : answer;
    } finally {
      clearTimeout(timer);
      signal.removeEventListener("abort", end);
    }
  }

  /**
   * What a message permits that the user sent before its turn began: from the
   * queue, or as a steer that missed its turn. `epoch` is the current one.
   */
  async answerFor(
    environmentId: string,
    requestId: string,
    text: string,
    epoch: string | undefined,
  ): Promise<TurnMergeRequest> {
    await this.savesDone(environmentId);
    await this.reads.get(`${environmentId}\0${requestId}`);
    const workspace = await this.deps.storage.coordinators.getCoordinatorWorkspaceById(
      coordinatorIdFromRuntimeId(environmentId) ?? "",
    );
    const conversation = workspace?.conversations.find(
      (item) => item.id === coordinatorConversationIdFromRuntimeId(environmentId),
    );
    const digest = sentTextDigest(text);
    const entry = sentMergesOf(conversation).find(
      (item) => item.textDigest === digest && item.requestIds.includes(requestId),
    );
    if (!entry) return nothingPermitted(NO_RECORD);
    if (entry.counted)
      return nothingPermitted("It already counted in the turn it was first sent into.");
    if (entry.epoch !== epoch) return nothingPermitted(MERGE_SETTING_CHANGED);
    if (!entry.answer) return nothingPermitted(noMergeAnswer(entry.urls));
    return { ...withoutWithdrawn(entry.answer, entry.withdrawn), askedAt: entry.sentAt };
  }

  /**
   * Ties the message to the turn that runs, right before the steer is sent and
   * under the session's lease. It makes its request there and in no other turn.
   * The returned function takes that back when nothing was delivered.
   */
  async join(
    session: PersistedNativeAgentSession,
    steer: PersistedNativeAgentPendingSteer,
  ): Promise<() => Promise<void>> {
    try {
      return await this.bind(session, steer);
    } catch (error) {
      log.warn("pr.merge-instruction-unbound", { error: formatLogError(error) });
      return async () => undefined;
    }
  }

  private async bind(
    session: PersistedNativeAgentSession,
    steer: PersistedNativeAgentPendingSteer,
  ): Promise<() => Promise<void>> {
    const { storage } = this.deps;
    const conversationId = coordinatorConversationIdFromRuntimeId(session.environmentId);
    if (session.owner?.kind !== "coordinator" || !conversationId) return async () => undefined;
    const caller = {
      projectId: session.owner.projectId,
      coordinatorId: session.owner.coordinatorId,
      conversationId,
    };
    const digest = sentTextDigest(steer.text);
    const isIt = (entry: CoordinatorSentMerge) =>
      entry.textDigest === digest && entry.requestIds.includes(steer.requestId) && !entry.counted;
    const rules = await mergeRequestRules(storage, caller, this.deps.now());
    const { mergeActivity } = storage.coordinators;
    let leave: (() => void) | undefined;
    await changeConversation(storage, caller, (conversation) => {
      const startedAt = conversation.lastTurnStartedAt;
      const entry = sentMergesOf(conversation).find(isIt);
      if (!startedAt || !entry) return undefined;
      // An attempt whose answer was lost tied it to this run, and to its turn.
      if (entry.turn?.runId === steer.expectedRunId && entry.turn.startedAt !== startedAt)
        return undefined;
      // Before the turn counts as running again: that must not bring back
      // requests a restart ended.
      const standing = standingMergeRequests(conversation, rules);
      const newest = session.dispatchedRequestIds?.at(-1);
      // Nor what was sent into it before the restart and made no request yet.
      const wasKnown = mergeActivity.runs(session.environmentId, startedAt);
      const isEnded = (item: CoordinatorSentMerge) =>
        !wasKnown && item !== entry && !item.counted && item.turn?.startedAt === startedAt;
      leave = mergeActivity.joinTurn(session.environmentId, startedAt, [
        steer.requestId,
        ...(newest ? [newest] : []),
      ]);
      for (const { urls } of sentMergesOf(conversation).filter(isEnded))
        mergeActivity.noteRefused(
          session.environmentId,
          ...refusalsAbout([{ reason: RESTARTED }], urls),
        );
      return {
        requestedMerges: standing.length > 0 ? standing : undefined,
        sentMerges: sentMergesOf(conversation).map((item) =>
          item === entry
            ? {
                ...item,
                turn: {
                  sessionKey: session.key,
                  requestId: steer.requestId,
                  runId: steer.expectedRunId,
                  startedAt,
                },
              }
            : isEnded(item)
              ? { ...item, turn: { ...item.turn!, ended: true as const } }
              : item,
        ),
      };
    });
    return async () => {
      leave?.();
      await changeConversation(storage, caller, (conversation) => ({
        sentMerges: sentMergesOf(conversation).map((entry) =>
          isIt(entry) ? { ...entry, turn: undefined } : entry,
        ),
      })).catch((error: unknown) => {
        // It stays tied to a turn it never reached, where it makes no request.
        log.warn("pr.merge-instruction-unbound", { error: formatLogError(error) });
      });
    };
  }
}

const NO_RECORD =
  "Orkestrator has no record of the commits the pull requests had when the user sent this message, so that needs a new request.";
const RESTARTED =
  "Orkestrator was restarted after the user sent this message, which ended the request, so that needs a new one.";
const TOO_MANY_WAIT = `More than ${MAX_KEPT_MERGES} merge instructions wait already, so that needs a new request later.`;

/**
 * Why a message that asks for a merge has not made its request yet: GitHub is
 * still asked (`reading`), nobody confirmed that the agent was given it
 * (`unconfirmed`), or the agent was and has not read it (`unread`).
 */
export type UnsettledSentMerge = "reading" | "unconfirmed" | "unread";

/**
 * Makes the requests of the messages that reached the running turn, each once,
 * and answers what still keeps one about `url` from it.
 */
async function countSentMerges(
  storage: MergeRequestStorage & Pick<StorageService, "getNativeAgentSession">,
  caller: CoordinatorCaller,
  url: string,
): Promise<UnsettledSentMerge | undefined> {
  const { mergeActivity } = storage.coordinators;
  const runtimeId = coordinatorRuntimeId(caller.coordinatorId, caller.conversationId);
  const workspace = await storage.coordinators.getCoordinatorWorkspaceById(caller.coordinatorId);
  const current = workspace?.conversations.find((item) => item.id === caller.conversationId);
  const startedAt = current?.lastTurnStartedAt;
  if (!startedAt || !mergeActivity.runs(runtimeId, startedAt)) return undefined;
  const inTurn = (entry: CoordinatorSentMerge) =>
    !entry.counted && entry.turn?.startedAt === startedAt && !entry.turn.ended;
  let unsettled: UnsettledSentMerge | undefined;
  const ready = new Set<string>();
  for (const entry of sentMergesOf(current).filter(inTurn)) {
    const { sessionKey, requestId } = entry.turn!;
    const session = await storage.getNativeAgentSession(sessionKey);
    const unread = session?.waitingSteers?.some((steer) => steer.requestId === requestId);
    const given = session?.dispatchedRequestIds?.includes(requestId) && !unread;
    const parked = session?.pendingSteer?.requestId === requestId;
    const late = Date.now() - Date.parse(entry.sentAt) > READ_LIMIT_MS + 5_000;
    if (given && (entry.answer || late)) ready.add(requestId);
    else if ((given || unread || parked) && entry.urls.some((item) => sameMergeUrl(item, url)))
      unsettled ??= unread ? "unread" : given ? "reading" : "unconfirmed";
  }
  if (ready.size === 0) return unsettled;
  const rules = await mergeRequestRules(storage, caller, Date.now());
  await changeConversation(storage, caller, (conversation) => {
    if (conversation.lastTurnStartedAt !== startedAt || !mergeActivity.runs(runtimeId, startedAt))
      return undefined;
    let requests = standingMergeRequests(conversation, rules);
    const sentMerges = sentMergesOf(conversation).map((entry) => {
      if (!inTurn(entry) || !ready.has(entry.turn!.requestId)) return entry;
      if (entry.epoch !== rules.epoch)
        mergeActivity.noteRefused(
          runtimeId,
          ...refusalsAbout([{ reason: MERGE_SETTING_CHANGED }], entry.urls),
        );
      else if (!entry.answer)
        mergeActivity.noteRefused(
          runtimeId,
          ...entry.urls.map((item) => ({ url: item, reason: noMergeAnswer([item]) })),
        );
      else {
        const answer = withoutWithdrawn(entry.answer, entry.withdrawn);
        mergeActivity.noteRefused(runtimeId, ...answer.refused);
        requests = withSentRequests(requests, entry, answer.requests, startedAt);
      }
      return { ...entry, counted: true as const };
    });
    return { requestedMerges: requests.length > 0 ? requests : undefined, sentMerges };
  });
  return unsettled;
}

/** The turn's requests with the message's own added. Those of other pull requests stay as they are. */
function withSentRequests(
  requests: CoordinatorMergeRequest[],
  { sentAt, epoch }: CoordinatorSentMerge,
  asked: TurnMergeRequest["requests"],
  turnStartedAt: string,
): CoordinatorMergeRequest[] {
  // Each message has a time of its own, which is what tells its requests from others.
  let requestedAt = unusedRequestTime(sentAt, requests);
  if (requestedAt === turnStartedAt)
    requestedAt = unusedRequestTime(new Date(Date.parse(requestedAt) + 1).toISOString(), requests);
  // What the message names first and was asked for before still comes first.
  const after: NonNullable<CoordinatorMergeRequest["after"]> = [];
  const added = asked.flatMap(({ url, headSha, baseBranch }): CoordinatorMergeRequest[] => {
    const before = requests.find((request) => sameMergeUrl(request.url, url));
    // Asked again for the same commit, it is the same request.
    if (
      before &&
      ((before.headSha === headSha && before.baseBranch === baseBranch) ||
        Date.parse(before.requestedAt) > Date.parse(sentAt))
    ) {
      after.push({ url: before.url, requestedAt: before.requestedAt });
      return [];
    }
    return [
      {
        url,
        headSha,
        baseBranch,
        requestedAt,
        turnStartedAt,
        ...(after.length > 0 ? { after: [...after] } : {}),
        ...(epoch === undefined ? {} : { epoch }),
      },
    ];
  });
  return [
    ...requests.filter((request) => !added.some((item) => sameMergeUrl(item.url, request.url))),
    ...added,
  ];
}

/**
 * Makes the requests of the user's messages in the running turn, before a merge
 * asks for one. A call that comes before GitHub answered, or before the steer
 * is known to have arrived, waits for that within a limit. Answers what is still
 * missing for `url` after it.
 */
export async function settleSentMerges(
  storage: MergeRequestStorage & Pick<StorageService, "getNativeAgentSession">,
  caller: CoordinatorCaller,
  url: string,
  /** Also wait for a message about a pull request that may be merged without it. */
  { always = false }: { always?: boolean } = {},
): Promise<UnsettledSentMerge | undefined> {
  const until = performance.now() + storage.coordinators.mergeActivity.waitLimitMs;
  for (;;) {
    const unsettled = await countSentMerges(storage, caller, url);
    const left = until - performance.now();
    if (!unsettled || left <= 0) return unsettled;
    // The agent cannot read a message while it waits for this call, so a
    // request that stands already does not wait for another one like it.
    if (!always && unsettled === "unread" && (await standsNow(storage, caller, url)))
      return undefined;
    await new Promise((resolve) => setTimeout(resolve, Math.min(POLL_MS, left)));
  }
}

async function standsNow(
  storage: MergeRequestStorage,
  caller: CoordinatorCaller,
  url: string,
): Promise<boolean> {
  const workspace = await storage.coordinators.getCoordinatorWorkspaceById(caller.coordinatorId);
  return !!standingMergeRequest(
    workspace?.conversations.find((item) => item.id === caller.conversationId),
    url,
    await mergeRequestRules(storage, caller, Date.now()),
  );
}

/**
 * Whether a message that reached the newest turn permitted this pull request
 * there. Its request may have ended since.
 */
export async function steeredMergeCounted(
  storage: Pick<StorageService, "coordinators">,
  { coordinatorId, conversationId }: CoordinatorCaller,
  url: string,
): Promise<boolean> {
  const workspace = await storage.coordinators.getCoordinatorWorkspaceById(coordinatorId);
  const conversation = workspace?.conversations.find((item) => item.id === conversationId);
  return sentMergesOf(conversation).some(
    (entry) =>
      entry.counted === true &&
      entry.turn !== undefined &&
      entry.turn.startedAt === conversation?.lastTurnStartedAt &&
      entry.answer?.requests.some((request) => sameMergeUrl(request.url, url)),
  );
}

/**
 * Takes a pull request out of messages that made no request yet, wherever they
 * are delivered in the end. True when one of them was sent into this turn.
 */
export async function withdrawSentMerge(
  storage: Pick<StorageService, "coordinators">,
  caller: CoordinatorCaller,
  url: string,
): Promise<boolean> {
  let found = false;
  await changeConversation(storage, caller, (conversation) => {
    const covers = (entry: CoordinatorSentMerge) =>
      !entry.counted &&
      entry.turn !== undefined &&
      (entry.answer ? entry.answer.requests.map((request) => request.url) : entry.urls).some(
        (item) => sameMergeUrl(item, url),
      ) &&
      !entry.withdrawn?.some((item) => sameMergeUrl(item, url));
    const covering = sentMergesOf(conversation).filter(covers);
    found = covering.some((entry) => entry.turn?.startedAt === conversation.lastTurnStartedAt);
    return covering.length > 0
      ? {
          sentMerges: sentMergesOf(conversation).map((entry) =>
            covers(entry) ? { ...entry, withdrawn: [...(entry.withdrawn ?? []), url] } : entry,
          ),
        }
      : undefined;
  });
  return found;
}
