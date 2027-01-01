/**
 * What a build does after its provider stopped a step for a reason that can pass.
 *
 * - An overloaded service, a rate limit or a lost network: the step stays
 *   active and is tried again a few times, with growing pauses.
 * - A signed-out account: the build fails and says so, then goes on by itself
 *   once its machine has another login to use, whether an automatic move or the
 *   user's own sign-in brought it. Once per login, a few times per step.
 *
 * A step goes on in its own session, so its work is kept. Before anything is
 * sent the session is read again: a running turn, or a result that was already
 * submitted, is never done twice. A review panel keeps the reports it has and
 * runs only the failed reviewers again.
 *
 * Everything here is in the pipeline's record (`providerRecovery`), so a
 * restart neither loses nor repeats it. There is no timer: the pipeline
 * supervisor's own pass asks (`scheduling.ts`).
 */
import { createHash } from "node:crypto";
import {
  isActiveBuildPhase,
  isBuildPipeline,
  type BuildPipeline,
  type BuildPipelineAgent,
  type PipelineSession,
  type ResumableBuildPhase,
} from "@orkestrator/protocol/build-pipeline";
import {
  isPassingProviderCause,
  pipelineAccountWait,
  type PipelineProviderRecovery,
  type PipelineProviderStop,
} from "@orkestrator/protocol/pipeline-provider-recovery";
import { createLogger, formatLogError } from "@orkestrator/protocol/logger";
import {
  providerAccountLabel,
  ProviderStopError,
  sessionFailureCause,
  type ProviderStop,
} from "../provider-stop.js";
import type { BuildPipelineContext } from "./context.js";
import type { BuildPipelineAgents } from "./service-agents.js";
import type { BuildPipelineInteractions } from "./service-interactions.js";
import {
  errorMessage,
  PreSessionStageStartError,
  resumablePhase,
  sessionForCurrentPhase,
  sessionPhaseFor,
} from "./service-helpers.js";

const log = createLogger("build-pipeline");

/** Pauses before each further try of a step a passing error stopped. */
export const PROVIDER_RETRY_DELAYS_MS: readonly number[] = [30_000, 120_000, 300_000, 600_000];
/** A provider that asks for a longer wait than this is not a passing error. */
const MAX_PROVIDER_RETRY_WAIT_MS = 15 * 60_000;
/** Times one step goes on after its machine got another login. */
export const MAX_ACCOUNT_CONTINUATIONS = 3;
/** After this a build that waited for an account stays stopped. */
const MAX_ACCOUNT_WAIT_MS = 7 * 24 * 60 * 60_000;
/** How long a Retry that lost the race against an automatic continuation is taken as done. */
const RECENT_CONTINUATION_MS = 5 * 60_000;

/** The login a step's agent runs on, and the one its next turn would. */
export interface StepSignIn {
  /** Digest of the login the session ran on. */
  ranOn: string;
  /** Digest of the login the next turn gets. */
  next: string;
  /** Whether that next login is signed in. */
  signedIn: boolean;
  /** Other work still holds the environment's bridge on its current login. */
  busy: boolean;
}

/**
 * Reads a step's login on this machine. `null`: this machine does not manage
 * the login (another platform, or a container signed in on its own), so the
 * step's bridge is asked instead.
 */
export type ReadStepSignIn = (
  environmentId: string,
  agent: BuildPipelineAgent,
) => Promise<StepSignIn | null>;

export function dropPendingProviderRecovery(pipeline: BuildPipeline): void {
  if (pipeline.providerRecovery) delete pipeline.providerRecovery.pending;
}

/** Whether the build just went on by itself, so a Retry pressed for the same failure is done. */
export function continuedByItselfRecently(pipeline: BuildPipeline): boolean {
  const at = pipeline.providerRecovery?.continuedAt;
  return (
    isActiveBuildPhase(pipeline.phase) &&
    at !== undefined &&
    Date.now() - Date.parse(at) < RECENT_CONTINUATION_MS
  );
}

/** The step that is to go on in this session now, or undefined. */
export function dueSessionContinuation(
  pipeline: BuildPipeline,
  session: PipelineSession,
): PipelineProviderStop | undefined {
  const pending = pipeline.providerRecovery?.pending;
  return pending && pending.sessionId === session.sdkSessionId ? pending : undefined;
}

/**
 * The error of a review that ended without a report, with the cause that could
 * pass when a failed reviewer or the consolidation named one. A panel the user
 * stopped part of is left to them: trying again would start their stopped
 * reviewers too.
 */
export function reviewPanelError(pipeline: BuildPipeline, error: string): Error {
  const fanout = pipeline.reviewFanout;
  const own = sessionFailureCause(error);
  if (own && fanout?.consolidation) {
    return new ProviderStopError(error, {
      cause: own,
      agent: fanout.consolidation.agent as BuildPipelineAgent,
    });
  }
  const reviewers = fanout?.reviewers ?? [];
  if (reviewers.some((reviewer) => reviewer.status === "cancelled")) return new Error(error);
  const stops = reviewers
    .filter((reviewer) => reviewer.status === "failed")
    .map((reviewer) => ({
      cause: sessionFailureCause(reviewer.error),
      agent: reviewer.agent as BuildPipelineAgent,
    }));
  const stop =
    stops.find(({ cause }) => isPassingProviderCause(cause)) ??
    stops.find(({ cause }) => cause === "authentication");
  return stop?.cause
    ? new ProviderStopError(error, { cause: stop.cause, agent: stop.agent })
    : new Error(error);
}

function minutesOrSeconds(ms: number): string {
  return ms < 120_000
    ? `${Math.max(1, Math.round(ms / 1_000))} s`
    : `${Math.round(ms / 60_000)} min`;
}

export class BuildPipelineProviderRecovery {
  constructor(
    private readonly ctx: BuildPipelineContext,
    private readonly agents: BuildPipelineAgents,
    private readonly interactions: BuildPipelineInteractions,
  ) {}

  /**
   * Settles a step that stopped on an error: it waits for another try, or the
   * build fails, with or without waiting for an account.
   */
  async settle(pipelineId: string, error: unknown): Promise<void> {
    const record = await this.ctx.storage.getBuildPipeline(pipelineId);
    if (!record || !isBuildPipeline(record.snapshot)) return;
    const pipeline = record.snapshot;
    const phase = resumablePhase(pipeline.phase);
    const stop = phase && this.recoverable(pipelineId, error);
    if (!phase || !stop) return this.interactions.fail(pipelineId, error);
    pipeline.backendRevision = record.revision;
    const ledger = stepLedger(
      pipeline,
      error instanceof PreSessionStageStartError ? error.phase : phase,
    );
    const message = errorMessage(error);
    if (stop.cause === "authentication") {
      const recovery = await this.waitForAccount(pipeline, ledger, stop, error);
      const label = providerAccountLabel(stop.agent);
      return this.interactions.fail(
        pipelineId,
        withMessage(
          error,
          recovery.pending
            ? `${message} The build goes on by itself once this machine has a signed-in ${label} account.`
            : `${message} This step already went on ${times(ledger.accountContinuations ?? 0)} after an account change and was refused each time, so the build stays stopped.`,
        ),
        { providerRecovery: recovery },
      );
    }
    const tried = ledger.retries ?? 0;
    const delay = (this.ctx.options.providerRetryDelaysMs ?? PROVIDER_RETRY_DELAYS_MS)[tried];
    const wait = delay === undefined ? undefined : Math.max(delay, stop.retryAfterMs ?? 0);
    if (wait === undefined || wait > MAX_PROVIDER_RETRY_WAIT_MS) {
      const end =
        wait === undefined
          ? `It was tried again ${times(tried)} without success.`
          : `The provider asked to wait ${minutesOrSeconds(wait)}, so it was not tried again.`;
      return this.interactions.fail(pipelineId, withMessage(error, `${message} ${end}`), {
        providerRecovery: ledger,
      });
    }
    // Nothing may still run in a panel that is about to start again.
    if (phase === "reviewing" && pipeline.reviewFanout) {
      const abortErrors = await this.agents.abandonReviewFanout(pipeline, "error");
      if (abortErrors.length > 0) return this.interactions.fail(pipelineId, error);
    }
    const now = Date.now();
    pipeline.providerRecovery = {
      ...ledger,
      retries: tried + 1,
      pending: {
        ...this.pendingStop(pipeline, stop),
        state: "retry",
        since: new Date(now).toISOString(),
        retryAt: new Date(now + wait).toISOString(),
      },
    };
    const limit = (this.ctx.options.providerRetryDelaysMs ?? PROVIDER_RETRY_DELAYS_MS).length;
    pipeline.error = `${message} The step is tried again after ${minutesOrSeconds(wait)} (try ${tried + 1} of ${limit}).`;
    await this.ctx.save(pipeline, record.revision);
    log.info("step.retry-waiting", {
      pipelineId,
      phase: ledger.phase,
      provider: stop.agent,
      reason: stop.cause,
      attempt: tried + 1,
      delayMs: wait,
    });
  }

  /**
   * Whether an active pipeline waits before its step is tried again. When the
   * time has come and the step has no session to go on in, it asks for the
   * step's ordinary retry.
   */
  async hold(pipeline: BuildPipeline): Promise<boolean> {
    const recovery = pipeline.providerRecovery;
    const pending = recovery?.pending;
    if (!recovery || !pending) return false;
    if (
      pending.state === "account" ||
      recovery.phase !== pipeline.phase ||
      recovery.iteration !== pipeline.iteration
    ) {
      // A restart, a skip or another command moved the build on since.
      delete recovery.pending;
      await this.ctx.save(pipeline, pipeline.backendRevision);
      return true;
    }
    if (pending.state === "retry" && Date.now() < Date.parse(pending.retryAt!)) return true;
    const session = sessionForCurrentPhase(pipeline);
    if (session && dueSessionContinuation(pipeline, session)) return false;
    delete recovery.pending;
    delete pipeline.error;
    if (sessionPhaseFor(recovery.phase)) pipeline.stageRetryRequested = true;
    await this.ctx.save(pipeline, pipeline.backendRevision);
    return true;
  }

  /**
   * One look at a failed build that waits for an account. It goes on only with
   * a signed-in login other than the one it was refused on, in an environment
   * that still runs, and never beside a newer build of the same work.
   */
  async continueWithAccount(pipeline: BuildPipeline): Promise<void> {
    const pending = pipelineAccountWait(pipeline);
    const recovery = pipeline.providerRecovery;
    if (!pending || !recovery) return;
    if (
      Date.now() - Date.parse(pending.since) > MAX_ACCOUNT_WAIT_MS ||
      (await this.replaced(pipeline))
    ) {
      delete recovery.pending;
      pipeline.error = `${pipeline.error ?? "The build stopped."} It no longer waits for an account.`;
      await this.ctx.save(pipeline, pipeline.backendRevision);
      return;
    }
    const environment = await this.ctx.storage.getEnvironment(pipeline.environmentId);
    if (environment?.status !== "running") return;
    const login = await this.readLogin(pipeline, pending.agent, pending.sessionId);
    if (!login) return;
    if (!login.signedIn || pending.loginKey === undefined) {
      // Signing the same account in again is then a change too.
      if (pending.loginKey === login.next) return;
      pending.loginKey = login.next;
      await this.ctx.save(pipeline, pipeline.backendRevision);
      return;
    }
    if (login.next === pending.loginKey || login.busy) return;

    const now = new Date().toISOString();
    pipeline.phase = recovery.phase;
    recovery.accountContinuations = (recovery.accountContinuations ?? 0) + 1;
    recovery.continuedAt = now;
    recovery.pending = { ...pending, state: "continue", since: now };
    delete pipeline.error;
    delete pipeline.failureContext;
    delete pipeline.reconnectAttempt;
    delete pipeline.completionCommentStatus;
    delete pipeline.completionCommentError;
    pipeline.pendingKanbanReactivation = true;
    delete pipeline.kanbanReactivationRetryAt;
    const session = pipeline.sessions.find((entry) => entry.sdkSessionId === pending.sessionId);
    if (session) {
      session.status = "running";
      delete session.error;
    }
    await this.ctx.save(pipeline, pipeline.backendRevision);
    log.info("step.account-continued", {
      pipelineId: pipeline.id,
      phase: recovery.phase,
      provider: pending.agent,
      attempt: recovery.accountContinuations,
    });
    // Reconnecting is what moves the bridge to the new login.
    const cached = this.ctx.providers.get(`${pipeline.environmentId}:${pending.agent}`);
    if (cached) await this.agents.evictUnreachableProvider(pipeline, pending.agent, cached);
  }

  /** What stopped the step, when that is a reason that can pass. */
  private recoverable(
    pipelineId: string,
    error: unknown,
  ): (ProviderStop & { cause: PipelineProviderStop["cause"] }) | undefined {
    if (error instanceof ProviderStopError) {
      const { cause } = error.stop;
      return cause === "authentication" || isPassingProviderCause(cause)
        ? { ...error.stop, cause }
        : undefined;
    }
    // A step whose session could not even open because nobody is signed in.
    if (error instanceof PreSessionStageStartError) {
      const agent = this.ctx.lastProviderAgent.get(pipelineId);
      if (
        agent &&
        sessionFailureCause(`The step session failed: ${error.message}`) === "authentication"
      )
        return { cause: "authentication", agent };
    }
    return undefined;
  }

  private pendingStop(
    pipeline: BuildPipeline,
    stop: ProviderStop & { cause: PipelineProviderStop["cause"] },
  ): Pick<PipelineProviderStop, "cause" | "agent" | "sessionId"> {
    const session =
      pipeline.phase === "reviewing" && pipeline.reviewFanout
        ? undefined
        : sessionForCurrentPhase(pipeline);
    return {
      cause: stop.cause,
      agent: stop.agent,
      ...(session && !session.adoptedFromTabId ? { sessionId: session.sdkSessionId } : {}),
    };
  }

  private async waitForAccount(
    pipeline: BuildPipeline,
    ledger: PipelineProviderRecovery,
    stop: ProviderStop & { cause: PipelineProviderStop["cause"] },
    error: unknown,
  ): Promise<PipelineProviderRecovery> {
    if ((ledger.accountContinuations ?? 0) >= MAX_ACCOUNT_CONTINUATIONS) return ledger;
    const pending = this.pendingStop(pipeline, stop);
    // No session of the step exists yet: the current one is the step before it.
    if (error instanceof PreSessionStageStartError) delete pending.sessionId;
    const login = await this.readLogin(pipeline, pending.agent, pending.sessionId);
    return {
      ...ledger,
      pending: {
        ...pending,
        state: "account",
        since: new Date().toISOString(),
        ...(login ? { loginKey: login.ranOn } : {}),
      },
    };
  }

  /** The step's login from this machine's accounts, else from the step's own bridge. */
  private async readLogin(
    pipeline: BuildPipeline,
    agent: BuildPipelineAgent,
    sessionId: string | undefined,
  ): Promise<StepSignIn | undefined> {
    try {
      const login = await this.ctx.options.stepSignIn?.(pipeline.environmentId, agent);
      if (login) return login;
      const provider = await this.agents.provider(pipeline, agent);
      const status = await provider.authStatus?.(sessionId);
      if (!status) return undefined;
      const key = createHash("sha256").update(`bridge:${status.state}`).digest("hex").slice(0, 32);
      return { ranOn: key, next: key, signedIn: status.state === "signed-in", busy: false };
    } catch (error) {
      log.debug("step.login-unread", {
        pipelineId: pipeline.id,
        provider: agent,
        error: formatLogError(error, { message: false }),
      });
      return undefined;
    }
  }

  /** Whether a later build took over this one's ticket or environment. */
  private async replaced(pipeline: BuildPipeline): Promise<boolean> {
    const created = Date.parse(pipeline.createdAt);
    return (await this.ctx.storage.listAllBuildPipelines()).some(({ id, snapshot }) => {
      if (id === pipeline.id || !isBuildPipeline(snapshot)) return false;
      return (
        Date.parse(snapshot.createdAt) > created &&
        (snapshot.environmentId === pipeline.environmentId ||
          (snapshot.projectId === pipeline.projectId && snapshot.taskId === pipeline.taskId))
      );
    });
  }
}

/** The counts of this step in this round; a step that moved on starts new ones. */
function stepLedger(pipeline: BuildPipeline, phase: ResumableBuildPhase): PipelineProviderRecovery {
  const known = pipeline.providerRecovery;
  if (known?.phase !== phase || known.iteration !== pipeline.iteration) {
    return { phase, iteration: pipeline.iteration };
  }
  const { pending: _pending, ...ledger } = known;
  return ledger;
}

function times(count: number): string {
  return count === 1 ? "once" : `${count} times`;
}

/** The same failure with more to say; `fail` reads the phase of a step that never opened. */
function withMessage(error: unknown, message: string): Error {
  return error instanceof PreSessionStageStartError
    ? new PreSessionStageStartError(new Error(message), error.phase)
    : new Error(message);
}
