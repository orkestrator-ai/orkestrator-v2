import { useStore } from "zustand";
import { isAgentPlatform } from "@orkestrator/protocol/agent-platforms";
import { configStore } from "@/stores/configStore";
import { environmentStore } from "@/stores/environmentStore";
import { useScopesWithCommandFallback } from "@/lib/node-scope/providers";
/** Use the owning node's environment snapshot. Never infer sharing from a
 * signed-out bridge or from the settings window's machine selection.
 *
 * Claude is isolated in every container when the owning machine does not
 * hand its Claude login to containers (`useHostClaudeCredentials` off), even
 * though no environment lists Claude as revoked: each container then signs in
 * from a terminal inside it. */
export function useContainerLoginScope(containerId: string | undefined, platform: string) {
  const { scope } = useScopesWithCommandFallback();
  const sharesClaude = useStore(
    scope.store(configStore),
    (state) => state.config.global.useHostClaudeCredentials !== false,
  );
  return useStore(scope.store(environmentStore), (state) => {
    if (!containerId || !isAgentPlatform(platform)) return undefined;
    const env = state.environments.find((e) => e.containerId === containerId);
    if (!env) return undefined;
    if (platform === "claude" && !sharesClaude) return "isolated";
    return env.revokedInputProviders?.includes(platform) ? "isolated" : "shared";
  });
}
