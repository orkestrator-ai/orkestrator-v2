import type { AgentPlatform } from "@orkestrator/protocol/agent-platforms";
import type { NativeAgentAuthStatus } from "@orkestrator/protocol/native-agent";

import { listAgentAccounts } from "./agent-accounts/accounts.js";
import { antigravityLoginStatus } from "./agent-accounts/index.js";
import { resolveManagedAcpBinary } from "./commands/agent-support.js";
import type { CommandContext } from "./commands/index.js";
import { peekLocalAgentBridge } from "./commands/servers.js";
import { HttpBridgeProvider } from "./http-bridge/index.js";
import { portableWorker } from "./portable-worker.js";

/**
 * One platform's sign-in state on this machine, with every source it is read
 * from: `get_agent_sign_in_status`, and the setup part of a machine's
 * diagnostics (`node-setup.ts`).
 */
export async function readHostSignInStatus(
  context: CommandContext,
  platform: AgentPlatform,
): Promise<NativeAgentAuthStatus> {
  const { readAgentSignInStatus } = await import("./agent-sign-in-status.js");
  return readAgentSignInStatus(platform, {
    listAccounts: () => listAgentAccounts(context),
    portable: portableWorker(),
    loginHost: context.runtime.accounts.hostLogins.loginHost,
    antigravityStatus: async () => {
      const executable = resolveManagedAcpBinary(context, "antigravity");
      if (executable && context.runtimeFlavor !== "agent-test") {
        const status = await antigravityLoginStatus(executable);
        if (status !== "unknown") return status;
      }
      const environments = await context.storage.loadEnvironments();
      const local = environments.filter((environment) => environment.environmentType === "local");
      const bridges = await Promise.all(
        local.map((environment) =>
          peekLocalAgentBridge(environment.id, context, "antigravity").catch(() => null),
        ),
      );
      const statuses = await Promise.all(
        bridges.flatMap((bridge) =>
          bridge
            ? [
                new HttpBridgeProvider(
                  {
                    agent: "antigravity",
                    baseUrl: `http://127.0.0.1:${bridge.port}`,
                    authToken: bridge.authToken,
                    placement: "host",
                    requestTimeoutMs: 2_000,
                  },
                  fetch,
                )
                  .authStatus()
                  .then(
                    ({ state }) => state,
                    () => "unknown" as const,
                  ),
              ]
            : [],
        ),
      );
      if (statuses.includes("needs-auth")) return "needs-auth";
      return statuses.includes("signed-in") ? "signed-in" : "unknown";
    },
    cursorStatus: async () => {
      const { cursorSdkAuthStatus } = await import("./cursor-sdk-bridge.js");
      const config = await context.storage.loadConfig();
      // The stored key only says which credential is in play; never returned.
      return cursorSdkAuthStatus(context, config.global.cursorApiKey);
    },
  });
}
