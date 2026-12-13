import type { AgentPlatform } from "@orkestrator/protocol/agent-platforms";
import type { AgentModel } from "@orkestrator/protocol/native-agent";
import type { NativeAgentRuntimeProvider } from "./agent-provider-contract.js";

/**
 * Persistent is opt-in per model. Resolve it after substituting the login's
 * effective model, without rewriting a saved preference for a different one.
 * An old or unavailable catalogue cannot establish support.
 */
export async function resolveLaunchEffort(
  agent: AgentPlatform,
  effort: string | undefined,
  model: string | undefined,
  readCatalog: () => Promise<readonly AgentModel[] | undefined>,
): Promise<string | undefined> {
  if (agent !== "codex" || effort !== "persistent") return effort;
  if (!model || model === "default") return undefined;
  const models = await readCatalog().catch(() => undefined);
  const selected = models?.find(
    (row) => row.platform === agent && (row.id === model || row.aliases?.includes(model)),
  );
  return selected?.reasoning?.some((option) => option.id === effort) ? effort : undefined;
}

/**
 * The catalogue a Persistent check may trust: the target login's own.
 *
 * The environment catalogue answers from the host login's cache until a
 * bridge reports, and a container signs in separately, so the host's rows can
 * offer Persistent a container's login does not. A provider that can read its
 * own login (`loginModelCatalog`) answers instead, deferring to the
 * environment catalogue only when its login is the host's. Providers without
 * that read (test doubles, runtimes with no per-model efforts) keep the
 * environment catalogue.
 */
export function loginScopedModelCatalog(
  provider: Pick<NativeAgentRuntimeProvider, "loginModelCatalog"> | undefined,
  environmentCatalog: () => Promise<readonly AgentModel[]>,
): () => Promise<readonly AgentModel[]> {
  return async () => {
    const own = provider?.loginModelCatalog ? await provider.loginModelCatalog() : undefined;
    return own ?? environmentCatalog();
  };
}
