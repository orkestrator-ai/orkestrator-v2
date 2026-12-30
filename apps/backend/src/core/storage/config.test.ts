import { describe, expect, test } from "bun:test";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { COORDINATOR_PROVIDER_TIER_DEFAULT_VERSION } from "@orkestrator/protocol/coordinator";
import { defaultConfig, normalizePersistedConfig } from "./shared.js";
import { createProject, StorageService } from "./service.js";
import { decodeCommandResult } from "@orkestrator/protocol/contract/command";
import { getConfigCommand } from "@orkestrator/protocol/contract/domains/config";
import { resolvePipelineTestOrder } from "@orkestrator/protocol/pipeline-test-order";
import { resolveReviewTestCoverageMode } from "@orkestrator/protocol/review-test-coverage";
import { createCommandRegistry } from "../commands/registry.js";
import type { CommandContext } from "../commands/context.js";
import type { AppConfig } from "../models.js";
import {
  SHIPPED_REVIEW_LENS_PRESETS,
  isShippedReviewLensPresetList,
  resolveReviewLensPresets,
  restoreShippedReviewLensPresets,
  shippedReviewLensPresets,
} from "@orkestrator/protocol/review-lens";

describe("StorageService config migration", () => {
  test("a renderer save preserves backend-owned default resource limits", async () => {
    const dataDir = await fs.mkdtemp(path.join(tmpdir(), "ork-resource-config-"));
    try {
      const storage = new StorageService(dataDir);
      await storage.init();
      const initial = (await storage.loadConfig()).global;
      await storage.updateGlobalConfig({
        ...initial,
        containerResourceLimits: { cpus: 2, memoryMiB: 4096, pids: 512 },
      });
      const current = (await storage.loadConfig()).global;
      const { containerResourceLimits: _omitted, ...rendererSave } = current;
      await storage.updateGlobalConfig({ ...rendererSave, debugLogging: !current.debugLogging });
      expect((await storage.loadConfig()).global.containerResourceLimits).toEqual({
        cpus: 2,
        memoryMiB: 4096,
        pids: 512,
      });
      // Only the dedicated setter removes it (back to the built-in default);
      // all-null limits are stored as an explicit opt-out.
      const unrestricted = { cpus: null, memoryMiB: null, pids: null };
      await storage.setContainerResourceLimits(unrestricted);
      expect((await storage.loadConfig()).global.containerResourceLimits).toEqual(unrestricted);
      await storage.setContainerResourceLimits(undefined);
      const restarted = new StorageService(dataDir);
      await restarted.init();
      expect((await restarted.loadConfig()).global.containerResourceLimits).toBeUndefined();
    } finally {
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });
  test("keeps the GitHub CLI reminder choice across settings saves and restarts", async () => {
    const dataDir = await fs.mkdtemp(path.join(tmpdir(), "ork-github-reminder-config-"));
    try {
      const storage = new StorageService(dataDir);
      await storage.init();
      expect((await storage.loadConfig()).global.githubCliReminderDismissed).toBeUndefined();

      await storage.setGitHubCliReminderDismissed(true);
      // The settings form sends neither this flag nor a stale copy of it.
      const { githubCliReminderDismissed: _omitted, ...rendererSave } = (await storage.loadConfig())
        .global;
      await storage.updateGlobalConfig({ ...rendererSave, debugLogging: true });
      await storage.updateGlobalConfig({ ...rendererSave, githubCliReminderDismissed: false });

      const restarted = new StorageService(dataDir);
      await restarted.init();
      expect((await restarted.loadConfig()).global.githubCliReminderDismissed).toBe(true);

      await restarted.setGitHubCliReminderDismissed(false);
      expect((await restarted.loadConfig()).global.githubCliReminderDismissed).toBeUndefined();
    } finally {
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });
  test("keeps the coordinator account-switch permission across settings saves and restarts", async () => {
    const dataDir = await fs.mkdtemp(path.join(tmpdir(), "ork-account-switch-grant-config-"));
    try {
      const storage = new StorageService(dataDir);
      await storage.init();
      expect((await storage.loadConfig()).global.coordinatorAccountSwitchGrant).toBeUndefined();

      await storage.setCoordinatorAccountSwitchGrant("claude", true);
      // A settings form never grants it, and a stale form never takes it away.
      const { coordinatorAccountSwitchGrant: _omitted, ...rendererSave } = (
        await storage.loadConfig()
      ).global;
      await storage.updateGlobalConfig({ ...rendererSave, debugLogging: true });
      await storage.updateGlobalConfig({
        ...rendererSave,
        coordinatorAccountSwitchGrant: { codex: true },
      });

      const config = await storage.loadConfig();
      await storage.saveConfig({ ...config, global: rendererSave });
      await storage.saveConfig({
        ...config,
        global: { ...rendererSave, coordinatorAccountSwitchGrant: { codex: true } },
      });

      const restarted = new StorageService(dataDir);
      await restarted.init();
      expect((await restarted.loadConfig()).global.coordinatorAccountSwitchGrant).toEqual({
        claude: true,
      });

      await restarted.setCoordinatorAccountSwitchGrant("claude", false);
      expect((await restarted.loadConfig()).global.coordinatorAccountSwitchGrant).toBeUndefined();
    } finally {
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });
  test("each time a project leaves On request starts a new period, which settings never show", async () => {
    const dataDir = await fs.mkdtemp(path.join(tmpdir(), "ork-merge-period-config-"));
    try {
      const storage = new StorageService(dataDir);
      await storage.init();
      const project = await storage.addProject(
        createProject("https://github.com/acme/repo.git", dataDir),
      );
      const set = (authorizedMerge: "off" | "on-request" | "autonomous") =>
        storage.patchRepositorySettings(project.id, { authorizedMerge });
      await set("on-request");
      expect(await storage.mergeRequestEpoch(project.id)).toBeUndefined();
      await set("off");
      const first = await storage.mergeRequestEpoch(project.id);
      expect(first).toBeString();
      // Turning it on again, or another setting, does not bring the earlier one back.
      await set("on-request");
      await storage.patchRepositorySettings(project.id, { prBaseBranch: "main" });
      expect(await storage.mergeRequestEpoch(project.id)).toBe(first);
      expect(await storage.loadConfig()).not.toHaveProperty("mergeRequestEpochs");
      // A save of the whole configuration, as the settings form does it, keeps it.
      await storage.saveConfig(await storage.loadConfig());
      const restarted = new StorageService(dataDir);
      await restarted.init();
      expect(await restarted.mergeRequestEpoch(project.id)).toBe(first);
      await restarted.patchRepositorySettings(project.id, { authorizedMerge: "autonomous" });
      const second = await restarted.mergeRequestEpoch(project.id);
      expect(second).toBeString();
      expect(second).not.toBe(first);
    } finally {
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });

  test("refuses an unknown test coverage mode and reads a hand-edited one as unset", async () => {
    const dataDir = await fs.mkdtemp(path.join(tmpdir(), "ork-review-coverage-config-"));
    try {
      const storage = new StorageService(dataDir);
      await storage.init();
      const bad = { reviewTestCoverage: "none" as unknown as "strict" };
      await expect(storage.patchGlobalConfig(bad)).rejects.toThrow("strict or lenient");
      await storage.patchGlobalConfig({ reviewTestCoverage: "lenient" });
      const file = path.join(dataDir, "config.json");
      const edited = JSON.parse(await fs.readFile(file, "utf8"));
      expect(edited.global.reviewTestCoverage).toBe("lenient");
      edited.global.reviewTestCoverage = "none";
      await fs.writeFile(file, JSON.stringify(edited));
      const reopened = new StorageService(dataDir);
      await reopened.init();
      expect((await reopened.loadConfig()).global.reviewTestCoverage).toBeUndefined();
    } finally {
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });
  test("malformed project review and test choices are dropped and get_config still decodes", async () => {
    const dataDir = await fs.mkdtemp(path.join(tmpdir(), "ork-project-coverage-config-"));
    try {
      const storage = new StorageService(dataDir);
      await storage.init();
      await storage.patchGlobalConfig({ reviewTestCoverage: "lenient" });
      for (const id of ["broken", "valid"]) {
        await storage.patchRepositoryConfig(id, {
          prBaseBranch: `${id}-base`,
          reviewTestCoverage: "strict",
          pipelineTestOrder: "before-review",
        });
      }
      const file = path.join(dataDir, "config.json");
      const edited = JSON.parse(await fs.readFile(file, "utf8"));
      edited.repositories.broken.reviewTestCoverage = "none";
      edited.repositories.broken.pipelineTestOrder = "never";
      await fs.writeFile(file, JSON.stringify(edited));

      const reopened = new StorageService(dataDir);
      await reopened.init();
      const read = (await createCommandRegistry().get("get_config")!({}, {
        storage: reopened,
      } as unknown as CommandContext)) as AppConfig;
      const decoded = decodeCommandResult(getConfigCommand, JSON.parse(JSON.stringify(read)));

      expect(decoded._tag).toBe("Success");
      const { global, repositories } = await reopened.loadConfig();
      expect(repositories.broken).toMatchObject({ prBaseBranch: "broken-base" });
      expect(repositories.broken).not.toHaveProperty("reviewTestCoverage");
      expect(repositories.broken).not.toHaveProperty("pipelineTestOrder");
      expect(resolvePipelineTestOrder(repositories.broken)).toBe("after-fixes");
      expect(resolvePipelineTestOrder(repositories.valid)).toBe("before-review");
      expect(resolveReviewTestCoverageMode(global, repositories.broken)).toBe("lenient");
      expect(resolveReviewTestCoverageMode(global, repositories.valid)).toBe("strict");
    } finally {
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });
  test("round-trips review lens presets, refuses over-bound lists and restores the shipped five", async () => {
    const dataDir = await fs.mkdtemp(path.join(tmpdir(), "ork-review-lens-config-"));
    try {
      const storage = new StorageService(dataDir);
      await storage.init();
      const initial = (await storage.loadConfig()).global;
      // Absent is the shipped five; nothing is written until the user edits.
      expect(initial.reviewLensPresets).toBeUndefined();
      expect(resolveReviewLensPresets(initial.reviewLensPresets)).toEqual([
        ...SHIPPED_REVIEW_LENS_PRESETS,
      ]);

      const edited = [
        { id: "mine", label: " Migrations ", instruction: " Check both directions. " },
        ...shippedReviewLensPresets().slice(1),
      ];
      await storage.updateGlobalConfig({ ...initial, reviewLensPresets: edited });
      const restarted = new StorageService(dataDir);
      await restarted.init();
      const saved = (await restarted.loadConfig()).global.reviewLensPresets!;
      // Stored as typed; a launch trims the text it copies.
      expect(saved[0]).toEqual(edited[0]);
      expect(saved).toHaveLength(5);
      // A save from another settings section keeps them.
      await restarted.updateGlobalConfig({
        ...(await restarted.loadConfig()).global,
        debugLogging: true,
      });
      expect((await restarted.loadConfig()).global.reviewLensPresets).toEqual(saved);
      // An empty list is the user's choice, not "absent".
      await restarted.updateGlobalConfig({
        ...(await restarted.loadConfig()).global,
        reviewLensPresets: [],
      });
      expect((await restarted.loadConfig()).global.reviewLensPresets).toEqual([]);

      const current = (await restarted.loadConfig()).global;
      for (const reviewLensPresets of [
        Array.from({ length: 21 }, (_, index) => ({
          id: `p${index}`,
          label: "L",
          instruction: "I",
        })),
        [{ id: "a", label: "x".repeat(65), instruction: "I" }],
        [{ id: "a", label: "L", instruction: "é".repeat(2049) }],
        [
          { id: "a", label: "L", instruction: "I" },
          { id: "a", label: "M", instruction: "J" },
        ],
      ]) {
        await expect(
          restarted.updateGlobalConfig({ ...current, reviewLensPresets }),
        ).rejects.toThrow("Review focus presets");
      }
      expect((await restarted.loadConfig()).global.reviewLensPresets).toEqual([]);

      // Restore puts the shipped five back; the renderer then omits the key.
      const restored = restoreShippedReviewLensPresets([])!;
      expect(isShippedReviewLensPresetList(restored)).toBe(true);
      const { reviewLensPresets: _cleared, ...withoutPresets } = current;
      await restarted.updateGlobalConfig(withoutPresets);
      expect((await restarted.loadConfig()).global.reviewLensPresets).toBeUndefined();
    } finally {
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });

  test("a hand-edited preset list keeps its valid presets when read", () => {
    const config = defaultConfig();
    (config.global as unknown as Record<string, unknown>).reviewLensPresets = [
      { id: "ok", label: "Fine", instruction: "Look." },
      { id: "bad", label: "", instruction: "Look." },
      "junk",
    ];
    expect(normalizePersistedConfig(config).global.reviewLensPresets).toEqual([
      { id: "ok", label: "Fine", instruction: "Look." },
    ]);
  });

  test("adds default notification settings to persisted legacy config", async () => {
    const dataDir = await fs.mkdtemp(path.join(tmpdir(), "ork-sound-settings-migration-"));
    try {
      const legacy = defaultConfig();
      delete legacy.global.notificationSounds;
      await fs.writeFile(path.join(dataDir, "config.json"), `${JSON.stringify(legacy, null, 2)}\n`);

      const storage = new StorageService(dataDir);
      await storage.init();
      expect((await storage.loadConfig()).global.notificationSounds).toEqual({
        agentStopped: true,
        prMerged: true,
        coordinatorReport: true,
        agentQuestion: true,
        questionDesktopNotification: true,
        failureDesktopNotification: true,
        finishedDesktopNotification: false,
      });
    } finally {
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });

  test("preserves object identity when notification settings are already normalized", async () => {
    const dataDir = await fs.mkdtemp(path.join(tmpdir(), "ork-sound-settings-normalized-"));
    try {
      const storage = new StorageService(dataDir);
      await storage.init();
      const normalized = await storage.loadConfig();

      expect(normalizePersistedConfig(normalized)).toBe(normalized);
    } finally {
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });

  test("patches notification settings atomically and normalizes malformed writes", async () => {
    const dataDir = await fs.mkdtemp(path.join(tmpdir(), "ork-sound-settings-update-"));
    try {
      const storage = new StorageService(dataDir);
      await storage.init();
      const current = await storage.loadConfig();
      const globalWrite = storage.updateGlobalConfig({
        ...current.global,
        terminalAppearance: { ...current.global.terminalAppearance, fontSize: 19 },
      });
      const soundWrite = storage.updateNotificationSoundSettings({
        agentStopped: false,
        prMerged: true,
        coordinatorReport: true,
        agentQuestion: true,
        questionDesktopNotification: true,
        failureDesktopNotification: true,
        finishedDesktopNotification: false,
      });

      await Promise.all([globalWrite, soundWrite]);
      const combined = await storage.loadConfig();
      expect(combined.global.terminalAppearance?.fontSize).toBe(19);
      expect(combined.global.notificationSounds).toEqual({
        agentStopped: false,
        prMerged: true,
        coordinatorReport: true,
        agentQuestion: true,
        questionDesktopNotification: true,
        failureDesktopNotification: true,
        finishedDesktopNotification: false,
      });

      const malformedWholeGlobal = await storage.updateGlobalConfig({
        ...combined.global,
        notificationSounds: { agentStopped: "yes", prMerged: null } as never,
      });
      expect(malformedWholeGlobal.global.notificationSounds).toEqual({
        agentStopped: true,
        prMerged: true,
        coordinatorReport: true,
        agentQuestion: true,
        questionDesktopNotification: true,
        failureDesktopNotification: true,
        finishedDesktopNotification: false,
      });

      const malformed = await storage.updateNotificationSoundSettings({
        agentStopped: "yes",
        prMerged: null,
      });
      expect(malformed.global.notificationSounds).toEqual({
        agentStopped: true,
        prMerged: true,
        coordinatorReport: true,
        agentQuestion: true,
        questionDesktopNotification: true,
        failureDesktopNotification: true,
        finishedDesktopNotification: false,
      });
      expect(malformed.global.terminalAppearance?.fontSize).toBe(19);
    } finally {
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });

  test("migrates once under the config lock without reverting a concurrent update", async () => {
    const dataDir = await fs.mkdtemp(path.join(tmpdir(), "ork-config-migration-"));
    try {
      const current = defaultConfig();
      const { schemaVersion: _schemaVersion, ...legacy } = current;
      const { agentMessaging: _agentMessaging, ...legacyGlobal } = legacy.global;
      await fs.writeFile(
        path.join(dataDir, "config.json"),
        `${JSON.stringify({ ...legacy, global: legacyGlobal }, null, 2)}\n`,
      );

      const migrating = new StorageService(dataDir);
      const updating = new StorageService(dataDir);
      const normalized = await updating.loadConfig();
      await Promise.all([
        migrating.init(),
        updating.updateGlobalConfig({ ...normalized.global, webClientEnabled: false }),
      ]);

      const saved = await migrating.loadConfig();
      expect(saved.schemaVersion).toBe(2);
      expect(saved.global.agentMessaging?.enabled).toBe(false);
      expect(saved.global.webClientEnabled).toBe(false);
      const afterMigration = await fs.readFile(path.join(dataDir, "config.json"), "utf8");
      await migrating.loadConfig();
      expect(await fs.readFile(path.join(dataDir, "config.json"), "utf8")).toBe(afterMigration);
    } finally {
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });

  test("migrates the materialized legacy coordinator default once", async () => {
    const dataDir = await fs.mkdtemp(path.join(tmpdir(), "ork-coordinator-tier-migration-"));
    try {
      const legacy = defaultConfig();
      delete legacy.global.coordinatorProviderTierDefaultVersion;
      legacy.global.coordinatorProviderTiers = "enforced";
      await fs.writeFile(path.join(dataDir, "config.json"), `${JSON.stringify(legacy, null, 2)}\n`);

      const storage = new StorageService(dataDir);
      await storage.init();
      const migrated = await storage.loadConfig();
      expect(migrated.global.coordinatorProviderTiers).toBeUndefined();
      expect(migrated.global.coordinatorProviderTierDefaultVersion).toBe(
        COORDINATOR_PROVIDER_TIER_DEFAULT_VERSION,
      );

      const explicitlyEnforced = await storage.updateGlobalConfig({
        ...migrated.global,
        coordinatorProviderTiers: "enforced",
      });
      expect(explicitlyEnforced.global.coordinatorProviderTiers).toBe("enforced");

      const restarted = new StorageService(dataDir);
      await restarted.init();
      expect((await restarted.loadConfig()).global.coordinatorProviderTiers).toBe("enforced");
    } finally {
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });

  test("stores the coordinator research setting, failing closed on malformed input", async () => {
    const dataDir = await fs.mkdtemp(path.join(tmpdir(), "ork-coordinator-research-"));
    try {
      const storage = new StorageService(dataDir);
      await storage.init();
      const initial = await storage.loadConfig();
      // Absent means the product default; nothing is materialized.
      expect(initial.global.coordinatorWebResearch).toBeUndefined();
      expect(initial.global.coordinatorResearchMcpServers).toBeUndefined();

      const saved = await storage.updateGlobalConfig({
        ...initial.global,
        coordinatorWebResearch: "search",
        coordinatorResearchMcpServers: [
          { name: "context7", url: "https://mcp.context7.com/mcp" },
          { name: "local", url: "http://127.0.0.1:9000/mcp" },
        ],
      });
      expect(saved.global.coordinatorWebResearch).toBe("search");
      // The local server is dropped rather than repaired.
      expect(saved.global.coordinatorResearchMcpServers).toEqual([
        { name: "context7", url: "https://mcp.context7.com/mcp" },
      ]);

      const malformed = await storage.updateGlobalConfig({
        ...saved.global,
        coordinatorWebResearch: "everything" as never,
      });
      expect(malformed.global.coordinatorWebResearch).toBe("off");
    } finally {
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });

  test("preserves future migration markers and fails closed for malformed updates", async () => {
    const dataDir = await fs.mkdtemp(path.join(tmpdir(), "ork-coordinator-tier-validation-"));
    try {
      const future = defaultConfig();
      future.global.coordinatorProviderTiers = "enforced";
      future.global.coordinatorProviderTierDefaultVersion =
        COORDINATOR_PROVIDER_TIER_DEFAULT_VERSION + 1;
      await fs.writeFile(path.join(dataDir, "config.json"), `${JSON.stringify(future, null, 2)}\n`);

      const storage = new StorageService(dataDir);
      await storage.init();
      const loaded = await storage.loadConfig();
      expect(loaded.global.coordinatorProviderTiers).toBe("enforced");
      expect(loaded.global.coordinatorProviderTierDefaultVersion).toBe(
        COORDINATOR_PROVIDER_TIER_DEFAULT_VERSION + 1,
      );

      const malformed = await storage.updateGlobalConfig({
        ...loaded.global,
        coordinatorProviderTiers: "provider-configred" as never,
      });
      expect(malformed.global.coordinatorProviderTiers).toBe("enforced");
      expect(malformed.global.coordinatorProviderTierDefaultVersion).toBe(
        COORDINATOR_PROVIDER_TIER_DEFAULT_VERSION + 1,
      );

      const absent = await storage.updateGlobalConfig({
        ...malformed.global,
        coordinatorProviderTiers: undefined,
      });
      expect(absent.global.coordinatorProviderTiers).toBe("provider-configured");
    } finally {
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });
});

describe("the split of the logging setting", () => {
  async function withStorage(
    global: Record<string, unknown> | null,
    run: (storage: StorageService, dataDir: string) => Promise<void>,
  ): Promise<void> {
    const dataDir = await fs.mkdtemp(path.join(tmpdir(), "ork-log-detail-"));
    try {
      if (global) {
        await fs.writeFile(
          path.join(dataDir, "config.json"),
          JSON.stringify({ version: "1", schemaVersion: 2, global, repositories: {} }),
        );
      }
      const storage = new StorageService(dataDir);
      await storage.init();
      await run(storage, dataDir);
    } finally {
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  }

  test("upgrading with Debug logging on keeps saving and bridge detail, durably", async () => {
    await withStorage(
      { debugLogging: true, debugLogRetentionDays: 30 },
      async (storage, dataDir) => {
        const { global } = await storage.loadConfig();
        expect(global.debugLogging).toBe(true);
        expect(global.debugLogRetentionDays).toBe(30);
        expect(global.logDetail).toEqual({ level: "info", areaLevels: { bridge: "debug" } });
        // Written once: the file itself now says it, for the desktop to read too.
        const onDisk = JSON.parse(await fs.readFile(path.join(dataDir, "config.json"), "utf8"));
        expect(onDisk.global.logDetail).toEqual({ level: "info", areaLevels: { bridge: "debug" } });
      },
    );
  });

  test("upgrading with it off changes nothing", async () => {
    await withStorage({ debugLogging: false }, async (storage) => {
      const { global } = await storage.loadConfig();
      expect(global.debugLogging).toBe(false);
      expect(global.logDetail).toEqual({ level: "info", areaLevels: {} });
    });
  });

  test("a new install starts at the defaults", async () => {
    await withStorage(null, async (storage) => {
      const { global } = await storage.loadConfig();
      expect(global.debugLogging).toBe(false);
      expect(global.logDetail).toEqual({ level: "info", areaLevels: {} });
    });
  });

  test("after the upgrade, turning saving off leaves detail alone", async () => {
    await withStorage({ debugLogging: true }, async (storage) => {
      await storage.patchGlobalConfig({ debugLogging: false });
      const { global } = await storage.loadConfig();
      expect(global.debugLogging).toBe(false);
      expect(global.logDetail).toEqual({ level: "info", areaLevels: { bridge: "debug" } });
    });
  });

  test("a save from a client that predates the setting keeps the stored one", async () => {
    await withStorage(null, async (storage) => {
      const custom = { level: "warn" as const, areaLevels: { updater: "trace" as const } };
      await storage.patchGlobalConfig({ logDetail: custom });
      const current = (await storage.loadConfig()).global;
      const { logDetail: _omitted, ...olderClient } = current;
      await storage.updateGlobalConfig({ ...olderClient, terminalScrollback: 1234 });
      expect((await storage.loadConfig()).global.logDetail).toEqual(custom);
      const whole = await storage.loadConfig();
      const { logDetail: _alsoOmitted, ...olderGlobal } = whole.global;
      await storage.saveConfig({ ...whole, global: olderGlobal });
      expect((await storage.loadConfig()).global.logDetail).toEqual(custom);
    });
  });

  test("a setting that does not parse is refused rather than stored", async () => {
    await withStorage(null, async (storage) => {
      await expect(
        storage.patchGlobalConfig({
          logDetail: { level: "loud", areaLevels: {} } as never,
        }),
      ).rejects.toThrow("Log detail");
    });
  });
});
