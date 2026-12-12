import type { NativeAgentSessionProjection } from "@orkestrator/protocol/native-agent";

/**
 * The projection a status-only reader asked for (`omitMessages`): every
 * control field, no transcript. The agent-information panel reads it on open
 * for the provider's usage while the mounted tab already holds the messages
 * (network-bytes 1012). The cached projection is left untouched; this is a
 * shallow copy for the response only.
 */
export function projectionWithoutMessages<T extends NativeAgentSessionProjection | null>(
  projection: T,
): T {
  if (!projection) return projection;
  const lean: Record<string, unknown> = { ...projection, messages: [] };
  delete lean.terminalMessages;
  delete lean.turnBoundaries;
  delete lean.messageWindow;
  return lean as T;
}

/** Validates the optional `omitMessages` argument. */
export function readOmitMessages(value: unknown): boolean {
  if (value === undefined) return false;
  if (typeof value !== "boolean") throw new Error("omitMessages must be a boolean");
  return value;
}
