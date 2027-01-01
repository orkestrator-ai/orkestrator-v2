import { createHash } from "node:crypto";

import { hasErrorCode } from "@orkestrator/protocol/contract/ipc-error";

// Ephemeral proof of the same link that attached. A controller ID is public.
// The gateway only constructs this metadata on a durable-bearer single invoke,
// never from the JSON envelope, browser cookies, relay or workspace grants.
export const LINK_HEADER = "x-orkestrator-node-link";
/**
 * Sent with the proof on an attachment: this proof stays the same across the
 * command node's restarts. Command nodes before it could attach with a proof
 * that ended with their process, and the leaf kept that one for good.
 */
export const LINK_STABLE_HEADER = "x-orkestrator-node-link-stable";

export interface DiagnosticsLink {
  controllerId: string;
  digest: string;
  /** The command node says this proof outlives its process ({@link LINK_STABLE_HEADER}). */
  stable?: true;
  redactGateway: (text: string) => string;
}

/** What a leaf stores of a proof, and a command node signs when it attaches with one. */
export function linkProofDigest(proof: string): string {
  return createHash("sha256").update(proof).digest("hex");
}

export function diagnosticsLink(
  controllerId: string,
  proof: unknown,
  redactGateway: DiagnosticsLink["redactGateway"],
  stable?: unknown,
): DiagnosticsLink | undefined {
  if (typeof proof !== "string" || !/^orklink_[\w-]{43}$/.test(proof)) return;
  return {
    controllerId,
    digest: linkProofDigest(proof),
    ...(stable === "1" ? { stable: true as const } : {}),
    redactGateway,
  };
}

/** A leaf refused a read because its attachment is bound to another proof, or to none. */
export function isLinkRefusal(error: unknown): boolean {
  // Leaves from before the refusal codes (v2.43) say it only in these words.
  return hasErrorCode(
    error,
    "node-diagnostics-link",
    "Diagnostics require an attached command node.",
  );
}
