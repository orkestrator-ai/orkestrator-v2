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
import { createHash } from "node:crypto";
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
  mergeInstructionScope,
  noMergeAnswer,
  nothingPermitted,
  readMergeInstruction,
  readMergePermission,
  steeredMergeNote,
  type MergeRequestStorage,
  type ReadMergeTarget,
  type TurnMergeRequest,
} from "./merge-request.js";

const log = createLogger("coordinator");

/** Instructions kept for one conversation, newest last. */
const MAX_SENT_MERGES = 20;
/** GitHub's time to answer. Without one by then the message permits nothing. */
const READ_LIMIT_MS = 30_000;
const POLL_MS = 250;

/** A message's own text, so that an edited one is not taken for the one before. */
export const sentTextDigest = (text: string): string =>
  createHash("sha256").update(text.trim()).digest("hex");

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
  /** The coordinator conversation's runtime id, or any other environment's. */
  environmentId: string;
  /** Every request id it may be delivered under. */
  requestIds: string[];
  text: string;
  attachments: boolean;
  sentAt: number;
}

export class SentMergeInstructions {
  /** GitHub reads under way, by conversation and request id. */
  private readonly reads = new Map<string, Promise<void>>();
  private readonly stopping = new AbortController();

  constructor(
    private readonly deps: {
      storage: MergeRequestStorage;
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

  private async record(message: SentMessage, steer: boolean): Promise<string | undefined> {
    const { storage } = this.deps;
    const coordinatorId = coordinatorIdFromRuntimeId(message.environmentId);
    const conversationId = coordinatorConversationIdFromRuntimeId(message.environmentId);
    if (!coordinatorId || !conversationId || this.stopping.signal.aborted) return undefined;
    const read = readMergeInstruction(message.text, message.attachments);
    if (!read) return undefined;
    const workspace = await storage.coordinators.getCoordinatorWorkspaceById(coordinatorId);
    const main = workspace ? coordinatorMainConversation(workspace) : undefined;
    if (!workspace || main?.id !== conversationId) return undefined;
    const { projectId } = workspace;
    if (projectId === ORKESTRATOR_WORKSPACE_ID) return undefined;
    // First, as for a turn: a later change of the setting ends what follows.
    const epoch = await storage.mergeRequestEpoch(projectId);
    if ((await storage.getRepositoryConfig(projectId)).authorizedMerge !== "on-request")
      return undefined;
    const caller = { projectId, coordinatorId, conversationId };
    const textDigest = sentTextDigest(message.text);
    const isSame = (entry: CoordinatorSentMerge) =>
      entry.textDigest === textDigest &&
      message.requestIds.some((id) => entry.requestIds.includes(id));

    // A repeated delivery of a message keeps what it covered the first time.
    const before = sentMergesOf(main).find(isSame);
    if (before) {
      if (!steer || before.offered) return before.note;
      let { note } = before;
      await changeConversation(storage, caller, (conversation) => ({
        sentMerges: sentMergesOf(conversation).map((entry) => {
          if (!isSame(entry)) return entry;
          ({ note } = entry);
          return { ...entry, offered: true };
        }),
      }));
      return note;
    }

    const scope = message.earlier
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
    const urls = "refused" in scope ? [] : scope.urls;
    const known =
      "refused" in scope
        ? nothingPermitted(scope.refused)
        : urls.length === 0
          ? await readMergePermission(undefined, read.instruction, urls)
          : undefined;
    const answering = known
      ? undefined
      : this.withinLimit(readMergePermission(this.deps.readTarget, read.instruction, urls));
    const note = known?.note ?? steeredMergeNote(read.instruction, urls);
    await changeConversation(storage, caller, (conversation) => ({
      sentMerges: [
        ...sentMergesOf(conversation).filter((entry) => !isSame(entry)),
        {
          requestIds: message.requestIds,
          textDigest,
          sentAt: new Date(message.sentAt).toISOString(),
          ...(epoch === undefined ? {} : { epoch }),
          urls,
          note,
          ...(steer ? { offered: true as const } : {}),
          ...(known ? { answer: known } : {}),
        },
      ].slice(-MAX_SENT_MERGES),
    }));
    if (answering) this.keepAnswer(message, caller, isSame, answering);
    return note;
  }

  private keepAnswer(
    { environmentId, requestIds }: SentMessage,
    caller: CoordinatorCaller,
    isSame: (entry: CoordinatorSentMerge) => boolean,
    answering: Promise<TurnMergeRequest | null>,
  ): void {
    const keys = requestIds.map((id) => `${environmentId}\0${id}`);
    const reading: Promise<void> = answering
      .then(async (answer) => {
        if (!answer) return;
        await changeConversation(this.deps.storage, caller, (conversation) => ({
          sentMerges: sentMergesOf(conversation).map((entry) =>
            isSame(entry) && !entry.answer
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
  private async withinLimit(
    answering: Promise<TurnMergeRequest>,
  ): Promise<TurnMergeRequest | null> {
    const { signal } = this.stopping;
    let end: () => void = () => undefined;
    const over = new Promise<null>((resolve) => {
      end = () => resolve(null);
    });
    const timer = setTimeout(end, READ_LIMIT_MS);
    signal.addEventListener("abort", end);
    try {
      const answer = await Promise.race([answering, over]);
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
    if (entry.epoch !== epoch) return nothingPermitted(SETTING_CHANGED);
    if (!entry.answer) return nothingPermitted(noMergeAnswer(entry.urls));
    const { requests, note, refused } = entry.answer;
    return { requests, note, refused };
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
      leave = storage.coordinators.mergeActivity.joinTurn(session.environmentId, startedAt, [
        steer.requestId,
        ...(newest ? [newest] : []),
      ]);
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
const SETTING_CHANGED =
  "The Authorized merge setting was changed after the user sent this message, so that needs a new request.";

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
    !entry.counted && entry.turn?.startedAt === startedAt;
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
        mergeActivity.noteRefused(runtimeId, { reason: SETTING_CHANGED });
      else if (!entry.answer)
        mergeActivity.noteRefused(
          runtimeId,
          ...entry.urls.map((item) => ({ url: item, reason: noMergeAnswer([item]) })),
        );
      else {
        mergeActivity.noteRefused(runtimeId, ...entry.answer.refused);
        requests = withSentRequests(requests, entry, startedAt);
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
  { sentAt, epoch, answer, withdrawn = [] }: CoordinatorSentMerge,
  turnStartedAt: string,
): CoordinatorMergeRequest[] {
  // Each message has a time of its own, which is what tells its requests from others.
  let at = Date.parse(sentAt);
  const taken = new Set([turnStartedAt, ...requests.map((request) => request.requestedAt)]);
  while (taken.has(new Date(at).toISOString())) at += 1;
  const requestedAt = new Date(at).toISOString();
  const added = (answer?.requests ?? []).filter((asked) => {
    if (withdrawn.some((url) => sameMergeUrl(url, asked.url))) return false;
    const before = requests.find((request) => sameMergeUrl(request.url, asked.url));
    // Asked again for the same commit, it is the same request.
    return !(
      before &&
      ((before.headSha === asked.headSha && before.baseBranch === asked.baseBranch) ||
        Date.parse(before.requestedAt) > Date.parse(sentAt))
    );
  });
  return [
    ...requests.filter((request) => !added.some((asked) => sameMergeUrl(asked.url, request.url))),
    ...added.map(({ url, headSha, baseBranch }) => ({
      url,
      headSha,
      baseBranch,
      requestedAt,
      turnStartedAt,
      ...(epoch === undefined ? {} : { epoch }),
    })),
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
): Promise<UnsettledSentMerge | undefined> {
  const until = performance.now() + storage.coordinators.mergeActivity.waitLimitMs;
  for (;;) {
    const unsettled = await countSentMerges(storage, caller, url);
    const left = until - performance.now();
    if (!unsettled || left <= 0) return unsettled;
    // The agent cannot read a message while it waits for this call, so a
    // request that stands already does not wait for another one like it.
    if (unsettled === "unread" && (await standsNow(storage, caller, url))) return undefined;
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

/** Takes a pull request out of messages that reached the turn and made no request yet. */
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
      entry.turn.startedAt === conversation.lastTurnStartedAt &&
      entry.urls.some((item) => sameMergeUrl(item, url));
    found = sentMergesOf(conversation).some(covers);
    return found
      ? {
          sentMerges: sentMergesOf(conversation).map((entry) =>
            covers(entry) ? { ...entry, withdrawn: [...(entry.withdrawn ?? []), url] } : entry,
          ),
        }
      : undefined;
  });
  return found;
}
