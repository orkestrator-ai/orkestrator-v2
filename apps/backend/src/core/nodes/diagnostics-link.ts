import { createHash } from "node:crypto";

// Ephemeral proof of the same link that attached. A controller ID is public.
// The gateway only constructs this metadata on a durable-bearer single invoke,
// never from the JSON envelope, browser cookies, relay or workspace grants.
export const LINK_HEADER = "x-orkestrator-node-link";

export interface DiagnosticsLink {
  controllerId: string;
  digest: string;
  redactGateway: (text: string) => string;
}

export function diagnosticsLink(
  controllerId: string,
  proof: unknown,
  redactGateway: DiagnosticsLink["redactGateway"],
): DiagnosticsLink | undefined {
  if (typeof proof !== "string" || !/^orklink_[\w-]{43}$/.test(proof)) return;
  return { controllerId, digest: createHash("sha256").update(proof).digest("hex"), redactGateway };
}
