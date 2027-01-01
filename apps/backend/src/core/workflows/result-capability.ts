/**
 * The written form of a workflow-result credential. `WorkflowResultService`
 * signs it and checks the signature; this is only how the parts are laid out.
 */
import { timingSafeEqual } from "node:crypto";
import type { WorkflowResultCallerScope } from "./result-service.js";
import { isResultSessionId } from "./result-session.js";

/** Separates a session's signature from the same attempt's unbound one. */
export function sessionDomain(sessionId: string | undefined): string {
  return sessionId === undefined ? "" : `session\0${sessionId}\0`;
}

/** `<keys>.<environment>.<project>[.<session>].<signature>`. */
export function joinCapability(
  subject: string,
  scope: WorkflowResultCallerScope,
  sessionId: string | undefined,
  signature: string,
): string {
  if (sessionId !== undefined && !isResultSessionId(sessionId))
    throw new Error("A result credential cannot be signed for this session id");
  return [
    subject,
    Buffer.from(scope.environmentId, "utf8").toString("base64url"),
    Buffer.from(scope.projectId, "utf8").toString("base64url"),
    ...(sessionId !== undefined ? [sessionId] : []),
    signature,
  ].join(".");
}

/** The well-formed parts of a credential; nothing in them is trusted before its signature is. */
export function splitCapability(token: string): {
  subject: string;
  scope: WorkflowResultCallerScope;
  sessionId?: string;
  signature: string;
} | null {
  if (token.length > 2_048) return null;
  const parts = token.split(".");
  if (parts.length !== 4 && parts.length !== 5) return null;
  const [subject, encodedEnvironmentId, encodedProjectId] = parts as [string, string, string];
  const sessionId = parts.length === 5 ? parts[3]! : undefined;
  const signature = parts.at(-1)!;
  if (
    !subject ||
    !/^[A-Za-z0-9_-]{1,684}$/.test(encodedEnvironmentId) ||
    !/^[A-Za-z0-9_-]{1,684}$/.test(encodedProjectId) ||
    (sessionId !== undefined && !isResultSessionId(sessionId)) ||
    !/^[A-Za-z0-9_-]{43}$/.test(signature)
  )
    return null;
  const environmentId = decodeCapabilityScope(encodedEnvironmentId);
  const projectId = decodeCapabilityScope(encodedProjectId);
  if (!environmentId || !projectId) return null;
  return {
    subject,
    scope: { environmentId, projectId },
    ...(sessionId !== undefined ? { sessionId } : {}),
    signature,
  };
}

export function sameSignature(actual: string, expected: string): boolean {
  const actualBytes = Buffer.from(actual);
  const expectedBytes = Buffer.from(expected);
  return actualBytes.length === expectedBytes.length && timingSafeEqual(actualBytes, expectedBytes);
}

function decodeCapabilityScope(encoded: string): string | null {
  try {
    const decoded = Buffer.from(encoded, "base64url").toString("utf8");
    if (!decoded || Buffer.from(decoded, "utf8").toString("base64url") !== encoded) return null;
    return decoded;
  } catch {
    return null;
  }
}
