import { useStore } from "zustand";
import { isAgentPlatform } from "@orkestrator/protocol/agent-platforms";
import { environmentStore } from "@/stores/environmentStore";
import { useScopesWithCommandFallback } from "@/lib/node-scope/providers";
/** Use the owning node's environment snapshot. Never infer sharing from a
 * signed-out bridge or from the settings window's machine selection. */
export function useContainerLoginScope(containerId: string | undefined, platform: string) {
  const { scope } = useScopesWithCommandFallback();
  return useStore(scope.store(environmentStore), (state) => {
    if (!containerId || !isAgentPlatform(platform)) return undefined;
    const env = state.environments.find((e) => e.containerId === containerId);
    if (!env) return undefined;
    return env.revokedInputProviders?.includes(platform) ? "isolated" : "shared";
  });
}
