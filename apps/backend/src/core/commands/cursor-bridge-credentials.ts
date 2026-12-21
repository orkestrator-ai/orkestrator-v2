import type { AppConfig } from "../models.js";
import type { CommandContext } from "./context.js";
import { cursorSdkStoredApiKey, syncContainerCursorSdkCredentials } from "../cursor-sdk-bridge.js";
import { syncContainerCursorApiKey } from "./files.js";
import { providerCredentialsAllowed } from "../portable-input-status.js";
import { cursorApiKeyFingerprint, resolveCursorApiKey } from "./validation.js";

export interface CursorBridgeCredentialDeps {
  syncApiKey: (containerId: string, apiKey: string | undefined) => Promise<void>;
  syncSdkCredentials: (containerId: string, apiKey: string | undefined) => Promise<void>;
  storedKey: (context: CommandContext) => Promise<string | undefined>;
}

const defaultDeps: CursorBridgeCredentialDeps = {
  syncApiKey: syncContainerCursorApiKey,
  syncSdkCredentials: (containerId, apiKey) =>
    syncContainerCursorSdkCredentials(containerId, apiKey),
  storedKey: cursorSdkStoredApiKey,
};

/**
 * Before a Cursor bridge starts in a container: write the machine's Cursor
 * credentials into it when the environment shares them, and remove them when
 * it does not. Skipping the write is not enough for a revoked container: the
 * files an earlier start delivered would stay and the next bridge would load
 * them. An environment this backend does not know receives nothing.
 *
 * Returns the credential fingerprint the bridge must have started with.
 */
export async function deliverContainerCursorCredentials(
  context: CommandContext,
  global: AppConfig["global"],
  containerId: string,
  operationId: string,
  deps: CursorBridgeCredentialDeps = defaultDeps,
): Promise<string> {
  const owner = (await context.storage.loadEnvironments()).find(
    (env) => env.containerId === operationId,
  );
  const shares =
    owner !== undefined &&
    providerCredentialsAllowed(context, global.enabledAgentPlatforms, owner, "cursor");
  const apiKey = shares ? resolveCursorApiKey(global).apiKey : undefined;
  const storedKey = shares ? await deps.storedKey(context) : undefined;
  await deps.syncApiKey(containerId, apiKey);
  await deps.syncSdkCredentials(containerId, storedKey);
  return `sdk:${cursorApiKeyFingerprint(apiKey ?? storedKey)}`;
}
