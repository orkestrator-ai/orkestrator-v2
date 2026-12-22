import type { BackendId } from "@orkestrator/protocol/federation";
import type { StorageContext } from "./context.js";
import { isRecord } from "./shared.js";

/** Rounds kept per Orkestrator conversation; the oldest closed one goes first. */
export const MAX_HOME_STATUS_ROUNDS = 10;
/** Rounds that may wait for answers at once. An open round is never dropped. */
export const MAX_OPEN_HOME_STATUS_ROUNDS = 5;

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
}

/** One status question across projects, as the command node keeps it. */
export interface HomeStatusRound {
  id: string;
  requestId: string;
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
  /** The combined update, kept until Agent Mail accepts it so a retry sends the same text. */
  update?: string;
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

  /**
   * Records a round before its first question. The same request replays the
   * stored round, and so does the same question to the same projects while it
   * is still open, so a new request ID cannot ask anyone twice.
   */
  admitHomeStatusRound(round: HomeStatusRound): HomeStatusAdmission {
    return this.context.updateStore<Record<string, unknown>, HomeStatusAdmission>(
      this.file(),
      () => ({}),
      (rows) => {
        const existing = storedRound(rows[round.id]);
        if (existing)
          return existing.payloadHash === round.payloadHash
            ? { outcome: "replayed", round: existing }
            : { outcome: "conflict" };
        const own = Object.values(rows)
          .flatMap((row) => storedRound(row) ?? [])
          .filter((row) => row.conversationId === round.conversationId)
          .sort((left, right) => left.createdAt.localeCompare(right.createdAt));
        const open = own.filter((row) => !row.closedAt);
        const same = open.find(
          (row) =>
            row.payloadHash === round.payloadHash &&
            row.mailboxIncarnationId === round.mailboxIncarnationId,
        );
        if (same) return { outcome: "replayed", round: same };
        if (open.length >= MAX_OPEN_HOME_STATUS_ROUNDS) return { outcome: "too-many-open" };
        // Only a closed round whose combined update was handed over may go.
        const settled = own.filter((row) => row.closedAt && !row.update);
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

  /** Drops the reply of a project deleted from this machine, like its other mail. */
  async deleteHomeStatusRepliesForProject(projectId: string): Promise<void> {
    for (const { id, targets } of await this.listHomeStatusRounds()) {
      if (!targets.some((target) => target.projectId === projectId && target.reply)) continue;
      this.updateHomeStatusRound(id, (round) => {
        for (const target of round.targets) {
          if (target.projectId !== projectId || !target.reply) continue;
          delete target.reply;
          target.state = "unavailable";
          target.reason = "The project was deleted.";
        }
        return round;
      });
    }
  }
}

/**
 * The status round store: what callers reach as `storage.homeStatusRounds`.
 * Every name here is an entry point `writer-guards.test.ts` follows store
 * writes back to.
 */
export type HomeStatusRoundsStorage = Pick<
  HomeStatusRoundsRepository,
  "listHomeStatusRounds" | "getHomeStatusRound" | "admitHomeStatusRound" | "updateHomeStatusRound"
>;
