import type { BackendId } from "@orkestrator/protocol/federation";
import type { StorageContext } from "./context.js";
import { isRecord } from "./shared.js";

/** Rounds kept per Orkestrator conversation; the oldest closed one goes first. */
export const MAX_HOME_STATUS_ROUNDS = 10;
/** Rounds that may wait for answers at once. An open round is never dropped. */
export const MAX_OPEN_HOME_STATUS_ROUNDS = 5;
/** Later request IDs that may join one open round; each is kept as long as the round. */
export const MAX_HOME_STATUS_ALIASES = 50;

export const HOME_STATUS_TARGET_STATES = [
  /** Recorded, not confirmed as handed to its coordinator yet. */
  "pending",
  /** Its coordinator holds the question. */
  "asked",
  "replied",
  /** Inactive for the last seven days, so nothing was sent. */
  "not-asked",
  "offline",
  "unsupported",
  "could-not-start",
  "unavailable",
  "no-answer",
] as const;
export type HomeStatusTargetState = (typeof HOME_STATUS_TARGET_STATES)[number];

/** One project of a status round. */
export interface HomeStatusTarget {
  key: string;
  label: string;
  machine: string;
  nodeId: BackendId;
  projectId: string;
  /** The idempotency key of the one question this project may receive. */
  questionId: string;
  state: HomeStatusTargetState;
  /** Fixed wording for a state that needs a reason; never a peer's text. */
  reason?: string;
  lastActiveAt?: string | null;
  attempts: number;
  /** Not before this time, after an unconfirmed or offline attempt (epoch ms). */
  retryAt?: number;
  /** An attempt may have reached the machine, so it may have been asked. */
  contacted?: true;
  /** The project coordinator's own words: untrusted. */
  reply?: { body: string; at: string; late: boolean };
  /** The project was deleted here: its reply is gone and no later one is taken. */
  deleted?: true;
}

/** One status question across projects, as the command node keeps it. */
export interface HomeStatusRound {
  id: string;
  requestId: string;
  /** Request IDs that asked the same while this round was open; each one replays it. */
  aliases?: string[];
  /** Hash of the question and the selection, so a reused request ID is refused. */
  payloadHash: string;
  conversationId: string;
  mailboxIncarnationId: string;
  question: string;
  createdAt: string;
  /** The wait ends here at the latest (epoch ms); shortened once everyone was asked. */
  deadline: number;
  askedAll?: true;
  targets: HomeStatusTarget[];
  /** Machines that may have more projects than could be listed. */
  unlisted?: string[];
  closedAt?: string;
  /** The combined update was not handed to Agent Mail yet. */
  updatePending?: true;
  /**
   * Its text, fixed when the round closes so a retry sends the same. Absent
   * while pending only after a project was deleted: it is then written again
   * without that project's reply.
   */
  update?: { subject: string; body: string };
  updateMessageId?: string;
}

function storedRound(value: unknown): HomeStatusRound | null {
  return isRecord(value) &&
    typeof value.id === "string" &&
    typeof value.requestId === "string" &&
    typeof value.payloadHash === "string" &&
    typeof value.conversationId === "string" &&
    typeof value.mailboxIncarnationId === "string" &&
    typeof value.createdAt === "string" &&
    typeof value.deadline === "number" &&
    (value.aliases === undefined || Array.isArray(value.aliases)) &&
    Array.isArray(value.targets) &&
    value.targets.every(
      (target) =>
        isRecord(target) &&
        typeof target.questionId === "string" &&
        HOME_STATUS_TARGET_STATES.some((state) => state === target.state),
    )
    ? (value as unknown as HomeStatusRound)
    : null;
}

/** Whether this conversation's request ID is the round's own or joined it while it was open. */
function answersRequest(round: HomeStatusRound, conversationId: string, requestId: string) {
  return (
    round.conversationId === conversationId &&
    (round.requestId === requestId || Boolean(round.aliases?.includes(requestId)))
  );
}

export type HomeStatusAdmission =
  | { outcome: "admitted" | "replayed"; round: HomeStatusRound }
  | { outcome: "conflict" | "too-many-open" };

/**
 * The `home-status-rounds` store on the command node: one row per status
 * question Orkestrator asked, with each project's state and reply. A round is
 * recorded before anything is sent, so a restart resumes it instead of asking
 * again. Bounded per conversation; replies are bounded by the command.
 */
export class HomeStatusRoundsRepository {
  constructor(private readonly context: StorageContext) {}

  private file(): string {
    return this.context.file("home-status-rounds.json");
  }

  /** Every readable round, oldest first. */
  async listHomeStatusRounds(): Promise<HomeStatusRound[]> {
    const rows = await this.context.loadJson<Record<string, unknown>>(this.file(), () => ({}));
    return Object.values(rows)
      .flatMap((row) => storedRound(row) ?? [])
      .sort((left, right) => left.createdAt.localeCompare(right.createdAt));
  }

  getHomeStatusRound(id: string): HomeStatusRound | null {
    return storedRound(this.context.loadStoreRow(this.file(), id));
  }

  /** The round a request ID stands for, whether it created the round or joined it. */
  async findHomeStatusRound(
    conversationId: string,
    requestId: string,
  ): Promise<HomeStatusRound | null> {
    const rounds = await this.listHomeStatusRounds();
    return rounds.find((round) => answersRequest(round, conversationId, requestId)) ?? null;
  }

  /**
   * Records a round before its first question. The same request replays the
   * stored round, and so does the same question to the same projects while it
   * is still open, so a new request ID cannot ask anyone twice. That new ID is
   * kept with the round, so it still replays once the round has closed.
   */
  admitHomeStatusRound(round: HomeStatusRound): HomeStatusAdmission {
    return this.context.updateStore<Record<string, unknown>, HomeStatusAdmission>(
      this.file(),
      () => ({}),
      (rows) => {
        const own = Object.values(rows)
          .flatMap((row) => storedRound(row) ?? [])
          .filter((row) => row.conversationId === round.conversationId)
          .sort((left, right) => left.createdAt.localeCompare(right.createdAt));
        const existing = own.find((row) =>
          answersRequest(row, round.conversationId, round.requestId),
        );
        if (existing)
          return existing.payloadHash === round.payloadHash
            ? { outcome: "replayed", round: existing }
            : { outcome: "conflict" };
        const open = own.filter((row) => !row.closedAt);
        const same = open.find(
          (row) =>
            row.payloadHash === round.payloadHash &&
            row.mailboxIncarnationId === round.mailboxIncarnationId,
        );
        if (same) {
          const aliases = same.aliases ?? [];
          // Replaying without recording the ID would let its retry ask everyone again.
          if (aliases.length >= MAX_HOME_STATUS_ALIASES) return { outcome: "too-many-open" };
          const joined = { ...same, aliases: [...aliases, round.requestId] };
          rows[same.id] = joined;
          return { outcome: "replayed", round: joined };
        }
        if (open.length >= MAX_OPEN_HOME_STATUS_ROUNDS) return { outcome: "too-many-open" };
        // Only a closed round whose combined update was handed over may go.
        const settled = own.filter((row) => row.closedAt && !row.updatePending);
        for (const old of settled.slice(0, Math.max(0, own.length + 1 - MAX_HOME_STATUS_ROUNDS)))
          delete rows[old.id];
        rows[round.id] = round;
        return { outcome: "admitted", round };
      },
    );
  }

  /** Changes one round in one transaction; `mutate` returns null to leave it alone. */
  updateHomeStatusRound(
    id: string,
    mutate: (round: HomeStatusRound) => HomeStatusRound | null,
  ): HomeStatusRound | null {
    return this.context.updateStoreRow<HomeStatusRound | null>(this.file(), id, (current) => {
      const round = storedRound(current);
      if (!round) return { result: null };
      const next = mutate(structuredClone(round));
      return next ? { result: next, value: next } : { result: round };
    });
  }

  /**
   * Drops the reply of a project deleted from this machine, like its other
   * mail, and refuses a later one. An update still to be sent is written again
   * without it. Project IDs are local to a machine, so another machine's
   * project with the same ID keeps its reply.
   */
  async deleteHomeStatusRepliesForProject(
    projectId: string,
    selfId: () => Promise<string>,
  ): Promise<void> {
    const rounds = (await this.listHomeStatusRounds()).filter((round) =>
      round.targets.some((target) => target.projectId === projectId),
    );
    if (rounds.length === 0) return;
    const nodeId = await selfId();
    for (const { id } of rounds)
      this.updateHomeStatusRound(id, (round) => {
        const targets = round.targets.filter(
          (target) => target.projectId === projectId && target.nodeId === nodeId,
        );
        if (targets.length === 0) return null;
        if (targets.some((target) => target.reply)) delete round.update;
        for (const target of targets) {
          delete target.reply;
          delete target.retryAt;
          target.deleted = true;
          target.state = "unavailable";
          target.reason = "The project was deleted.";
        }
        return round;
      });
  }
}

/**
 * The status round store: what callers reach as `storage.homeStatusRounds`.
 * Every name here is an entry point `writer-guards.test.ts` follows store
 * writes back to.
 */
export type HomeStatusRoundsStorage = Pick<
  HomeStatusRoundsRepository,
  | "listHomeStatusRounds"
  | "getHomeStatusRound"
  | "findHomeStatusRound"
  | "admitHomeStatusRound"
  | "updateHomeStatusRound"
>;
