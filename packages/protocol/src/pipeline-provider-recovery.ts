/**
 * What a build does about a step its provider stopped for a reason that can
 * pass: an account that is signed out, an overloaded service, a lost network
 * (`docs/architecture/agent-accounts.md`, "Steps that go on by themselves").
 *
 * The record belongs to one step of one round. Its counts bound how often that
 * step goes on by itself, whether it continues its own session or opens a new
 * one, and its `pending` part is what the step waits for now.
 */
import { AGENT_PLATFORMS, type AgentPlatform } from "./agent-platforms.js";
import type { ResumableBuildPhase } from "./build-pipeline.js";
import type { FailureCause } from "./failure-reasons.js";

/** Causes that pass by themselves, so the same step may be tried again. */
export const PASSING_PROVIDER_CAUSES = [
  "provider-unavailable",
  "network-problem",
  "rate-limit",
] as const satisfies readonly FailureCause[];

export type PassingProviderCause = (typeof PASSING_PROVIDER_CAUSES)[number];

export function isPassingProviderCause(value: unknown): value is PassingProviderCause {
  return (PASSING_PROVIDER_CAUSES as readonly unknown[]).includes(value);
}

export interface PipelineProviderStop {
  /**
   * `retry`: the step is active and is tried again at `retryAt`. `account`: the
   * build is failed and goes on once its machine has a usable account.
   * `continue`: that time has come, and the next pass checks the session and
   * goes on.
   */
  state: "retry" | "account" | "continue";
  cause: PassingProviderCause | "authentication";
  agent: AgentPlatform;
  /** The session to go on in. Absent: the step starts again, as Retry does. */
  sessionId?: string;
  since: string;
  retryAt?: string;
  /** Digest of the login the step was refused on. It goes on with another one only. */
  loginKey?: string;
}

export interface PipelineProviderRecovery {
  phase: ResumableBuildPhase;
  iteration: number;
  /** Times this step was tried again after an error that passes. */
  retries?: number;
  /** Times this step went on after its machine got a usable account. */
  accountContinuations?: number;
  /** When it last went on after an account change. */
  continuedAt?: string;
  pending?: PipelineProviderStop;
}

const STATES: ReadonlySet<unknown> = new Set(["retry", "account", "continue"]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

const isDate = (value: unknown): boolean =>
  typeof value === "string" && value.length <= 64 && Number.isFinite(Date.parse(value));
const isCount = (value: unknown): boolean =>
  value === undefined || (Number.isSafeInteger(value) && (value as number) >= 0);
const isOptionalText = (value: unknown): boolean =>
  value === undefined || (typeof value === "string" && value.length > 0 && value.length <= 512);

function isProviderStop(value: unknown): value is PipelineProviderStop {
  return (
    isRecord(value) &&
    STATES.has(value.state) &&
    (value.cause === "authentication" || isPassingProviderCause(value.cause)) &&
    (AGENT_PLATFORMS as readonly unknown[]).includes(value.agent) &&
    isOptionalText(value.sessionId) &&
    isDate(value.since) &&
    (value.state === "retry" ? isDate(value.retryAt) : true) &&
    (value.retryAt === undefined || isDate(value.retryAt)) &&
    isOptionalText(value.loginKey)
  );
}

/** `isPhase` is the pipeline's own list of phases a step can be resumed in. */
export function isPipelineProviderRecovery(
  value: unknown,
  isPhase: (phase: unknown) => boolean,
): value is PipelineProviderRecovery {
  return (
    isRecord(value) &&
    isPhase(value.phase) &&
    Number.isSafeInteger(value.iteration) &&
    (value.iteration as number) >= 0 &&
    isCount(value.retries) &&
    isCount(value.accountContinuations) &&
    (value.continuedAt === undefined || isDate(value.continuedAt)) &&
    (value.pending === undefined || isProviderStop(value.pending))
  );
}

/** What a failed build waits for, when it goes on by itself once an account works. */
export function pipelineAccountWait(
  pipeline: { phase?: unknown; providerRecovery?: unknown } | null | undefined,
): PipelineProviderStop | undefined {
  if (pipeline?.phase !== "failed" || !isRecord(pipeline.providerRecovery)) return undefined;
  const { pending } = pipeline.providerRecovery;
  return isProviderStop(pending) && pending.state === "account" ? pending : undefined;
}
