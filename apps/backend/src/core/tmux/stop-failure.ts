import type { FailureCause } from "@orkestrator/protocol/failure-reasons";
import {
  turnFailureCause,
  type ProviderFailureReason,
} from "@orkestrator/protocol/provider-failures";

/**
 * Claude Code's `StopFailure` error codes that settle the cause. The rest
 * (`invalid_request`, `max_output_tokens`, `unknown`, a newer code) leave it to
 * the error's text, as the Claude bridge does (`claude-api-errors.ts`).
 */
const CODE_REASONS: Readonly<Record<string, ProviderFailureReason>> = {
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
};

/**
 * Why a terminal turn failed, from the hook that reported it. The payload's
 * last message is the error Claude Code printed; only a code leaves this file.
 */
export function stopFailureCause(payload: unknown): FailureCause | undefined {
  if (!payload || typeof payload !== "object") return undefined;
  const { error, last_assistant_message: text } = payload as Record<string, unknown>;
  const reason =
    typeof error === "string" && Object.hasOwn(CODE_REASONS, error)
      ? CODE_REASONS[error]
      : undefined;
  const fromText = turnFailureCause({ text });
  // A spent plan allowance arrives as a rate limit; only its text tells them apart.
  if (reason === "rate-limit" && fromText === "usage-limit") return fromText;
  return turnFailureCause({ reason, text });
}
