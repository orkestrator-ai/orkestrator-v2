import type { CommandContext } from "../commands/index.js";
import { resolveActiveAgentAccount } from "../agent-accounts/index.js";
import { providerCredentialsAllowed } from "../portable-input-status.js";

/** Shared logins are renewed by the machine that owns the environment. */
const HOST_RENEWAL_GUIDANCE = {
  codex: "Sign in to Codex on this machine to update its shared login.",
  codexAccount: "Sign in to the active Codex account on this machine to update its shared login.",
  grok: "Sign in to Grok on this machine to update its shared login.",
} as const;

/**
 * The guidance for a lapsed login in this environment's container, or
 * undefined when the bridge's own message stands: a local environment, a
 * provider other than Codex or Grok, or one whose credentials are not imported.
 */
export async function containerSignInGuidance(
  context: CommandContext,
  environmentId: string,
  agent: string,
): Promise<string | undefined> {
  if (agent !== "codex" && agent !== "grok") return undefined;
  const environment = await context.storage.getEnvironment(environmentId);
  if (environment?.environmentType !== "containerized" || !environment.containerId) {
    return undefined;
  }
  const { global } = await context.storage.loadConfig();
  if (!providerCredentialsAllowed(context, global.enabledAgentPlatforms, environment, agent)) {
    return undefined;
  }
  if (agent === "grok") return HOST_RENEWAL_GUIDANCE.grok;
  const active = await resolveActiveAgentAccount(context, "codex");
  return active.home ? HOST_RENEWAL_GUIDANCE.codexAccount : HOST_RENEWAL_GUIDANCE.codex;
}
