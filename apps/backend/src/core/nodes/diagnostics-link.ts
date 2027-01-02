import { createHash } from "node:crypto";

import type { NodeAttachments } from "@orkestrator/protocol/command-nodes";
import { nodeDiagnosticsSchema } from "@orkestrator/protocol/contract/domains/nodes";
import { assertNodeDiagnosticsBounds } from "@orkestrator/protocol/contract/domains/nodes/diagnostics-bounds";
import { hasErrorCode } from "@orkestrator/protocol/contract/ipc-error";
import { Schema } from "effect";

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

/**
 * A leaf that was also asked how it is set up answers that part to anyone with
 * its token, so there the refusal is in the answer: it withholds the logs.
 */
export function withholdsForLink(answer: unknown): boolean {
  const { withheld } = (answer ?? {}) as { withheld?: { reason?: unknown } | null };
  return withheld?.reason === "link";
}

/** Whether it left the protected parts out only because they were not asked for. */
export function leavesLinkUntested(answer: unknown): boolean {
  const { withheld } = (answer ?? {}) as { withheld?: { reason?: unknown } | null };
  return withheld?.reason === "not-asked";
}

/** Whether an answer to `get_node_diagnostics` is one Settings can show. */
export function readableDiagnostics(answer: unknown): boolean {
  try {
    assertNodeDiagnosticsBounds(Schema.decodeUnknownSync(nodeDiagnosticsSchema)(answer));
    return true;
  } catch {
    return false;
  }
}

/** `detach_controller` with `linkOnly`. */
export interface LinkRelease {
  controllerId: string;
  /** Of the caller's own proof. */
  linkDigest?: unknown;
  endTrustedKey: boolean;
  /** Nobody was asked: keep a proof that is marked as lasting. */
  unmarkedOnly?: boolean;
}

/** What a release did, or why it changed nothing. */
export interface LinkReleaseResult {
  next: NodeAttachments | null;
  keyTrusted: boolean;
  linkStable: boolean;
}

/**
 * The attachments with one controller's link proof and trusted key removed, so
 * that its next attachment binds the proof it brings. The controller stays
 * attached. This is the part of a detach that a repair needs, and it gives its
 * caller no more than detaching and attaching again does. `next` is null when
 * nothing changes: the caller's proof is the bound one already, the user has
 * not agreed to end a trusted key, or a repair without the user met a lasting
 * proof. Checked here, in the same write, because both may have changed since
 * the command node looked.
 */
export function releaseLink(current: NodeAttachments, release: LinkRelease): LinkReleaseResult {
  const kept = { next: null, keyTrusted: false, linkStable: false };
  const bound = current.controllers.find((entry) => entry.controllerId === release.controllerId);
  if (!bound?.linkDigest || bound.linkDigest === release.linkDigest) return kept;
  if (release.unmarkedOnly && bound.linkStable) return { ...kept, linkStable: true };
  if (bound.shellSignerDigest && !release.endTrustedKey) return { ...kept, keyTrusted: true };
  const { linkDigest: _digest, linkStable: _stable, shellSignerDigest: _signer, ...rest } = bound;
  return {
    next: {
      ...current,
      controllers: current.controllers.map((entry) => (entry === bound ? rest : entry)),
    },
    keyTrusted: false,
    linkStable: false,
  };
}
