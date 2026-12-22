import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import type { AgentPlatform } from "@orkestrator/protocol/agent-platforms";
import type { CommandContext } from "./context.js";
import { containerBridgeOperationId } from "../containers/index.js";
import type { AppConfig, Environment } from "../models.js";
import { deliverContainerCursorCredentials } from "./cursor-bridge-credentials.js";
import { cursorApiKeyFingerprint } from "./validation.js";
import { StorageService, createProject } from "../storage/service.js";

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

  // The other cases hand in the settings and the environment. This one reads
  // both back from storage, which decides what each looks like in production:
  // Cursor is opt-in, and a revocation is a field of the environment record.
  test("a stored container environment gets the key while Cursor is enabled and shared", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "ork-cursor-delivery-"));
    const storage = new StorageService(path.join(root, "data"));
    try {
      await storage.init();
      const project = await storage.addProject(createProject("remote", path.join(root, "repo")));
      await storage.addEnvironment({
        id: "env-1",
        projectId: project.id,
        name: "Container",
        branch: "feature",
        containerId: CONTAINER,
        status: "running",
        prUrl: null,
        prState: null,
        hasMergeConflicts: null,
        createdAt: new Date(0).toISOString(),
        networkAccessMode: "restricted",
        order: 0,
        environmentType: "containerized",
      });
      const context = { runtimeFlavor: "production", storage } as unknown as CommandContext;
      const deliver = async () => {
        const keys: Array<string | undefined> = [];
        const sync = async (_containerId: string, key: string | undefined) => {
          keys.push(key);
        };
        const fingerprint = await deliverContainerCursorCredentials(
          context,
          (await storage.loadConfig()).global,
          CONTAINER.slice(0, 12),
          await containerBridgeOperationId(context, CONTAINER.slice(0, 12)),
          { syncApiKey: sync, syncSdkCredentials: sync, storedKey: async () => "stored-sdk-key" },
        );
        return { keys, fingerprint };
      };
      const enable = async (enabledAgentPlatforms: AgentPlatform[]) => {
        const config = await storage.loadConfig();
        await storage.saveConfig({
          ...config,
          global: { ...config.global, enabledAgentPlatforms, cursorApiKey: "settings-key" },
        });
      };
      const removed = {
        keys: [undefined, undefined],
        fingerprint: `sdk:${cursorApiKeyFingerprint(undefined)}`,
      };

      await enable(["claude"]);
      expect(await deliver()).toEqual(removed);

      await enable(["claude", "cursor"]);
      expect(await deliver()).toEqual({
        keys: ["settings-key", "stored-sdk-key"],
        fingerprint: `sdk:${cursorApiKeyFingerprint("settings-key")}`,
      });

      await storage.updateEnvironment("env-1", { revokedInputProviders: ["cursor"] });
      expect(await deliver()).toEqual(removed);
    } finally {
      storage.close();
      await rm(root, { recursive: true, force: true });
    }
  });
});
