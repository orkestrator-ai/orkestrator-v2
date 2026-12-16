import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { createDefaultAppConfig } from "@orkestrator/protocol/app-config-defaults";

/**
 * Seed an old opt-out to check compatibility with existing profiles.
 * The file is the backend's own default config (what it uses when no file
 * exists) with only that setting changed. A partial file is not equivalent:
 * the backend reads an existing file as stored, without filling defaults in,
 * and the renderer's `get_config` decoder then rejects it for every missing
 * required key (`version`, `global.containerResources`, …), leaving a window
 * with no settings and no terminal.
 */
export async function seedLegacyTransportOptOut(dataDir: string): Promise<void> {
  const config = createDefaultAppConfig();
  await mkdir(dataDir, { recursive: true });
  await writeFile(
    path.join(dataDir, "config.json"),
    JSON.stringify({
      ...config,
      global: { ...config.global, localWindowGatewayTransport: false },
    }),
  );
}
