import type { AgentPlatform } from "@orkestrator/protocol/agent-platforms";
import type { AgentModel } from "@orkestrator/protocol/native-agent";

/**
 * Persistent is opt-in per model. Resolve it after substituting the login's
 * effective model, without rewriting a saved preference for a different one.
 * An old or unavailable catalogue cannot establish support.
 */
export async function resolveLaunchEffort(
  agent: AgentPlatform,
  effort: string | undefined,
  model: string | undefined,
  readCatalog: () => Promise<readonly AgentModel[]>,
): Promise<string | undefined> {
  if (agent !== "codex" || effort !== "persistent") return effort;
  if (!model || model === "default") return undefined;
  const models = await readCatalog().catch(() => undefined);
  const selected = models?.find(
    (row) => row.platform === agent && (row.id === model || row.aliases?.includes(model)),
  );
  return selected?.reasoning?.some((option) => option.id === effort) ? effort : undefined;
}
