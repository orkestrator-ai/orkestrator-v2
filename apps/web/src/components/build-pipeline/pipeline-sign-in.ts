import {
  classifyProviderFailure,
  providerFailureReason,
} from "@orkestrator/protocol/provider-failures";
import { rowReportsProviderFailure } from "@orkestrator/protocol/native-terminal-rows";
import { findNativeAgentAdapter } from "@/components/native-agent/adapter";
import { isClaudeLoginRefusalNotice } from "@/lib/claude-auth";
import { openCodeCredentialFailureProvider } from "@/lib/opencode-auth";

export interface StepSignInNeed {
  text: string;
  failureAt?: string;
  rowId?: string;
  openCodeProviderId?: string;
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function string(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

const SESSION_FAILURE = /^The [\s\S]+? session failed(?: before this prompt was sent)?: ([\s\S]+)$/;
const SOURCE_CONTROL_ERROR =
  /^(?:(?:git|gh)(?:\s|:)|github\s+(?:api|request)|fatal:\s+authentication failed for|remote:)/i;
const BRIDGE_REJECTION = /^[\w-]+ rejected the prompt \(HTTP \d{3}\)/i;

function recordedSignInNeed(
  platform: string,
  error: string | undefined,
  failureAt: string | undefined,
  owned: boolean,
): StepSignInNeed | undefined {
  const message = error?.trim();
  if (!message) return undefined;
  const detail = SESSION_FAILURE.exec(message)?.[1]?.trim();
  const name = findNativeAgentAdapter(platform)?.label.split(" ")[0];
  // A provider name in a path or in somebody else's error gives it no authority.
  // Even a genuine session envelope may contain a bridge transport 401.
  const namesProvider = name && new RegExp(`^${name}\\b`, "i").test(message);
  const text = detail || (owned || namesProvider ? message : undefined);
  if (
    !text ||
    SOURCE_CONTROL_ERROR.test(text) ||
    BRIDGE_REJECTION.test(text) ||
    classifyProviderFailure({ text, allowAmbiguousAuthentication: false }).reason !==
      "authentication"
  ) {
    return undefined;
  }
  return { text, ...(failureAt ? { failureAt } : {}) };
}

/** Read failure evidence before the display projection drops status parts and metadata. */
export function stepSignInNeed(
  messages: readonly unknown[],
  platform: string,
  pipelineError?: string,
  failureAt?: string,
  ownedError = false,
): StepSignInNeed | undefined {
  const fallback = recordedSignInNeed(platform, pipelineError, failureAt, ownedError);
  let exchange: { at?: string } | undefined;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const row = record(messages[index]);
    if (!row) continue;
    const role = row.role;
    const rowId = string(row.id);
    const at = string(row.createdAt) ?? string(row.timestamp);
    const parts = Array.isArray(row.parts) ? row.parts.map(record) : [];
    const status = parts.findLast((part) => part?.type === "status" && part.severity === "error");
    const structured =
      providerFailureReason(record(status?.failure)?.reason) ??
      providerFailureReason(record(row.failure)?.reason);
    const content =
      string(row.content) || string(parts.find((part) => part?.type === "text")?.content) || "";
    const refusal =
      platform === "claude" &&
      role === "assistant" &&
      isClaudeLoginRefusalNotice({ role, content });
    if (
      role !== "user" &&
      (refusal || structured !== undefined || rowReportsProviderFailure(row))
    ) {
      // A prior failure followed by more conversation cannot substantiate a
      // legacy error with no time. A newly recorded refusal can have no row.
      if (exchange) {
        return fallback && Date.parse(failureAt ?? "") > Date.parse(exchange.at ?? "")
          ? fallback
          : undefined;
      }
      const text = string(status?.content) || content;
      const openCodeProviderId =
        platform === "opencode" && rowId
          ? openCodeCredentialFailureProvider({
              id: rowId,
              content: text,
              modelId: string(row.modelId),
            })
          : undefined;
      const classified = classifyProviderFailure({ reason: structured, text });
      if (
        classified.signal === "provider"
          ? classified.reason !== "authentication"
          : !refusal && !openCodeProviderId && classified.reason !== "authentication"
      )
        return undefined;
      return { text, failureAt: at, rowId, ...(openCodeProviderId ? { openCodeProviderId } : {}) };
    }
    if (
      !exchange &&
      (role === "user" ||
        (role === "assistant" &&
          (content.trim() ||
            parts.some((part) => part?.type === "text" && string(part.content)?.trim()))))
    ) {
      if (!fallback) return undefined;
      exchange = { at };
      if (failureAt && Date.parse(at ?? "") > Date.parse(failureAt)) return undefined;
    }
  }
  return fallback;
}
