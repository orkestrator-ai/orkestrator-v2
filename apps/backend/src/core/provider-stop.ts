/**
 * Why a provider stopped a workflow's session, in plain words.
 *
 * A bridge often has only a fixed sentence for the failed turn ("Claude ended
 * the turn on an API error.") beside a structured reason. The words here come
 * from that reason, so a build, its notice and `get_build_pipeline` name the
 * cause. Only a cause nobody named keeps the provider's own message, scrubbed
 * of anything shaped like a credential and cut to one short paragraph.
 *
 * The words classify back to their cause by text (`turnFailureCause`): the
 * unread mark, the sign-in card and a review panel read a stored error that way.
 */
import { AGENT_PLATFORM_LABELS, type AgentPlatform } from "@orkestrator/protocol/agent-platforms";
import type { FailureCause } from "@orkestrator/protocol/failure-reasons";
import { turnFailureCause } from "@orkestrator/protocol/provider-failures";
import { redactBridgeOutput } from "./bridge-output-redaction.js";

/** Longest provider message a workflow's error quotes. */
const MAX_PROVIDER_MESSAGE_CHARS = 400;

/** Precedes the provider's own message after words that already name the cause. */
const PROVIDER_MESSAGE_MARK = " Its message: ";

/** The bridge's fixed sentence, which says nothing beyond "it failed". */
const FIXED_BRIDGE_SENTENCE = /^Claude ended the turn on an API error(?:\.$|: )/;

export interface ProviderStop {
  /** Undefined: nobody named it. */
  cause?: FailureCause;
  agent: AgentPlatform;
  /** How long the provider asked callers to wait. */
  retryAfterMs?: number;
}

/** A workflow step its provider stopped, with the cause it can act on. */
export class ProviderStopError extends Error {
  constructor(
    message: string,
    readonly stop: ProviderStop,
  ) {
    super(message);
    this.name = "ProviderStopError";
  }
}

/** The provider as a reader knows its account: "Claude", not "Claude Code". */
export function providerAccountLabel(agent: string): string {
  if (agent === "claude") return "Claude";
  return AGENT_PLATFORM_LABELS[agent as AgentPlatform] ?? "provider";
}

/** The provider's own message: scrubbed first, then cut, so no token is left half shown. */
export function shortProviderMessage(detail: string | undefined): string | undefined {
  const text = redactBridgeOutput(detail ?? "")
    .replace(FIXED_BRIDGE_SENTENCE, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!text) return undefined;
  return text.length > MAX_PROVIDER_MESSAGE_CHARS
    ? `${text.slice(0, MAX_PROVIDER_MESSAGE_CHARS - 1).trimEnd()}…`
    : text;
}

function causeWords(cause: FailureCause, provider: string): string | undefined {
  switch (cause) {
    case "authentication":
      return `the ${provider} account is signed out.`;
    case "usage-limit":
      return `the ${provider} account reached its usage limit.`;
    case "rate-limit":
      return `${provider} is rate limited: the account sent too many requests.`;
    case "billing":
      return `the ${provider} account has a billing problem.`;
    case "model-unavailable":
      return `the chosen model is not available to the ${provider} account.`;
    case "context-exhausted":
      return "context limit reached: the conversation no longer fits the model.";
    case "provider-unavailable":
      return `${provider} is overloaded or unavailable.`;
    case "network-problem":
      return `network error: ${provider} could not be reached.`;
    default:
      return undefined;
  }
}

export interface ProviderStopInput {
  /** The failed session, e.g. "fix session". */
  subject: string;
  agent: string;
  /** The bridge's structured reason and kind, when it gave them. */
  failureReason?: unknown;
  failureKind?: unknown;
  error?: string;
  retryAfterMs?: number;
}

/** The cause and the sentence for one failed session. */
export function describeProviderStop(input: ProviderStopInput): {
  message: string;
  stop: ProviderStop;
} {
  const cause = turnFailureCause({
    reason: input.failureReason,
    failureKind: input.failureKind,
    text: input.error,
    // A bare 401 may come from a tool the turn used, not from the provider.
    allowAmbiguousAuthentication: false,
  });
  const detail = shortProviderMessage(input.error);
  const words = cause && causeWords(cause, providerAccountLabel(input.agent));
  const reason = words
    ? `: ${words}${detail ? `${PROVIDER_MESSAGE_MARK}${/[.!?…]$/.test(detail) ? detail : `${detail}.`}` : ""}`
    : detail
      ? `: ${detail}`
      : input.error?.trim()
        ? ": the provider gave no reason."
        : "";
  return {
    message: `The ${input.subject} failed${reason}`,
    stop: {
      ...(cause ? { cause } : {}),
      agent: input.agent as AgentPlatform,
      ...(input.retryAfterMs !== undefined ? { retryAfterMs: input.retryAfterMs } : {}),
    },
  };
}

export function providerStopError(input: ProviderStopInput): ProviderStopError {
  const { message, stop } = describeProviderStop(input);
  return new ProviderStopError(message, stop);
}

const SESSION_FAILURE = /^The [\s\S]+? session failed(?: before this prompt was sent)?: ([\s\S]+)$/;
const SOURCE_CONTROL_ERROR =
  /^(?:(?:git|gh)(?:\s|:)|github\s+(?:api|request)|fatal:\s+authentication failed for|remote:)/i;
/** Orkestrator's own bridge refused the call, which is no provider's answer. */
const BRIDGE_REJECTION = /^[\w-]+ rejected the prompt \(HTTP \d{3}\)/i;

/**
 * The cause a stored session error names, or undefined when the error is not a
 * session's: any other error is Orkestrator's, git's or GitHub's, whose text
 * says nothing about an agent.
 */
export function sessionFailureCause(error: string | undefined): FailureCause | undefined {
  const full = SESSION_FAILURE.exec(error?.trim() ?? "")?.[1]?.trim();
  if (!full || SOURCE_CONTROL_ERROR.test(full) || BRIDGE_REJECTION.test(full)) return undefined;
  // Words of our own already name the cause; the quoted message may mention another.
  const text = full.split(PROVIDER_MESSAGE_MARK)[0]!;
  return turnFailureCause({ text, allowAmbiguousAuthentication: false });
}
