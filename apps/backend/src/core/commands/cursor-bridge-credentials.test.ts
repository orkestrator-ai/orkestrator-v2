import { describe, expect, test } from "bun:test";

import type { CommandContext } from "./context.js";
import type { AppConfig, Environment } from "../models.js";
import { deliverContainerCursorCredentials } from "./cursor-bridge-credentials.js";
import { cursorApiKeyFingerprint } from "./validation.js";

const CONTAINER = "0123456789abcdef0123456789abcdef";

function harness(environment: Partial<Environment> | undefined) {
  const calls: Array<{ kind: "api-key" | "sdk"; containerId: string; key: string | undefined }> =
    [];
  const context = {
    runtimeFlavor: "production",
    storage: {
      loadEnvironments: async () =>
        environment ? [{ id: "env-1", containerId: CONTAINER, ...environment }] : [],
    },
  } as unknown as CommandContext;
  const deps = {
    syncApiKey: async (containerId: string, key: string | undefined) => {
      calls.push({ kind: "api-key", containerId, key });
    },
    syncSdkCredentials: async (containerId: string, key: string | undefined) => {
      calls.push({ kind: "sdk", containerId, key });
    },
    storedKey: async () => "stored-sdk-key",
  };
  const global = {
    enabledAgentPlatforms: ["cursor"],
    cursorApiKey: "settings-key",
  } as unknown as AppConfig["global"];
  return {
    calls,
    deliver: (shortId = CONTAINER.slice(0, 12)) =>
      deliverContainerCursorCredentials(context, global, shortId, CONTAINER, deps),
  };
}

describe("deliverContainerCursorCredentials", () => {
  test("a sharing container receives both credentials", async () => {
    const { calls, deliver } = harness({ revokedInputProviders: [] });
    const fingerprint = await deliver();
    expect(calls).toEqual([
      { kind: "api-key", containerId: CONTAINER.slice(0, 12), key: "settings-key" },
      { kind: "sdk", containerId: CONTAINER.slice(0, 12), key: "stored-sdk-key" },
    ]);
    expect(fingerprint).toBe(`sdk:${cursorApiKeyFingerprint("settings-key")}`);
  });

  test("a revoked container has earlier deliveries removed", async () => {
    const { calls, deliver } = harness({ revokedInputProviders: ["cursor"] });
    const fingerprint = await deliver();
    // Passing undefined is each sync's removal path: the files go.
    expect(calls.map(({ kind, key }) => ({ kind, key }))).toEqual([
      { kind: "api-key", key: undefined },
      { kind: "sdk", key: undefined },
    ]);
    // A bridge that started with a key no longer matches and is replaced.
    expect(fingerprint).toBe(`sdk:${cursorApiKeyFingerprint(undefined)}`);
    expect(fingerprint).not.toBe(`sdk:${cursorApiKeyFingerprint("settings-key")}`);
  });

  test("a container this backend does not know receives nothing", async () => {
    const { calls, deliver } = harness(undefined);
    await deliver();
    expect(calls.every(({ key }) => key === undefined)).toBe(true);
    expect(calls).toHaveLength(2);
  });
});
