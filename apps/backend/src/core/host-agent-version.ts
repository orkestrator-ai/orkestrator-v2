import type { AgentPlatform } from "@orkestrator/protocol/agent-platforms";
import { PINNED_TOOLCHAIN_VERSIONS } from "@orkestrator/toolchain/manifest";
import { APP_VERSION } from "./constants.js";

/**
 * The version of `agent` this backend runs on the host, as recorded beside a
 * saved model list. A list confirmed by another version is downloaded again
 * (`host-model-catalog/policy.ts`).
 *
 * Cursor has no pinned CLI: its SDK ships inside the app, so the app's version
 * stands for it. A CLI the backend found on PATH is not looked at; the list's
 * age covers an upgrade there.
 */
export function hostAgentVersion(agent: AgentPlatform): string {
  if (agent === "cursor") return `app-${APP_VERSION}`;
  return PINNED_TOOLCHAIN_VERSIONS[agent === "opencode" ? "opencode2" : agent];
}
