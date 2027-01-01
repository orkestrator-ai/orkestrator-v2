/**
 * Sends a prompt again once the Claude login it was refused for is back.
 *
 * Claude answers a turn it has no usable login for (none, expired, timed out or
 * revoked) with a fixed refusal as an ordinary reply and does nothing else. This used to be recovered in the
 * renderer, from an in-memory copy of the last prompt: it worked only on the
 * device that sent it, while that tab stayed mounted. The backend now owns it:
 *
 * 1. An accepted plain prompt on an interactive Claude session is remembered
 *    in memory (`remember`), bounded in count and size. Nothing is written for
 *    the overwhelmingly common turn that was not refused.
 * 2. When that turn ends (or a client asks, `status`), the transcript's tail
 *    is read once. If the notice is still the latest exchange, the prompt is
 *    recorded durably on the session (`signInResend`). A later accepted
 *    dispatch clears it, in the same write that journals that dispatch.
 * 3. When any client finishes a Claude sign-in (`resendAll`), every held prompt
 *    whose refusal is still the session's last word is taken, exactly once
 *    under the session lease, and dispatched. The activity sweep resumes
 *    resends deferred by a focused draft once the editor releases it. A
 *    deferral records the completed sign-in on the held record
 *    (`signedInAt`), so a restarted backend resumes it too, and a transient
 *    failure before the record is taken is retried with backoff.
 *
 * What goes out depends on how the turn ended (`loginRefusalExchange`). A turn
 * Claude refused outright never ran, so the same prompt is sent again. A turn
 * whose login failed part-way (the 401 form) already did some of the work, so
 * repeating the prompt would redo it: the session is asked to continue instead
 * (`SIGN_IN_CONTINUE_PROMPT`), with the same controls.
 *
 * At-most-once holds because the resend is an ordinary journaled dispatch whose
 * request id is derived from the refused one: the refused id is already
 * journaled and would be answered as a duplicate, while a fixed derivation means
 * two attempts can never become two turns. An ambiguous outcome parks like any
 * other interactive dispatch, for the user to retry or discard; it is never
 * retried here. A rejection is not retried either: the user can see their message
 * and the sign-in card asks them to resend it.
 */
import { isClaudeLoginRefusalText } from "@orkestrator/protocol/claude-login-notice";
import type { NativeAgentRuntimeProvider } from "../agent-provider-contract.js";
import { continuedTurnFields } from "./plan-mode-guard.js";
import type { PersistedNativeAgentSession, PersistedNativeAgentSignInResend } from "../models.js";
import {
  nativeAgentSessionStorageKey,
  type DispatchNativeAgentPromptInput,
  type EnsureNativeAgentSessionInput,
  type NativeAgentProjectionInput,
} from "./service-shared.js";
import { sessionSignInResend, type StorageService } from "../storage/index.js";
import { createLogger, formatLogError } from "@orkestrator/protocol/logger";

const log = createLogger("native-agent");

/** Sessions with a remembered prompt; every entry is at most one prompt. */
const MAX_CANDIDATES = 64;
/**
 * A prompt larger than this, attachments included (one can carry its bytes as a
 * data URL), is not worth holding for a rare recovery. Its card asks for a resend.
 */
const MAX_CANDIDATE_CHARACTERS = 1_000_000;
/** The notice and the prompt it answers are always the newest rows. */
const REFUSAL_PROBE_MESSAGES = 8;

/**
 * Sent instead of the original prompt when the login failed part-way through
 * the turn: the conversation already holds the request and the work done so
 * far, and only the rest is missing.
 */
export const SIGN_IN_CONTINUE_PROMPT =
  "The Claude login expired part-way through your previous turn, and it has now been renewed. Continue the previous request from where you stopped. Do not repeat steps that already completed.";

/** First and longest wait before a deferred resend is tried again after a failure. */
const RESUME_RETRY_BASE_MS = 2_000;
const RESUME_RETRY_MAX_MS = 60_000;

/** The derived identity of the one resend a refused request may produce. */
export function signInResendRequestId(refusedRequestId: string): string {
  return `${refusedRequestId}:after-sign-in`;
}

export interface NativeAgentSignInResendsHost {
  storage: StorageService;
  now: () => number;
  provider: (input: EnsureNativeAgentSessionInput) => Promise<NativeAgentRuntimeProvider>;
  observeProvider: (
    input: EnsureNativeAgentSessionInput,
  ) => Promise<NativeAgentRuntimeProvider | null | undefined>;
  dispatch: (
    input: DispatchNativeAgentPromptInput,
    stillEligible: () => boolean,
  ) => Promise<unknown>;
  trackScan: (task: Promise<void>) => unknown;
}

function rowText(row: Record<string, unknown>): string {
  if (typeof row.content === "string" && row.content.trim()) return row.content;
  if (!Array.isArray(row.parts)) return "";
  return row.parts
    .map((part) =>
      part && typeof part === "object" && (part as { type?: unknown }).type === "text"
        ? String((part as { content?: unknown }).content ?? "")
        : "",
    )
    .join("");
}

/**
 * How the newest exchange ended, when it ended in Claude's login refusal.
 *
 * - `refused`: the refusal answers the newest user message directly, so the
 *   turn never ran and the prompt can simply be sent again.
 * - `interrupted`: the turn did work first (assistant rows precede the
 *   refusal, or the prompt is older than the rows read), so it is continued.
 *
 * `null` when the newest assistant row is not a refusal, when anything the
 * user sent follows it, or when there is nothing before it at all.
 */
export function loginRefusalExchange(rows: readonly unknown[]): "refused" | "interrupted" | null {
  const records = rows.filter(
    (row): row is Record<string, unknown> => typeof row === "object" && row !== null,
  );
  const lastUser = records.findLastIndex((row) => row.role === "user");
  const lastAssistant = records.findLastIndex((row) => row.role === "assistant");
  if (lastAssistant < 0 || lastUser > lastAssistant) return null;
  if (!isClaudeLoginRefusalText(rowText(records[lastAssistant]!))) return null;
  const workedFirst = records
    .slice(lastUser + 1, lastAssistant)
    .some((row) => row.role === "assistant");
  if (workedFirst) return "interrupted";
  return lastUser >= 0 ? "refused" : null;
}

/**
 * Whether the newest exchange in `rows` ended in Claude's login refusal,
 * either before the turn ran or part-way through it. Once anything follows
 * it, the moment has passed.
 */
export function latestExchangeIsLoginRefusal(rows: readonly unknown[]): boolean {
  return loginRefusalExchange(rows) !== null;
}

/**
 * What one resend attempt came to. `sent` dispatched it; `deferred` handed it
 * back to the sweep because a focused draft holds it; `stopped` found the
 * environment not running; `superseded` and `lost` mean the conversation
 * moved on or another caller took the record.
 */
type ResendOutcome = "sent" | "deferred" | "stopped" | "superseded" | "lost";

/** A refusal covered by a completed sign-in, waiting for its draft to be released. */
interface AwaitingBlurEntry {
  draftKey: string;
  requestId: string;
  /** A resume is in flight; later sweeps leave it alone. */
  resuming: boolean;
  failures: number;
  /** Not tried again before this time (ms) after a failed attempt. */
  retryAt: number;
}

function sessionDraftKey(session: PersistedNativeAgentSession): string {
  return `${session.agent}:${session.environmentId}:${encodeURIComponent(session.logicalSessionKey)}`;
}

function sessionIdentity(session: PersistedNativeAgentSession): EnsureNativeAgentSessionInput {
  return {
    environmentId: session.environmentId,
    agent: session.agent,
    logicalSessionKey: session.logicalSessionKey,
  };
}

export class NativeAgentSignInResends {
  /** Only refusals covered by a completed sign-in. Prompt contents stay in storage. */
  private readonly awaitingBlur = new Map<string, AwaitingBlurEntry>();
  /**
   * Deferrals a previous backend process recorded (`signedInAt`) are loaded
   * into {@link awaitingBlur} once, on the first sweep.
   */
  private recovery: "pending" | "running" | "done" = "pending";
  /** Insertion ordered, so the first key is the oldest. */
  private readonly candidates = new Map<string, PersistedNativeAgentSignInResend>();
  /**
   * One settle per candidate at a time. The turn-end edge and a client's
   * `status` both settle the same candidate, usually at the same moment (the
   * refusal reaching the transcript is what makes the client ask). Without
   * this, whichever arrived second found the candidate already taken and
   * answered `false`, so the card asked the user to resend a prompt the
   * backend was about to send itself.
   */
  private readonly settling = new WeakMap<PersistedNativeAgentSignInResend, Promise<boolean>>();

  constructor(private readonly host: NativeAgentSignInResendsHost) {}

  /**
   * An accepted dispatch. `prompt` is what the provider was sent, including a
   * handoff carrier: a turn it refused never saw that history, and the journal
   * already counts it delivered, so the resend has to carry it.
   */
  remember(
    session: PersistedNativeAgentSession,
    input: DispatchNativeAgentPromptInput,
    prompt: string,
    options: { literalPrompt: boolean },
  ): void {
    this.candidates.delete(session.key);
    if (
      !options.literalPrompt ||
      session.agent !== "claude" ||
      session.origin !== "interactive-native" ||
      input.images?.length ||
      prompt.length + JSON.stringify(input.attachments ?? []).length > MAX_CANDIDATE_CHARACTERS
    ) {
      return;
    }
    this.candidates.set(session.key, {
      requestId: input.requestId,
      providerSessionId: session.providerSessionId,
      prompt,
      recordedAt: new Date(this.host.now()).toISOString(),
      ...(input.attachments?.length ? { attachments: input.attachments } : {}),
      ...(input.model ? { model: input.model } : {}),
      ...(input.reasoningEffort ? { reasoningEffort: input.reasoningEffort } : {}),
      ...(input.mode ? { mode: input.mode } : {}),
      ...(input.preventPlanMode ? { preventPlanMode: true } : {}),
      ...(input.userInteraction || input.queuedByPerson ? { userInteraction: true } : {}),
      ...(input.fastMode === undefined ? {} : { fastMode: input.fastMode }),
      ...(input.subAgent ? { subAgent: input.subAgent } : {}),
      ...(input.includeLocalSettings === undefined
        ? {}
        : { includeLocalSettings: input.includeLocalSettings }),
      ...(input.promptSuggestions === undefined
        ? {}
        : { promptSuggestions: input.promptSuggestions }),
    });
    if (this.candidates.size > MAX_CANDIDATES) {
      const oldest = this.candidates.keys().next().value;
      if (oldest !== undefined) this.candidates.delete(oldest);
    }
  }

  /** A turn ended. Runs off the caller's path: it never delays a queue drain. */
  noteTurnEnded(session: PersistedNativeAgentSession): void {
    if (!this.candidates.has(session.key)) return;
    this.host.trackScan(
      this.settle(session).then(
        () => undefined,
        (error: unknown) => {
          log.warn("sign-in.check-failed", { error: formatLogError(error, { message: false }) });
        },
      ),
    );
  }

  /**
   * A client's view: will this session's refused prompt be sent again after a
   * sign-in? Answering it also records a refusal the turn-end edge has not
   * reached yet, so the notice on screen and this answer cannot disagree.
   */
  async status(input: NativeAgentProjectionInput): Promise<{ pending: boolean }> {
    const key = nativeAgentSessionStorageKey(
      input.environmentId,
      input.agent,
      input.logicalSessionKey,
    );
    const session = await this.host.storage.getNativeAgentSession(key);
    if (!session) return { pending: false };
    const held = sessionSignInResend(session);
    if (held) return { pending: this.heldIsCurrent(session, held) };
    if (await this.settle(session).catch(() => false)) return { pending: true };
    // The turn-end edge may have recorded it between the read above and the
    // settle, taking the candidate with it: the durable record is the answer.
    const latest = await this.host.storage.getNativeAgentSession(key);
    const recorded = latest ? sessionSignInResend(latest) : undefined;
    return { pending: Boolean(latest && recorded && this.heldIsCurrent(latest, recorded)) };
  }

  /** Joins only the check for the candidate this snapshot can settle. */
  private settle(session: PersistedNativeAgentSession): Promise<boolean> {
    const candidate = this.candidates.get(session.key);
    if (!candidate) return Promise.resolve(false);
    if (!this.heldIsCurrent(session, candidate)) {
      // The journal write that accepts a request can land just after this read.
      if (session.dispatchedRequestIds?.includes(candidate.requestId)) {
        this.candidates.delete(session.key);
      }
      return Promise.resolve(false);
    }
    const running = this.settling.get(candidate);
    if (running) return running;
    const task = this.settleCandidate(session, candidate).finally(() => {
      this.settling.delete(candidate);
    });
    this.settling.set(candidate, task);
    return task;
  }

  private heldIsCurrent(
    session: PersistedNativeAgentSession,
    held: PersistedNativeAgentSignInResend,
  ): boolean {
    return (
      held.providerSessionId === session.providerSessionId &&
      session.dispatchedRequestIds?.at(-1) === held.requestId
    );
  }

  /** Sign-in from this backend renews what this session runs on. */
  private async signInCanReach(session: PersistedNativeAgentSession): Promise<boolean> {
    const environment = await this.host.storage.getEnvironment(session.environmentId);
    if (!environment) return false;
    if (environment.environmentType === "local") return true;
    // A container with its own isolated login is signed in from inside it.
    const config = await this.host.storage.loadConfig();
    return config.global.useHostClaudeCredentials !== false;
  }

  private async settleCandidate(
    session: PersistedNativeAgentSession,
    candidate: PersistedNativeAgentSignInResend,
  ): Promise<boolean> {
    const provider = await this.host.observeProvider(sessionIdentity(session));
    if (!provider) return false;
    const rows = await provider.messages(session.providerSessionId, {
      limit: REFUSAL_PROBE_MESSAGES,
    });
    let recorded = false;
    if (latestExchangeIsLoginRefusal(rows) && (await this.signInCanReach(session))) {
      recorded = await this.host.storage.recordNativeAgentSignInResend(session.key, candidate);
    }
    if (this.candidates.get(session.key) === candidate) {
      this.candidates.delete(session.key);
    }
    return recorded;
  }

  /** A Claude sign-in finished, from any client: send what it was refused for. */
  resendAll(): void {
    this.trackResend(this.resendHeldPrompts());
  }

  private trackResend(task: Promise<unknown>): void {
    this.host.trackScan(
      task.then(
        () => undefined,
        (error: unknown) => {
          log.warn("sign-in.resend-failed", { error: formatLogError(error, { message: false }) });
        },
      ),
    );
  }

  /** No provider or storage reads while the editor keeps renewing its hold. */
  resumeAfterDraftRelease(): void {
    if (this.recovery === "pending") {
      this.recovery = "running";
      this.trackResend(this.recoverSignedInDeferrals());
    }
    if (!this.awaitingBlur.size) return;
    const now = this.host.now();
    for (const [key, entry] of Array.from(this.awaitingBlur)) {
      if (entry.resuming || now < entry.retryAt) continue;
      if (this.draftHeld(entry.draftKey, entry.requestId)) continue;
      entry.resuming = true;
      this.trackResend(this.resumeOne(key, entry));
    }
  }

  /**
   * Reload deferrals recorded before a restart. Focus is not persisted: each
   * one is revalidated (session, refusal, draft hold) when the sweep resumes it.
   */
  private async recoverSignedInDeferrals(): Promise<void> {
    try {
      const sessions = await this.host.storage.listNativeAgentSessions();
      for (const session of sessions) {
        if (session.agent !== "claude" || this.awaitingBlur.has(session.key)) continue;
        const held = sessionSignInResend(session);
        if (!held?.signedInAt) continue;
        this.awaitingBlur.set(session.key, this.awaitingEntry(sessionDraftKey(session), held));
      }
      this.recovery = "done";
    } catch (error) {
      this.recovery = "pending";
      throw error;
    }
  }

  private awaitingEntry(
    draftKey: string,
    held: Pick<PersistedNativeAgentSignInResend, "requestId">,
  ): AwaitingBlurEntry {
    return { draftKey, requestId: held.requestId, resuming: false, failures: 0, retryAt: 0 };
  }

  private draftHeld(draftKey: string, requestId: string): boolean {
    return this.host.storage.mailDraftFocus.holds(draftKey, (submitted) => submitted === requestId);
  }

  /**
   * One post-release attempt. The entry stays registered (and `resuming`, so
   * concurrent sweeps coalesce) until the attempt settles. A failure before the
   * held record is taken, or a stopped environment, keeps it for a retry with
   * backoff; once the record is taken a dispatch may have reached the
   * provider, so it is never retried automatically.
   */
  private async resumeOne(key: string, entry: AwaitingBlurEntry): Promise<void> {
    const progress = { taken: false };
    let outcome: ResendOutcome | "failed";
    try {
      const session = await this.host.storage.getNativeAgentSession(key);
      const held = session && sessionSignInResend(session);
      // A newer refusal needs its own sign-in.
      outcome =
        session && held?.requestId === entry.requestId
          ? await this.resendOne(session, held, progress)
          : "superseded";
    } catch (error) {
      outcome = progress.taken ? "lost" : "failed";
      log.warn("sign-in.deferred-resend-failed", {
        error: formatLogError(error, { message: false }),
        retry: !progress.taken,
      });
    }
    // A deferral during the attempt registered a fresh entry.
    if (this.awaitingBlur.get(key) !== entry) return;
    if (outcome === "failed" || outcome === "stopped") {
      entry.resuming = false;
      entry.failures += 1;
      entry.retryAt =
        this.host.now() +
        Math.min(RESUME_RETRY_MAX_MS, RESUME_RETRY_BASE_MS * 2 ** (entry.failures - 1));
      return;
    }
    this.awaitingBlur.delete(key);
  }

  /** Answers how many prompts were dispatched; sessions are independent. */
  async resendHeldPrompts(): Promise<number> {
    // A refusal whose turn-end edge has not run yet has only its candidate.
    for (const key of Array.from(this.candidates.keys())) {
      const session = await this.host.storage.getNativeAgentSession(key);
      if (session) await this.settle(session).catch(() => false);
    }
    const sessions = await this.host.storage.listNativeAgentSessions();
    let dispatched = 0;
    for (const session of sessions) {
      const held = session.agent === "claude" ? sessionSignInResend(session) : undefined;
      if (!held) continue;
      try {
        if ((await this.resendOne(session, held)) === "sent") dispatched += 1;
      } catch (error) {
        // Only the error's class: a provider message can quote the prompt.
        log.warn("sign-in.prompt-resend-failed", {
          error: formatLogError(error, { message: false }),
        });
      }
    }
    return dispatched;
  }

  /**
   * `progress.taken` turns true once the held record is taken: from then on
   * the prompt may reach the provider, and a failure is not retried.
   */
  private async resendOne(
    session: PersistedNativeAgentSession,
    held: PersistedNativeAgentSignInResend,
    progress: { taken: boolean } = { taken: false },
  ): Promise<ResendOutcome> {
    const environment = await this.host.storage.getEnvironment(session.environmentId);
    // Stopped: left for the next sign-in, or for the sweep when a draft
    // deferral recorded this one. The next dispatch clears it either way.
    if (environment?.status !== "running") return "stopped";
    const superseded = async (): Promise<ResendOutcome> => {
      await this.host.storage.takeNativeAgentSignInResend(session.key, held.requestId);
      return "superseded";
    };
    if (!this.heldIsCurrent(session, held) || session.pendingDispatch || session.pendingSteer) {
      return superseded();
    }
    const provider = await this.host.provider(sessionIdentity(session));
    const rows = await provider.messages(session.providerSessionId, {
      limit: REFUSAL_PROBE_MESSAGES,
    });
    const exchange = loginRefusalExchange(rows);
    if (!exchange) return superseded();
    const draftKey = sessionDraftKey(session);
    const signedInAt = held.signedInAt ?? new Date(this.host.now()).toISOString();
    if (this.draftHeld(draftKey, held.requestId)) {
      // Durable first, so a restart still knows this refusal's sign-in completed.
      const marked = await this.host.storage.markNativeAgentSignInResendSignedIn(
        session.key,
        held.requestId,
        signedInAt,
      );
      if (!marked) return "lost";
      this.defer(session.key, draftKey, held);
      return "deferred";
    }
    const taken = await this.host.storage.takeNativeAgentSignInResend(session.key, held.requestId);
    if (!taken) return "lost";
    progress.taken = true;
    // Taking the record and preparing the turn can both outlast a return to
    // the draft. Only restore a withdrawal made before the provider was called.
    let withdrawn = false;
    const stillEligible = () => {
      withdrawn = this.draftHeld(draftKey, taken.requestId);
      return !withdrawn;
    };
    if (stillEligible()) {
      await this.host.dispatch(this.resendInput(session, taken, exchange), stillEligible);
    }
    if (!withdrawn) return "sent";
    const restored = { ...taken, signedInAt: taken.signedInAt ?? signedInAt };
    if (await this.host.storage.recordNativeAgentSignInResend(session.key, restored)) {
      this.defer(session.key, draftKey, restored);
      return "deferred";
    }
    return "lost";
  }

  private defer(
    key: string,
    draftKey: string,
    held: Pick<PersistedNativeAgentSignInResend, "requestId">,
  ): void {
    // Clear released keys before adding another. Leave this one for the
    // next sweep even if focus left during the write that restored it.
    this.awaitingBlur.delete(key);
    this.resumeAfterDraftRelease();
    this.awaitingBlur.set(key, this.awaitingEntry(draftKey, held));
  }

  private resendInput(
    session: PersistedNativeAgentSession,
    taken: PersistedNativeAgentSignInResend,
    exchange: "interrupted" | "refused",
  ): DispatchNativeAgentPromptInput {
    // A turn that already did some of the work is continued, not repeated; its
    // attachments are in the conversation already.
    const continued = exchange === "interrupted";
    return {
      ...sessionIdentity(session),
      origin: session.origin,
      interactionPolicy: session.interactionPolicy,
      prompt: continued ? SIGN_IN_CONTINUE_PROMPT : taken.prompt,
      allowProviderCommands: false,
      requestId: signInResendRequestId(taken.requestId),
      signInResendOf: taken.requestId,
      requireProviderSessionId: taken.providerSessionId,
      ...(!continued && taken.attachments?.length ? { attachments: taken.attachments } : {}),
      ...(taken.model ? { model: taken.model } : {}),
      ...(taken.reasoningEffort ? { reasoningEffort: taken.reasoningEffort } : {}),
      ...(taken.mode ? { mode: taken.mode } : {}),
      ...continuedTurnFields(taken),
      ...(taken.fastMode === undefined ? {} : { fastMode: taken.fastMode }),
      ...(taken.subAgent ? { subAgent: taken.subAgent } : {}),
      ...(taken.includeLocalSettings === undefined
        ? {}
        : { includeLocalSettings: taken.includeLocalSettings }),
      ...(taken.promptSuggestions === undefined
        ? {}
        : { promptSuggestions: taken.promptSuggestions }),
    };
  }
}
