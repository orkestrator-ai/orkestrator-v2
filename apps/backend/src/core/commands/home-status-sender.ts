import { incompatibility } from "@orkestrator/protocol/contract/errors";
import {
  deliverHomeStatusQuestionCommand,
  nodeMailClient,
} from "@orkestrator/protocol/contract/domains/node-mail";
import { createLogger, formatLogError } from "@orkestrator/protocol/logger";
import {
  NodeUnavailableError,
  isHomeStatusQuestionId,
  routedDomainApi,
  settleHomeStatusRounds,
  validMailBody,
} from "../nodes/index.js";
import type { HomeStatusRound, HomeStatusTarget } from "../storage/index.js";
import type { ArgsOf, ResultOf } from "@orkestrator/protocol/contract/command";
import type { CommandContext } from "./context.js";
import { deliverToMainCoordinator } from "./home-mail-delivery.js";

const log = createLogger("nodes");

/** Project coordinators asked, and so possibly started, at the same time. */
export const HOME_STATUS_MAX_CONCURRENT = 4;
const OFFLINE_ATTEMPTS = 3;
const OFFLINE_RETRY_MS = 15_000;
const UNCONFIRMED_ATTEMPTS = 4;
const UNCONFIRMED_RETRY_MS = 30_000;

type Question = ArgsOf<typeof deliverHomeStatusQuestionCommand>;
type Outcome = ResultOf<typeof deliverHomeStatusQuestionCommand>;

/** What one attempt settled, or when to try the same question again. */
type Attempt =
  | { state: Exclude<HomeStatusTarget["state"], "pending">; reason?: string }
  | { retry: "offline" | "unconfirmed" };

/** Fixed wording: a machine's own error text never reaches the conversation. */
const OUTCOMES: Record<Outcome["outcome"], Attempt> = {
  delivered: { state: "asked" },
  queued: { state: "asked" },
  held: { state: "asked" },
  retrying: { state: "asked" },
  verifying: { state: "asked" },
  rejected: { state: "unavailable", reason: "Its inbox is muted." },
  unavailable: {
    state: "unavailable",
    reason: "The project is no longer on that machine, or its repository changed.",
  },
  "messaging-disabled": {
    state: "could-not-start",
    reason: "Agent messaging is off or paused on its machine.",
  },
  paused: { state: "could-not-start", reason: "The coordinator is paused." },
  "controls-off": {
    state: "could-not-start",
    reason: "Orkestrator's coordinator tools are unavailable on its machine.",
  },
  "startup-failed": { state: "could-not-start", reason: "Its coordinator failed to open." },
  "startup-blocked": {
    state: "could-not-start",
    reason: "Its coordinator failed to start. Fix the startup error in the project.",
  },
  "no-agent": { state: "could-not-start", reason: "No agent is available for its coordinator." },
};

/** Runs on the machine that owns the project, for both a local and a routed question. */
export async function deliverStatusQuestion(
  context: CommandContext,
  input: Question,
): Promise<Outcome> {
  const { questionId, projectId } = input;
  if (!isHomeStatusQuestionId(questionId) || !validMailBody(input.question))
    throw new Error("Invalid status question");
  const { outcome, messageId } = await deliverToMainCoordinator(context, {
    controllerId: input.controllerId,
    projectId,
    repositoryKey: input.repositoryKey,
    requestId: questionId,
    source: "home-status-question",
    subject: "Status question from Orkestrator",
    body: input.question,
  });
  return { questionId, projectId, outcome, ...(messageId !== undefined ? { messageId } : {}) };
}

/**
 * Hands each recorded status question to its project's main coordinator, a
 * few at a time, and ends rounds whose answers are in or whose wait is over.
 *
 * The store is the only truth: this holds just the attempts running now, so a
 * restart picks every round up where it was. A question's id is its delivery
 * key, so an attempt whose answer was lost is repeated without asking twice.
 */
export class HomeStatusSender {
  private readonly running = new Map<string, Promise<void>>();
  private stopped = false;
  /** The last pass could not settle, so the next failure is not logged again. */
  private settleFailing = false;

  constructor(
    private readonly context: CommandContext,
    private readonly now: () => number = Date.now,
  ) {}

  /**
   * Starts what is due and settles what is finished. Never waits for a
   * delivery. A finished round whose update cannot be mailed (a muted or full
   * inbox) keeps it for the next pass and holds back no question.
   */
  async advance(): Promise<void> {
    if (this.stopped) return;
    const { storage } = this.context;
    try {
      await settleHomeStatusRounds(storage, this.now());
      this.settleFailing = false;
    } catch (error) {
      if (!this.settleFailing)
        log.warn("home-status.settle-failed", { error: formatLogError(error, { message: false }) });
      this.settleFailing = true;
    }
    for (const round of await storage.homeStatusRounds.listHomeStatusRounds()) {
      if (round.closedAt) continue;
      for (const target of round.targets) {
        if (this.stopped || this.running.size >= HOME_STATUS_MAX_CONCURRENT) return;
        if (
          target.state !== "pending" ||
          (target.retryAt ?? 0) > this.now() ||
          this.running.has(target.questionId)
        )
          continue;
        this.start(round.id, target.questionId);
      }
    }
  }

  /** Resolves once no attempt is running. */
  async idle(): Promise<void> {
    while (this.running.size > 0) await Promise.all(this.running.values());
  }

  /** Starts nothing more. Questions not handed over yet stay recorded for the next start. */
  stop(): void {
    this.stopped = true;
  }

  private start(roundId: string, questionId: string): void {
    const attempt = this.attempt(roundId, questionId)
      .catch((error: unknown) => {
        log.warn("home-status.attempt-failed", {
          error: formatLogError(error, { message: false }),
        });
      })
      .finally(() => this.running.delete(questionId))
      // The freed place goes to the next project; a failure here waits for the due job.
      .then(() => this.advance())
      .catch((error: unknown) => {
        log.warn("home-status.advance-failed", {
          error: formatLogError(error, { message: false }),
        });
      });
    this.running.set(questionId, attempt);
  }

  private async attempt(roundId: string, questionId: string): Promise<void> {
    const rounds = this.context.storage.homeStatusRounds;
    const change = (mutate: (target: HomeStatusTarget, round: HomeStatusRound) => void) =>
      rounds.updateHomeStatusRound(roundId, (round) => {
        const target = round.targets.find((item) => item.questionId === questionId);
        // A reply may have arrived, or the round ended, before this attempt's own answer.
        if (!target || target.state !== "pending" || round.closedAt) return null;
        mutate(target, round);
        return round;
      });
    let due: { round: HomeStatusRound; target: HomeStatusTarget; contacted: boolean } | undefined;
    // Recorded before contact, so a crash during it is never read as "not asked".
    change((target, round) => {
      due = { round, target: { ...target }, contacted: target.contacted === true };
      target.attempts += 1;
      target.contacted = true;
      delete target.retryAt;
    });
    if (!due) return;
    const { round, contacted } = due;
    const target = due.target;
    const result = await this.deliver(round, target);
    change((current) => {
      if (!("retry" in result)) {
        current.state = result.state;
        if (result.reason) current.reason = result.reason;
        else delete current.reason;
        return;
      }
      if (result.retry === "offline") {
        // Nothing left this machine. An earlier unconfirmed attempt still may have.
        if (!contacted) delete current.contacted;
        current.reason = "Its machine is not connected.";
        if (current.attempts < OFFLINE_ATTEMPTS) current.retryAt = this.now() + OFFLINE_RETRY_MS;
        else current.state = contacted ? "asked" : "offline";
        return;
      }
      current.reason = "Delivery was never confirmed.";
      if (current.attempts < UNCONFIRMED_ATTEMPTS)
        current.retryAt = this.now() + UNCONFIRMED_RETRY_MS;
      else current.state = "asked";
    });
  }

  private async deliver(round: HomeStatusRound, target: HomeStatusTarget): Promise<Attempt> {
    const { nodes, nodePortal } = this.context;
    if (!nodes || !nodePortal) return { retry: "offline" };
    try {
      const controllerId = await nodes.selfIdentity();
      const { questionId, projectId, nodeId } = target;
      const input: Question = {
        controllerId,
        projectId,
        repositoryKey: target.key,
        questionId,
        question: round.question,
      };
      const outcome =
        nodeId === controllerId
          ? await deliverStatusQuestion(this.context, input)
          : await routedDomainApi(
              nodeMailClient,
              () => nodes.link(nodeId)?.hello,
              async (command, args, envelope) => {
                const routed = await nodePortal.invokeOnNode(
                  { nodeId, command, args, requestKey: questionId },
                  envelope ? { envelope } : {},
                );
                if (routed.outcome !== "ok") throw new Error("Delivery outcome unknown");
                return routed.result;
              },
            ).deliverHomeStatusQuestion(input);
      if (
        outcome?.questionId !== questionId ||
        outcome.projectId !== projectId ||
        !Object.hasOwn(OUTCOMES, outcome.outcome)
      )
        return { retry: "unconfirmed" };
      return OUTCOMES[outcome.outcome];
    } catch (error) {
      // Both come before the machine could act: it does not know the command, or is not connected.
      if (incompatibility(error, deliverHomeStatusQuestionCommand.name))
        return { state: "unsupported" };
      if (error instanceof NodeUnavailableError) return { retry: "offline" };
      return { retry: "unconfirmed" };
    }
  }
}
