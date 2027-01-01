import {
  buildTmuxPromptWithAttachments,
  createClaudeTmuxStateKey,
  parseClaudeTmuxStateKey,
  parseTmuxPromptAttachments,
} from "@orkestrator/protocol/tmux-prompt";
import { isEnvironmentReadyForAgents } from "@orkestrator/protocol/environment-readiness";
import type { StorageService } from "./storage/index.js";
import type { Environment } from "./models.js";
import { isGeneratedEnvironmentName } from "./environments/index.js";
import { promptQueueHeadHeldByEdit } from "@orkestrator/protocol/prompt-queue-edit";
import { recurringWorkMetrics } from "./recurring/index.js";
import { AGENT_MAIL_PLAN_MODE_REASON } from "@orkestrator/protocol/agent-mail";
import { turnPreventsPlanMode } from "@orkestrator/protocol/environment-interaction";
import {
  claudeTmuxDraftKey,
  isTmuxSubmitHeldByDraft,
  isTmuxSubmitHeldByPlanMode,
} from "./tmux/index.js";
import { createLogger, formatLogError } from "@orkestrator/protocol/logger";

const log = createLogger("tmux");

type CommandInvoker = <T>(command: string, args?: Record<string, unknown>) => Promise<T>;

/** Queues this drainer owns. Native agent queues are drained by `NativeAgentService`. */
const TMUX_AGENT = "claude-tmux";

const QUEUE_RETRY_BASE_MS = 2_000;
const QUEUE_RETRY_CEILING_MS = 60_000;
const MAX_QUEUE_DISPATCH_ATTEMPTS = 5;

/**
 * How old a tmux liveness answer mail presence may reuse. The tab's poll loop
 * checks `has-session` about every 2 s busy or idle, and presence refreshes on
 * the same cadence, so a fresh probe per refresh only repeats the loop's. A
 * dispatch still reads liveness itself (`claude_tmux_status` without this).
 */
const TMUX_PRESENCE_LIVENESS_MAX_AGE_MS = 3_000;

/** Backend view of a tmux tab, as `claude_tmux_status` reports it. */
interface TmuxStatusSnapshot {
  running?: unknown;
  busy?: unknown;
}

function nonBlank(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

export interface PromptQueueDrainerOptions {
  retryBaseMs?: number;
  retryCeilingMs?: number;
  maxDispatchAttempts?: number;
}

/**
 * Backend-owned drainer for claude-tmux prompt queues.
 *
 * The native agent queues (claude, codex, opencode) are drained by
 * `NativeAgentService`, which dispatches through a bridge provider. tmux has no
 * bridge — a prompt is typed into a pane — so it needs its own supervisor, and
 * until it had one nothing sent the next queued tmux prompt unless a React tree
 * happened to be mounted, connected and re-rendering.
 *
 * The durable pieces already existed: the queue, the claim lease, and the
 * `dispatchError` latch all live in storage. This only moves the *dispatcher*
 * server-side, where a renderer reload cannot abandon a claim.
 */
export class PromptQueueDrainer {
  private readonly queueTasks = new Map<string, Promise<void>>();
  private readonly queueAttempts = new Map<string, number>();
  private readonly queueRetryAt = new Map<string, number>();
  /**
   * Confirmed terminal submissions whose durable post-submit marker has not
   * been written yet. This only bridges a transient storage failure in this
   * process. After a process crash, a durable `submittingAt` without
   * `submittedAt` is deliberately treated as ambiguous and parked for a human.
   */
  private readonly confirmedSubmissions = new Map<string, string>();
  private sweep: Promise<number> | null = null;
  private stopped = false;

  constructor(
    private readonly storage: StorageService,
    private readonly invoke: CommandInvoker,
    private readonly options: PromptQueueDrainerOptions = {},
  ) {}

  async shutdown(): Promise<void> {
    this.stopped = true;
    await Promise.allSettled([...(this.sweep ? [this.sweep] : []), ...this.queueTasks.values()]);
    this.queueTasks.clear();
    this.queueAttempts.clear();
    this.queueRetryAt.clear();
    this.confirmedSubmissions.clear();
  }

  /**
   * One pass over every tmux queue that is due.
   *
   * Deliberately timer-free: the backend drives this from the activity sweep it
   * already runs, so tmux queues share one cadence with the native ones instead
   * of adding a third interval polling the same store.
   *
   * Resolves to the number of tmux queues still holding work it may retry on
   * its own (messages or an in-flight prompt, no latched dispatch error), so
   * the caller can slow down while there is none: a queue change wakes it.
   */
  drainAll(): Promise<number> {
    if (this.stopped) return Promise.resolve(0);
    recurringWorkMetrics.requested("tmux-queue-drain");
    if (this.sweep) {
      recurringWorkMetrics.coalesced("tmux-queue-drain");
      return this.sweep;
    }
    const sweep = recurringWorkMetrics
      .observe("tmux-queue-drain", () => this.runSweep())
      .finally(() => {
        if (this.sweep === sweep) this.sweep = null;
      });
    this.sweep = sweep;
    return sweep;
  }

  /**
   * Types agent mail into an idle tab. The session's liveness is always probed
   * afresh (`claude_tmux_status` without a reuse age), so mail never reaches a
   * dead session on an answer the poll loop gave seconds ago, and the
   * environment, queue and editor focus are checked again after that probe,
   * with a final focus check inside the queue boundary.
   *
   * `presence` is what {@link mailInjectPresence} answered for this tab in the
   * same pass. When it is `idle` those reads have just been made, so the
   * gate does not repeat them before the probe (#1667, BG-15).
   * Without it they run first, so an unchecked caller still stops at a held
   * queue or draft before spending a probe.
   *
   * Mail no person sent may not put Claude in plan mode, whoever opened the
   * tab, except in an Interactive environment. In a tab a person set to Plan
   * it is held (`plan-mode`) until they leave Plan.
   */
  async dispatchMailInject(input: {
    environmentId: string;
    tabId: string;
    text: string;
    /** The user wrote all of it. */
    queuedByPerson?: boolean;
    presence?: Awaited<ReturnType<PromptQueueDrainer["mailInjectPresence"]>>;
  }): Promise<
    | { outcome: "accepted" }
    | {
        outcome: "held";
        reason:
          "queue" | "draft" | "busy" | "environment-unready" | typeof AGENT_MAIL_PLAN_MODE_REASON;
      }
    | { outcome: "unknown" }
  > {
    const stateKey = createClaudeTmuxStateKey(input.environmentId, input.tabId);
    const queueKey = `${TMUX_AGENT}\0${stateKey}`;
    const draftKey = claudeTmuxDraftKey(input.environmentId, input.tabId);
    if (input.presence !== "idle") {
      const gate = await this.mailInjectHold(input.environmentId, queueKey, draftKey);
      if ("outcome" in gate) return gate;
    }
    const status = await this.invoke<TmuxStatusSnapshot | null>("claude_tmux_status", {
      environmentId: input.environmentId,
      tabId: input.tabId,
    });
    // Mail is not user work and must never resurrect a stopped session.
    if (!status?.running || status.busy === true) return { outcome: "held", reason: "busy" };
    const gate = await this.mailInjectHold(input.environmentId, queueKey, draftKey);
    if ("outcome" in gate) return gate;
    const preventPlanMode = turnPreventsPlanMode({
      interactionMode: gate.environment.interactionMode,
      byPerson: input.queuedByPerson === true,
    });
    const boundary = await this.storage.withEmptyPromptQueueForMail(
      queueKey,
      input.environmentId,
      async () => {
        if (this.storage.mailDraftFocus.holds(draftKey)) {
          return { outcome: "held", reason: "draft" } as const;
        }
        try {
          await this.invoke("claude_tmux_submit_queued", {
            environmentId: input.environmentId,
            tabId: input.tabId,
            text: input.text,
            ...(preventPlanMode ? { preventPlanMode } : {}),
          });
          return { outcome: "accepted" } as const;
        } catch (error) {
          // Refused under the tmux locks before anything was typed: a draft
          // hold like any other, not an ambiguous send.
          if (isTmuxSubmitHeldByDraft(error)) return { outcome: "held", reason: "draft" } as const;
          if (isTmuxSubmitHeldByPlanMode(error))
            return { outcome: "held", reason: AGENT_MAIL_PLAN_MODE_REASON } as const;
          return { outcome: "unknown" } as const;
        }
      },
    );
    return boundary.empty ? boundary.value : { outcome: "held", reason: "queue" };
  }

  /** Why mail must wait for this tab's environment, queue or draft; else the environment it read. */
  private async mailInjectHold(
    environmentId: string,
    queueKey: string,
    draftKey: string,
  ): Promise<
    | { outcome: "held"; reason: "queue" | "draft" | "environment-unready" }
    | { environment: Environment }
  > {
    const [environment, queue] = await Promise.all([
      this.storage.getEnvironment(environmentId),
      this.storage.getPromptQueue(queueKey),
    ]);
    if (
      !environment ||
      environment.deletionRequestedAt ||
      !isEnvironmentReadyForAgents(environment)
    ) {
      return { outcome: "held", reason: "environment-unready" };
    }
    if (queue && (queue.inFlight !== undefined || queue.messages.length > 0)) {
      return { outcome: "held", reason: "queue" };
    }
    if (this.storage.mailDraftFocus.holds(draftKey)) return { outcome: "held", reason: "draft" };
    return { environment };
  }

  /**
   * Read-only gate used by agent mail before it claims a durable message.
   * `known.environment` is a read of the environment row the caller made in
   * the same pass; absent, the gate reads it itself (#2131).
   */
  async mailInjectPresence(
    input: {
      environmentId: string;
      tabId: string;
    },
    known: { environment?: Environment | null } = {},
  ): Promise<"idle" | "working" | "draft" | "environment_unready"> {
    const stateKey = createClaudeTmuxStateKey(input.environmentId, input.tabId);
    const queueKey = `${TMUX_AGENT}\0${stateKey}`;
    const draftKey = claudeTmuxDraftKey(input.environmentId, input.tabId);
    const [environment, queue] = await Promise.all([
      known.environment !== undefined
        ? known.environment
        : this.storage.getEnvironment(input.environmentId),
      this.storage.getPromptQueue(queueKey),
    ]);
    if (
      !environment ||
      environment.deletionRequestedAt ||
      !isEnvironmentReadyForAgents(environment)
    ) {
      return "environment_unready";
    }
    if (this.storage.mailDraftFocus.holds(draftKey)) return "draft";
    if (queue && (queue.inFlight !== undefined || queue.messages.length > 0)) return "working";
    const status = await this.invoke<TmuxStatusSnapshot | null>("claude_tmux_status", {
      ...input,
      livenessMaxAgeMs: TMUX_PRESENCE_LIVENESS_MAX_AGE_MS,
    });
    return status?.running && status.busy !== true ? "idle" : "working";
  }

  private async runSweep(): Promise<number> {
    const now = Date.now();
    const queues = await this.storage.listAllPromptQueues();
    if (this.stopped) return 0;
    const pending = queues.filter((queue) => {
      const separator = queue.queueKey.indexOf("\0");
      if (queue.queueKey.slice(0, separator) !== TMUX_AGENT) return false;
      return (
        (queue.messages.length > 0 || queue.inFlight !== undefined) &&
        // A latched dispatch error is the user's to clear; retrying it here
        // would spin on the same prompt and hide the error they must see.
        queue.dispatchError === undefined
      );
    });
    await Promise.allSettled(
      pending
        .filter((queue) => (this.queueRetryAt.get(queue.queueKey) ?? 0) <= now)
        .map((queue) => this.drainQueue(queue.queueKey)),
    );
    return pending.length;
  }

  /** Drain one queue, collapsing concurrent requests onto the in-flight pass. */
  drainQueue(queueKey: string): Promise<void> {
    if (this.stopped) return Promise.resolve();
    const existing = this.queueTasks.get(queueKey);
    if (existing) return existing;
    const task = this.drainQueueOnce(queueKey).finally(() => {
      if (this.queueTasks.get(queueKey) === task) this.queueTasks.delete(queueKey);
    });
    this.queueTasks.set(queueKey, task);
    return task;
  }

  private async drainQueueOnce(queueKey: string): Promise<void> {
    try {
      await this.drainReadyQueue(queueKey);
    } catch (error) {
      // Any fault that escapes must still back off. A storage read that throws
      // bypasses every inner handler and the sweep's `allSettled` swallows it,
      // so without this the queue would be retried every two seconds with no
      // attempt counter, no latch and no log.
      await this.defer(queueKey, error instanceof Error ? error.name : "unknown drain error").catch(
        () => undefined,
      );
    }
  }

  private async drainReadyQueue(queueKey: string): Promise<void> {
    if (this.stopped) return;
    const separator = queueKey.indexOf("\0");
    if (separator <= 0) return;
    if (queueKey.slice(0, separator) !== TMUX_AGENT) return;
    const stateKey = queueKey.slice(separator + 1);
    const target = parseClaudeTmuxStateKey(stateKey);
    if (!target) return;

    const queue = await this.storage.getPromptQueue(queueKey);
    if (!queue || queue.dispatchError) return;
    // An edit holds the head; finishing it wakes this queue again.
    if (queue.inFlight === undefined && promptQueueHeadHeldByEdit(queue)) return;
    if (queue.environmentId !== target.environmentId) {
      // A persisted queue is a trust boundary. Never let the owner field and
      // the environment encoded in its routing key select different targets.
      await this.defer(queueKey, "queue target does not match its owner");
      return;
    }
    if (queue.inFlight?.submittedAt) {
      await this.storage.acknowledgePromptQueueDispatch(queueKey, queue.inFlight.requestId);
      this.confirmedSubmissions.delete(queueKey);
      this.clearBackoff(queueKey);
      return;
    }
    if (queue.inFlight?.submittingAt) {
      if (this.confirmedSubmissions.get(queueKey) === queue.inFlight.requestId) {
        const submitted = await this.storage.markPromptQueueDispatchSubmitted(
          queueKey,
          queue.inFlight.requestId,
        );
        if (
          submitted?.inFlight?.requestId !== queue.inFlight.requestId ||
          !submitted.inFlight.submittedAt
        ) {
          this.confirmedSubmissions.delete(queueKey);
          return;
        }
        await this.storage.acknowledgePromptQueueDispatch(queueKey, queue.inFlight.requestId);
        this.confirmedSubmissions.delete(queueKey);
        this.clearBackoff(queueKey);
        return;
      }
      await this.storage.failPromptQueueDispatch(
        queueKey,
        queue.inFlight.requestId,
        "Queued prompt submission was interrupted and may already have reached Claude. Review the pane before retrying.",
      );
      this.clearBackoff(queueKey);
      return;
    }
    const environment = await this.storage.getEnvironment(queue.environmentId);
    if (!environment || environment.deletionRequestedAt) return;
    // A stopped or still-provisioning environment must not be driven by a
    // leftover queued prompt.
    if (!isEnvironmentReadyForAgents(environment)) {
      await this.defer(queueKey, "environment is not ready for agents");
      return;
    }

    const draftKey = claudeTmuxDraftKey(target.environmentId, target.tabId);
    const draftHeld = () => this.storage.mailDraftFocus.holds(draftKey);
    if (draftHeld()) return;

    let status = await this.invoke<TmuxStatusSnapshot | null>("claude_tmux_status", {
      environmentId: target.environmentId,
      tabId: target.tabId,
    });
    if (!status || status.running !== true) {
      // The renderer is not the owner of a queued decision. Reconstruct an
      // existing detached tmux session (or start the missing one) so a backend
      // restart can continue draining with no mounted tab.
      status = await this.invoke<TmuxStatusSnapshot | null>("claude_tmux_start", {
        environmentId: target.environmentId,
        tabId: target.tabId,
      });
      if (!status || status.running !== true) {
        await this.defer(queueKey, "tmux session is not running");
        return;
      }
    }
    // Busy is not a failure: the turn in flight will finish and the next sweep
    // picks the queue up. Backing off here would delay it for no reason.
    if (status.busy === true) return;

    if (this.stopped || draftHeld()) return;

    const reservation = await this.storage.reservePromptQueueHeadForDispatch(
      queueKey,
      queue.revision,
    );
    if (!reservation || typeof reservation.message !== "object") return;
    if (reservation.submittedAt) {
      await this.storage.acknowledgePromptQueueDispatch(queueKey, reservation.requestId);
      this.confirmedSubmissions.delete(queueKey);
      this.clearBackoff(queueKey);
      return;
    }
    if (reservation.submittingAt) {
      if (this.confirmedSubmissions.get(queueKey) === reservation.requestId) {
        const submitted = await this.storage.markPromptQueueDispatchSubmitted(
          queueKey,
          reservation.requestId,
        );
        if (
          submitted?.inFlight?.requestId !== reservation.requestId ||
          !submitted.inFlight.submittedAt
        ) {
          this.confirmedSubmissions.delete(queueKey);
          return;
        }
        await this.storage.acknowledgePromptQueueDispatch(queueKey, reservation.requestId);
        this.confirmedSubmissions.delete(queueKey);
        this.clearBackoff(queueKey);
        return;
      }
      await this.storage.failPromptQueueDispatch(
        queueKey,
        reservation.requestId,
        "Queued prompt submission was interrupted and may already have reached Claude. Review the pane before retrying.",
      );
      this.clearBackoff(queueKey);
      return;
    }

    // Revalidate every durable routing fact after reservation. Environment
    // deletion and queue replacement can both race the earlier asynchronous
    // status check.
    const [latestEnvironment, latestQueue] = await Promise.all([
      this.storage.getEnvironment(target.environmentId),
      this.storage.getPromptQueue(queueKey),
    ]);
    if (
      !latestEnvironment ||
      latestEnvironment.deletionRequestedAt ||
      !isEnvironmentReadyForAgents(latestEnvironment) ||
      latestQueue?.environmentId !== target.environmentId ||
      latestQueue.inFlight?.requestId !== reservation.requestId
    ) {
      await this.storage.failPromptQueueDispatch(
        queueKey,
        reservation.requestId,
        "Queued prompt target changed before submission. Review it before retrying.",
      );
      this.clearBackoff(queueKey);
      return;
    }
    // Nothing has been typed: a focused draft puts the head back, under its
    // own identity, to wait visibly until focus moves away.
    if (draftHeld()) {
      await this.storage.returnUnsentPromptQueueHead(queueKey, reservation.requestId);
      return;
    }
    const message = reservation.message as Record<string, unknown>;
    const attachments = parseTmuxPromptAttachments(message.attachments);
    if (!nonBlank(message.text) && attachments.length === 0) {
      // Nothing to type. Consume it rather than retrying an empty prompt.
      await this.storage.acknowledgePromptQueueDispatch(queueKey, reservation.requestId);
      return;
    }

    const prompt = buildTmuxPromptWithAttachments(
      nonBlank(message.text) ? message.text : "",
      attachments,
      latestEnvironment.containerId ?? undefined,
    );
    // Recheck inside the queue write after waiting for the lease.
    const submitting = await this.storage.markPromptQueueDispatchSubmitting(
      queueKey,
      reservation.requestId,
      () => !draftHeld(),
    );
    if (
      submitting?.inFlight?.requestId !== reservation.requestId ||
      !submitting.inFlight.submittingAt
    ) {
      // Refused inside the queue write: unfenced, so certainly not typed.
      if (draftHeld())
        await this.storage.returnUnsentPromptQueueHead(queueKey, reservation.requestId);
      return;
    }
    try {
      await this.invoke("claude_tmux_submit_queued", {
        environmentId: target.environmentId,
        tabId: target.tabId,
        text: prompt,
      });
    } catch (error) {
      if (isTmuxSubmitHeldByDraft(error)) {
        // Focus returned while tmux waited for its locks, and the submission
        // was refused there before anything was typed. Lift the fence and put
        // the prompt back at the head, so it waits visibly for the draft.
        await this.storage.returnUnsentPromptQueueHead(queueKey, reservation.requestId, {
          nothingTyped: true,
        });
        return;
      }
      // `send-keys` can fail after typing some or all of the prompt. There is no
      // safe automatic retry after crossing this boundary, so park it for an
      // explicit, informed user decision.
      await this.storage.failPromptQueueDispatch(
        queueKey,
        reservation.requestId,
        `Queued prompt submission may have partially completed (${error instanceof Error ? error.name : "unknown error"}). Review the pane before retrying.`,
      );
      this.clearBackoff(queueKey);
      return;
    }
    // Named only from a prompt that was typed: a submission withdrawn for a
    // focused draft can be cancelled, and must not leave its text as the name.
    await this.renameEnvironmentFromFirstPrompt(latestEnvironment, prompt);
    this.confirmedSubmissions.set(queueKey, reservation.requestId);
    const submitted = await this.storage.markPromptQueueDispatchSubmitted(
      queueKey,
      reservation.requestId,
    );
    if (
      submitted?.inFlight?.requestId !== reservation.requestId ||
      !submitted.inFlight.submittedAt
    ) {
      this.confirmedSubmissions.delete(queueKey);
      return;
    }
    await this.storage.acknowledgePromptQueueDispatch(queueKey, reservation.requestId);
    this.confirmedSubmissions.delete(queueKey);
    this.clearBackoff(queueKey);
  }

  /**
   * Back off failures that happen before a prompt has a dispatch reservation.
   * Once a reservation exists, failures are handled at their call sites and
   * parked with a durable error carrying that request identity.
   */
  private async defer(queueKey: string, reason: string): Promise<void> {
    const attempts = (this.queueAttempts.get(queueKey) ?? 0) + 1;
    this.queueAttempts.set(queueKey, attempts);
    if (attempts >= (this.options.maxDispatchAttempts ?? MAX_QUEUE_DISPATCH_ATTEMPTS)) {
      // The key and the reason are safe to log; the prompt itself never is.
      log.warn("queue.failing", { queueKey, attempts, reason });
    }
    const backoff = Math.min(
      this.options.retryCeilingMs ?? QUEUE_RETRY_CEILING_MS,
      (this.options.retryBaseMs ?? QUEUE_RETRY_BASE_MS) * 2 ** Math.min(attempts - 1, 8),
    );
    this.queueRetryAt.set(queueKey, Date.now() + backoff);
  }

  private clearBackoff(queueKey: string): void {
    this.queueAttempts.delete(queueKey);
    this.queueRetryAt.delete(queueKey);
  }

  private async renameEnvironmentFromFirstPrompt(
    environment: Environment,
    prompt: string,
  ): Promise<void> {
    if (!nonBlank(prompt) || !isGeneratedEnvironmentName(environment.name)) return;
    try {
      await this.invoke("prepare_environment_first_prompt", {
        environmentId: environment.id,
        prompt,
      });
    } catch (error) {
      // A name is cosmetic; never let it block the prompt.
      log.warn("queue.rename-failed", {
        environmentId: environment.id,
        error: formatLogError(error, { message: false }),
      });
    }
  }
}
