import { describe, expect, test } from "bun:test";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { decodeCommandResult } from "@orkestrator/protocol/contract/command";
import { getConfigCommand } from "@orkestrator/protocol/contract/domains/config";

import { BackendRuntime } from "../backend-runtime.js";
import { createCommandRegistry } from "../commands/registry.js";
import { parseConfigUnsetKeys } from "../commands/registry-projects.js";
import type { CommandContext } from "../commands/context.js";
import { defaultConfig } from "./shared-config.js";
import { addressFindingsPreExistingFailurePolicy } from "@orkestrator/protocol/address-findings-pre-existing";
import { StorageService } from "./service.js";

async function withStorage(run: (storage: StorageService) => Promise<void>): Promise<void> {
  const dataDir = await fs.mkdtemp(path.join(tmpdir(), "ork-config-patch-"));
  try {
    const storage = new StorageService(dataDir);
    await storage.init();
    await run(storage);
  } finally {
    await fs.rm(dataDir, { recursive: true, force: true });
  }
}

describe("patching the global config", () => {
  test("changes only the supplied keys and keeps another client's concurrent edit", async () => {
    await withStorage(async (storage) => {
      // Two clients loaded the same config; each changes one different field.
      await Promise.all([
        storage.patchGlobalConfig({ terminalScrollback: 4321 }),
        storage.patchGlobalConfig({ allowedDomains: ["one.test"] }),
      ]);
      const stored = (await storage.loadOwnConfig()).global;
      expect(stored.terminalScrollback).toBe(4321);
      expect(stored.allowedDomains).toEqual(["one.test"]);
    });
  });

  test("runs the whole-object validation on the merged result", async () => {
    await withStorage(async (storage) => {
      await expect(storage.patchGlobalConfig({ enabledAgentPlatforms: [] })).rejects.toThrow(
        "Select at least one agent platform",
      );
      await expect(
        storage.patchGlobalConfig({ sshAgentSocketPath: "relative/socket" }),
      ).rejects.toThrow();
      // Disabling the default agent's platform moves the default, as a full save does.
      await storage.patchGlobalConfig({ agentSettings: { defaultAgent: "codex" } });
      const updated = await storage.patchGlobalConfig({ enabledAgentPlatforms: ["claude"] });
      expect(updated.global.agentSettings?.defaultAgent).toBe("claude");
    });
  });

  test("unset removes a key, and credentials are never cleared or set by a patch", async () => {
    await withStorage(async (storage) => {
      await storage.setGitHubToken("ghp_secret");
      await storage.patchGlobalConfig({ reviewInstruction: "Look closely" });
      expect((await storage.loadOwnConfig()).global.reviewInstruction).toBe("Look closely");
      await storage.patchGlobalConfig(
        {},
        { unset: ["reviewInstruction", "githubToken"], preserveCredentials: true },
      );
      const stored = (await storage.loadOwnConfig()).global;
      expect(stored.reviewInstruction).toBeUndefined();
      expect(stored.githubToken).toBe("ghp_secret");
    });
  });

  test("an inherited key in a patch is stored as this node's own value", async () => {
    await withStorage(async (storage) => {
      storage.inheritedGlobalSettings = () => ({ terminalScrollback: 9000 });
      await storage.patchGlobalConfig({ terminalScrollback: 9000, debugLogging: true });
      const own = (await storage.loadOwnConfig()).global;
      expect(own.terminalScrollback).toBe(9000);
      expect(own.debugLogging).toBe(true);
    });
  });

  test("the command strips renderer credentials and validates its arguments", async () => {
    await withStorage(async (storage) => {
      await storage.setGitHubToken("ghp_keep");
      const patch = createCommandRegistry().get("patch_global_config")!;
      const runtime = new BackendRuntime({ emit: () => undefined });
      const context = { storage, runtime } as CommandContext;
      try {
        const result = (await patch(
          { patch: { githubToken: "ghp_forged", codexMaxConcurrentThreads: 3 } },
          context,
        )) as { global: Record<string, unknown> };
        expect(result.global.githubToken).toBeUndefined();
        await expect(patch({ patch: {}, unset: "reviewInstruction" }, context)).rejects.toThrow(
          "unset",
        );
        // An unknown key is dropped (7005, tolerant arguments): the same patch as without it.
        await expect(patch({ patch: {}, extra: true }, context)).resolves.toEqual(
          await patch({ patch: {} }, context),
        );
      } finally {
        runtime.shutdown();
      }
      const stored = (await storage.loadOwnConfig()).global;
      expect(stored.githubToken).toBe("ghp_keep");
      expect(stored.codexMaxConcurrentThreads).toBe(3);
    });
  });

  test("rejects a malformed repair setting before writing any part of the patch", async () => {
    await withStorage(async (storage) => {
      const registry = createCommandRegistry();
      const runtime = new BackendRuntime({ emit: () => undefined });
      const context = { storage, runtime } as CommandContext;
      try {
        const before = await storage.loadOwnConfig();
        await expect(
          registry.get("patch_global_config")!(
            { patch: { addressFindingsRepairsPreExisting: "true", terminalScrollback: 4_321 } },
            context,
          ),
        ).rejects.toThrow("Expected addressFindingsRepairsPreExisting to be a boolean");
        expect(await storage.loadOwnConfig()).toEqual(before);
      } finally {
        runtime.shutdown();
      }
    });
  });

  test("legacy unset opts out and Reset to default removes that override", async () => {
    await withStorage(async (storage) => {
      const registry = createCommandRegistry();
      const runtime = new BackendRuntime({ emit: () => undefined });
      const context = { storage, runtime } as CommandContext;
      const key = "addressFindingsRepairsPreExisting";
      try {
        await registry.get("patch_global_config")!({ patch: {}, unset: [key] }, context);
        expect(await registry.get("get_config")!({}, context)).toMatchObject({
          global: { [key]: false },
        });
        expect(addressFindingsPreExistingFailurePolicy((await storage.loadConfig()).global)).toBe(
          "excuse",
        );
        expect((await storage.globalSettingSources()).storedKeys).toContain(key);

        expect(
          await registry.get("reset_global_settings")!(
            {
              keys: [key],
              expect: [{ key, present: true, value: false }],
            },
            context,
          ),
        ).toMatchObject({ status: "reset", config: { global: { [key]: true } } });
        expect((await storage.loadOwnConfig()).global[key]).toBeUndefined();
        expect((await storage.globalSettingSources()).storedKeys).not.toContain(key);
        expect(addressFindingsPreExistingFailurePolicy((await storage.loadConfig()).global)).toBe(
          "repair",
        );
      } finally {
        runtime.shutdown();
      }
    });
  });

  test("get_config decodes with malformed stored or inherited review values", async () => {
    await withStorage(async (storage) => {
      const config = defaultConfig();
      await fs.writeFile(
        path.join(storage.getDataDir(), "config.json"),
        JSON.stringify({
          ...config,
          global: { ...config.global, addressFindingsRepairsPreExisting: "true" },
        }),
      );
      const registry = createCommandRegistry();
      const runtime = new BackendRuntime({ emit: () => undefined });
      const context = { storage, runtime } as CommandContext;
      const read = async () => {
        const decoded = decodeCommandResult(
          getConfigCommand,
          await registry.get("get_config")!({}, context),
        );
        if (decoded._tag !== "Success" || !("global" in decoded.success)) {
          throw new Error("Expected the full config to decode");
        }
        return decoded.success.global;
      };
      try {
        const own = await read();
        // The malformed stored value is dropped, and the response reports the
        // effective value: the default, on.
        expect(own.addressFindingsRepairsPreExisting).toBe(true);
        expect(own.addressFindingsPreExistingRepairSupported).toBe(true);
        await storage.patchGlobalConfig({ addressFindingsRepairsPreExisting: false });
        storage.inheritedGlobalSettings = () => ({ addressFindingsRepairsPreExisting: "true" });
        const inherited = await read();
        // A malformed inherited value still masks the machine's own `false`,
        // and is dropped, so the default applies.
        expect(inherited.addressFindingsRepairsPreExisting).toBe(true);
        expect(addressFindingsPreExistingFailurePolicy((await storage.loadConfig()).global)).toBe(
          "repair",
        );
        await storage.patchGlobalConfig({ addressFindingsRepairsPreExisting: false });
        storage.inheritedGlobalSettings = () => ({ addressFindingsRepairsPreExisting: true });
        expect((await read()).addressFindingsRepairsPreExisting).toBe(true);
        expect(addressFindingsPreExistingFailurePolicy((await storage.loadConfig()).global)).toBe(
          "repair",
        );
      } finally {
        runtime.shutdown();
      }
    });
  });

  test("parseConfigUnsetKeys bounds the list", () => {
    expect(parseConfigUnsetKeys(undefined)).toEqual([]);
    expect(parseConfigUnsetKeys(["a"])).toEqual(["a"]);
    expect(() => parseConfigUnsetKeys([""])).toThrow();
    expect(() => parseConfigUnsetKeys(Array.from({ length: 129 }, (_, i) => `k${i}`))).toThrow();
  });
});

describe("the retired Codex raw event logging key", () => {
  const RETIRED_KEY = "experimentalCodexRawEventLogging";

  async function storedOnDisk(dataDir: string): Promise<Record<string, unknown>> {
    const raw = await fs.readFile(path.join(dataDir, "config.json"), "utf8");
    return (JSON.parse(raw) as { global: Record<string, unknown> }).global;
  }

  test("a new install does not write it", async () => {
    expect(defaultConfig().global).not.toHaveProperty(RETIRED_KEY);
    await withStorage(async (storage) => {
      await storage.patchGlobalConfig({ terminalScrollback: 4321 });
      expect((await storage.loadOwnConfig()).global).not.toHaveProperty(RETIRED_KEY);
    });
  });

  // Left in place so a downgrade finds what it wrote; nothing reads it here.
  test("an existing config.json holding it still loads and keeps it through a save", async () => {
    const dataDir = await fs.mkdtemp(path.join(tmpdir(), "ork-config-retired-key-"));
    try {
      const existing = defaultConfig();
      (existing.global as unknown as Record<string, unknown>)[RETIRED_KEY] = false;
      await fs.writeFile(
        path.join(dataDir, "config.json"),
        `${JSON.stringify(existing, null, 2)}\n`,
      );

      const storage = new StorageService(dataDir);
      await storage.init();
      expect((await storage.loadConfig()).global).toHaveProperty(RETIRED_KEY, false);

      await storage.patchGlobalConfig({ terminalScrollback: 4321 });
      expect(await storedOnDisk(dataDir)).toMatchObject({
        [RETIRED_KEY]: false,
        terminalScrollback: 4321,
      });

      const restarted = new StorageService(dataDir);
      await restarted.init();
      expect((await restarted.loadConfig()).global).toHaveProperty(RETIRED_KEY, false);
    } finally {
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });

  test("a save from an older client that still sends it is not refused", async () => {
    await withStorage(async (storage) => {
      const registry = createCommandRegistry();
      const runtime = new BackendRuntime({ emit: () => undefined });
      const context = { storage, runtime } as CommandContext;
      try {
        const patched = (await registry.get("patch_global_config")!(
          { patch: { [RETIRED_KEY]: false, codexMaxConcurrentThreads: 3 } },
          context,
        )) as { global: Record<string, unknown> };
        expect(patched.global.codexMaxConcurrentThreads).toBe(3);

        const { global } = await storage.loadConfig();
        const replaced = (await registry.get("update_global_config")!(
          { global: { ...global, [RETIRED_KEY]: true, codexMaxConcurrentThreads: 4 } },
          context,
        )) as { global: Record<string, unknown> };
        expect(replaced.global.codexMaxConcurrentThreads).toBe(4);
      } finally {
        runtime.shutdown();
      }
    });
  });
});

describe("patching repository settings", () => {
  test("remembering the same environment type does not invalidate clients' config", async () => {
    await withStorage(async (storage) => {
      await storage.patchRepositoryConfig("p1", { lastEnvironmentType: "local" });
      const before = await storage.getResourceSnapshotRevision("config");
      const result = await storage.patchRepositoryConfig("p1", { lastEnvironmentType: "local" });
      expect(result.repositories.p1?.lastEnvironmentType).toBe("local");
      expect(await storage.getResourceSnapshotRevision("config")).toEqual(before);
      await storage.patchRepositoryConfig("p1", { lastEnvironmentType: "containerized" });
      expect(await storage.getResourceSnapshotRevision("config")).not.toEqual(before);
    });
  });

  test("merges the edited fields and never takes backend-owned last-create state", async () => {
    await withStorage(async (storage) => {
      await storage.patchRepositoryConfig("p1", {
        lastEnvironmentType: "local",
        filesToCopy: [".env"],
        prBaseBranch: "develop",
      });
      await Promise.all([
        storage.patchRepositorySettings("p1", { defaultBranch: "trunk" }),
        storage.patchRepositorySettings("p1", { entryPort: 3000 }),
      ]);
      await storage.patchRepositorySettings("p1", { lastEnvironmentType: "container" } as never, [
        "filesToCopy",
        "lastEnvironmentType",
      ]);
      const repo = (await storage.loadOwnConfig()).repositories.p1!;
      expect(repo.defaultBranch).toBe("trunk");
      expect(repo.prBaseBranch).toBe("develop");
      expect(repo.entryPort).toBe(3000);
      expect(repo.filesToCopy).toBeUndefined();
      expect(repo.lastEnvironmentType).toBe("local");
    });
  });

  test("keeps the last build network access, which only a build launch records", async () => {
    await withStorage(async (storage) => {
      await storage.patchRepositoryConfig("p3", { lastBuildNetworkAccessMode: "restricted" });
      await storage.patchRepositorySettings(
        "p3",
        { lastBuildNetworkAccessMode: "full", entryPort: 4000 },
        ["lastBuildNetworkAccessMode"],
      );
      await storage.updateRepositorySettings("p3", {
        defaultBranch: "main",
        prBaseBranch: "main",
        lastBuildNetworkAccessMode: "full",
      });
      const repo = (await storage.loadOwnConfig()).repositories.p3!;
      expect(repo.lastBuildNetworkAccessMode).toBe("restricted");
    });
  });

  test("records the create dialog's Build choice and keeps it through a whole-record save", async () => {
    await withStorage(async (storage) => {
      await storage.patchRepositorySettings("p4", { lastBuildIntent: "feature" });
      await storage.updateRepositorySettings("p4", {
        defaultBranch: "main",
        prBaseBranch: "main",
        lastBuildIntent: "task",
      });
      expect((await storage.loadOwnConfig()).repositories.p4?.lastBuildIntent).toBe("feature");

      await storage.patchRepositorySettings("p4", { lastBuildIntent: "interactive" });
      expect((await storage.loadOwnConfig()).repositories.p4?.lastBuildIntent).toBe("interactive");

      await expect(
        storage.patchRepositorySettings("p4", { lastBuildIntent: "later" as never }),
      ).rejects.toThrow("lastBuildIntent must be feature, task or interactive");
      expect((await storage.loadOwnConfig()).repositories.p4?.lastBuildIntent).toBe("interactive");
    });
  });

  test("get_config decodes legacy repositories with an invalid remembered Build choice", async () => {
    const dataDir = await fs.mkdtemp(path.join(tmpdir(), "ork-config-legacy-build-intent-"));
    const runtime = new BackendRuntime({ emit: () => undefined });
    try {
      await fs.writeFile(
        path.join(dataDir, "config.json"),
        JSON.stringify({
          ...defaultConfig(),
          repositories: {
            legacy: { defaultBranch: "trunk", prBaseBranch: "trunk", lastBuildIntent: "later" },
            valid: { defaultBranch: "main", prBaseBranch: "main", lastBuildIntent: "interactive" },
          },
        }),
      );
      const storage = new StorageService(dataDir);
      await storage.init();
      const context = { storage, runtime } as CommandContext;
      const raw = await createCommandRegistry().get("get_config")!({}, context);
      expect(decodeCommandResult(getConfigCommand, raw)).toMatchObject({
        _tag: "Success",
        success: {
          repositories: {
            legacy: { defaultBranch: "trunk" },
            valid: { lastBuildIntent: "interactive" },
          },
        },
      });
      expect((await storage.loadOwnConfig()).repositories.legacy).not.toHaveProperty(
        "lastBuildIntent",
      );
    } finally {
      runtime.shutdown();
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });

  test("unsetting a required field falls back to its default", async () => {
    await withStorage(async (storage) => {
      await storage.patchRepositorySettings("p2", { prBaseBranch: "release" });
      await storage.patchRepositorySettings("p2", {}, ["prBaseBranch"]);
      expect((await storage.loadOwnConfig()).repositories.p2?.prBaseBranch).toBe("main");
    });
  });
});
