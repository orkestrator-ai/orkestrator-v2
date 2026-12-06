import { classifyProviderFailure } from "@orkestrator/protocol/provider-failures";
import { findNativeAgentAdapter } from "@/components/native-agent/adapter";
import type { NativeMessage } from "@/lib/chat/native-message-types";
import { isClaudeLoginRefusalNotice } from "@/lib/claude-auth";
import { openCodeCredentialFailureProvider } from "@/lib/opencode-auth";
import { isProviderFailureRow, messageReportsProviderFailure } from "@/lib/provider-failure";

/** Why a pipeline step needs its provider signed in again. */
export interface StepSignInNeed {
  /** The provider's own words, shown under the card's details. */
  text: string;
  /** When the refusal happened, when a transcript row says. */
  failureAt?: string;
  /** OpenCode only: the model provider whose credential was refused. */
  openCodeProviderId?: string;
}

/** The provider's failure on a row that reports one: its words and any structured reason. */
function failureOf(message: NativeMessage): { text: string; reason?: string } {
  if (isProviderFailureRow(message)) {
    return { text: message.content, reason: message.failure?.reason };
  }
  const status = message.parts?.findLast(
    (part) => part.type === "status" && part.severity === "error",
  );
  return {
    text: status?.content || message.content,
    reason:
      (status && "failure" in status ? status.failure?.reason : undefined) ??
      message.failure?.reason,
  };
}

/**
 * The provider's own words in a step failure the pipeline recorded: the
 * backend writes `The <step> session failed: <provider error>` (and `… failed
 * before this prompt was sent: …` for a refused dispatch).
 */
const SESSION_FAILURE =
  /^The [\w .-]{1,60} session failed(?: before this prompt was sent)?: ([\s\S]+)$/;

/**
 * Whether a failed step's provider refused its login, and with what words.
 *
 * Read from the transcript first: Claude answers a turn it cannot run with a
 * fixed reply, and OpenCode and the backend's terminal rows leave a failure
 * row whose reason classifies as `authentication`. A failure row for any
 * other reason settles it as not a sign-in.
 *
 * Otherwise the pipeline's own error decides. The step transcript leaves out
 * Codex's and Pi's error status lines, and a prompt the bridge refused before
 * any turn ran has no row at all, so for those this is the only evidence.
 * Pass it only for the session the failed pipeline is on. Only the provider's
 * part of a session failure, or an error that names the provider, counts, so
 * a Git or GitHub 401 is never offered a provider sign-in.
 */
export function stepSignInNeed(
  messages: readonly NativeMessage[],
  platform: string,
  pipelineError?: string,
): StepSignInNeed | undefined {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]!;
    if (message.role === "user") break;
    if (platform === "claude" && isClaudeLoginRefusalNotice(message)) {
      return { text: message.content, failureAt: message.createdAt };
    }
    if (messageReportsProviderFailure(message)) {
      const { text, reason: structured } = failureOf(message);
      const openCodeProviderId =
        platform === "opencode" ? openCodeCredentialFailureProvider(message) : undefined;
      const reason = openCodeProviderId
        ? "authentication"
        : classifyProviderFailure({ reason: structured, text }).reason;
      if (reason !== "authentication") return undefined;
      return {
        text,
        failureAt: message.createdAt,
        ...(openCodeProviderId ? { openCodeProviderId } : {}),
      };
    }
    // An ordinary reply: what failed the step is in the pipeline's error.
    if (message.role === "assistant") break;
  }
  const error = pipelineError?.trim();
  if (!error) return undefined;
  const detail = SESSION_FAILURE.exec(error)?.[1]?.trim();
  // "Grok" for Grok Build, "Cursor" for Cursor Agent: the name errors use.
  const name = findNativeAgentAdapter(platform)?.label.split(" ")[0]?.toLowerCase();
  const text = detail || (name && error.toLowerCase().includes(name) ? error : undefined);
  if (!text) return undefined;
  return classifyProviderFailure({ text }).reason === "authentication" ? { text } : undefined;
}
