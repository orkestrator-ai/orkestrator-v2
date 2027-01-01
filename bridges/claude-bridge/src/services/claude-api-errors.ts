import type { SDKAssistantMessageError } from "@anthropic-ai/claude-agent-sdk";
import type { ProviderFailureReason } from "@orkestrator/protocol/provider-failures";
import { redactSecrets } from "@orkestrator/protocol/secret-redaction";

/** Longest API error text a failed turn reports. */
const MAX_API_ERROR_TEXT_CHARS = 500;

/**
 * What a turn that ended on an API error says about the bridge.
 *
 * When a model request fails, Claude Code answers the turn with a synthetic
 * assistant message carrying one of these codes ("Failed to authenticate. API
 * Error: 403 …", "API Error: 500 …") and then an error result. Some codes are
 * the account's or the service's state: a login that expired or an edge that
 * refused the connection, a plan on hold, an overloaded or failing API. The
 * session reports the error text and the user acts on it; nothing in the bridge
 * went wrong, so the turn logs it as a warning under its own event and
 * `query.failed` stays a signal of something actually broken.
 *
 * The rest describe the request this bridge built (an invalid request, an
 * unknown model, an output budget) or say nothing (`unknown`), and stay errors.
 *
 * A `Record` over the SDK's own union, so an SDK bump that adds a code fails
 * the typecheck until someone decides which it is.
 */
const CLAUDE_API_ERROR_FATES: Readonly<
  Record<SDKAssistantMessageError, "provider-state" | "failure">
> = {
  authentication_failed: "provider-state",
  oauth_org_not_allowed: "provider-state",
  account_on_hold: "provider-state",
  verification_required: "provider-state",
  billing_error: "provider-state",
  rate_limit: "provider-state",
  overloaded: "provider-state",
  server_error: "provider-state",
  cloud_credential_error: "provider-state",
  invalid_request: "failure",
  model_not_found: "failure",
  max_output_tokens: "failure",
  unknown: "failure",
};

/** The SDK's API error code, or undefined for anything it does not name. */
export function claudeApiErrorCode(value: unknown): SDKAssistantMessageError | undefined {
  return typeof value === "string" && Object.hasOwn(CLAUDE_API_ERROR_FATES, value)
    ? (value as SDKAssistantMessageError)
    : undefined;
}

/**
 * The code a failed turn's API error names when it is the account's or the
 * service's state rather than a bridge failure, else undefined.
 *
 * Read only from the SDK's structured code. `api_error_status` alone is not
 * enough: a 4xx can be a request this bridge built wrongly, and the status of
 * one that is not carries no code to tell them apart.
 */
export function providerStateApiError(
  code: SDKAssistantMessageError | undefined,
): SDKAssistantMessageError | undefined {
  return code && CLAUDE_API_ERROR_FATES[code] === "provider-state" ? code : undefined;
}

/**
 * The provider-neutral reason for each SDK API error code
 * (`@orkestrator/protocol/provider-failures`), or `null` where the code does
 * not settle it and the error text should decide: an invalid request may be a
 * prompt that no longer fits the context window, and `unknown` says nothing.
 * A `Record` over the SDK's union, like the fates above.
 */
const CLAUDE_API_ERROR_REASONS: Readonly<
  Record<SDKAssistantMessageError, ProviderFailureReason | null>
> = {
  authentication_failed: "authentication",
  oauth_org_not_allowed: "authentication",
  verification_required: "authentication",
  cloud_credential_error: "authentication",
  account_on_hold: "billing",
  billing_error: "billing",
  rate_limit: "rate-limit",
  overloaded: "provider-unavailable",
  server_error: "provider-unavailable",
  model_not_found: "model-unavailable",
  invalid_request: null,
  max_output_tokens: null,
  unknown: null,
};

/**
 * The reason a failed turn reports. A rejected `rate_limit_event` is the
 * plan allowance running out, whatever API code the reply carried.
 */
export function claudeFailureReason(
  code: SDKAssistantMessageError | undefined,
  rateLimitRejected: boolean,
): ProviderFailureReason | undefined {
  if (rateLimitRejected) return "usage-limit";
  return (code && CLAUDE_API_ERROR_REASONS[code]) ?? undefined;
}

/**
 * What the synthetic reply of a failed model request says ("API Error: 529
 * Overloaded"), as one scrubbed line. Call it only for a reply that carries an
 * error code: any other text is the model's own.
 */
export function claudeApiErrorText(content: unknown): string | undefined {
  if (!Array.isArray(content)) return undefined;
  const text = content
    .flatMap((block: { type?: unknown; text?: unknown } | null) =>
      block?.type === "text" && typeof block.text === "string" ? [block.text] : [],
    )
    .join(" ");
  const line = redactSecrets(text).replace(/\s+/g, " ").trim();
  return line ? line.slice(0, MAX_API_ERROR_TEXT_CHARS) : undefined;
}
