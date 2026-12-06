import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { promises as fs } from "node:fs";
import * as dockerImage from "../src/core/containers/image";
import { containerLabels, environmentInputStatus } from "../src/core/portable-input-status";
import { stagePortableInputs } from "../src/core/portable-inputs";
import {
  lifecycleEnvironment,
  memoryLifecycleContext,
  tempDir,
  withDockerScript,
} from "./container-lifecycle-fixtures";

const cleanup: string[] = [];
afterEach(async () => {
  dockerImage.resetDockerTopologyCache();
  for (const dir of cleanup.splice(0)) await fs.rm(dir, { recursive: true, force: true });
});

describe("rootless staged input status", () => {
  for (const scenario of [
    "old-image",
    "relay-image",
    "rootful",
    "inspect-failed",
    "manifest-missing",
    "manifest-failed",
  ] as const) {
    test(`${scenario} reports unreadable only for a known rootless image without the relay`, async () => {
      const dir = await tempDir("ork-input-status-");
      cleanup.push(dir);
      const environment = lifecycleEnvironment({ containerId: "existing" });
      const staged = await stagePortableInputs(dir, environment.id, new Set(), {
        home: dir,
        agentTest: false,
      });
      const { context } = memoryLifecycleContext([environment], dir);
      Object.assign(context.storage, {
        loadConfig: async () => ({ global: { enabledAgentPlatforms: [] } }),
      });
      const capabilities = spyOn(dockerImage, "imageCapabilities");
      if (scenario === "manifest-failed")
        capabilities.mockRejectedValue(new Error("manifest unavailable"));
      else
        capabilities.mockResolvedValue(
          scenario === "manifest-missing"
            ? null
            : { "staged-inputs": scenario === "relay-image" ? 3 : 2 },
        );
      try {
        await withDockerScript(
          `#!/bin/sh
case "$1" in
  info) echo '{"OSType":"linux","SecurityOptions":${scenario === "rootful" ? "[]" : '["name=rootless"]'}}' ;;
  inspect)
    case "$3" in
      *Labels*) printf '%s\\t3\\t%s\\n' '${staged.revision}' '[{"Type":"bind","Source":"/private/staged-inputs","Destination":"/claude-config"}]' ;;
      *) ${scenario === "inspect-failed" ? "exit 1" : "echo sha256:fixture"} ;;
    esac ;;
  *) exit 1 ;;
esac
`,
          async () => {
            const status = await environmentInputStatus(environment.id, context);
            expect(status.mode).toBe("staged");
            expect(status.revision).toBe(staged.revision);
            expect(status.stagedAt).toBe(staged.stagedAt);
            expect(status.providers).toEqual(staged.providers);
            expect(status.missingProviders).toEqual([]);
            expect(JSON.stringify(status)).not.toContain("/private/staged-inputs");
            expect(status.unreadableOnRootless ?? false).toBe(scenario === "old-image");
            expect(capabilities).toHaveBeenCalledTimes(
              scenario === "rootful" || scenario === "inspect-failed" ? 0 : 1,
            );
          },
        );
      } finally {
        capabilities.mockRestore();
      }
    });
  }
});

describe("containerLabels (efficiency 2002 D-1)", () => {
  test("reads several labels in one inspect", async () => {
    await withDockerScript(
      `#!/bin/sh
printf '%s\\n' "$*" >> "$FAKE_DOCKER_LOG"
[ "$1" = inspect ] || exit 1
printf 'rev-7\\t<no value>\\n'
`,
      async (log) => {
        expect(await containerLabels("container-1", ["revision", "files"] as const)).toEqual({
          revision: "rev-7",
          files: null,
        });
        const calls = (await log.read()).split("\n").filter(Boolean);
        expect(calls).toHaveLength(1);
        expect(calls[0]).toContain('index .Config.Labels "revision"');
        expect(calls[0]).toContain('index .Config.Labels "files"');
      },
    );
  });

  test("a failed read leaves every label unknown", async () => {
    await withDockerScript(`#!/bin/sh\nexit 1\n`, async () => {
      expect(await containerLabels("container-1", ["revision", "files"] as const)).toEqual({
        revision: null,
        files: null,
      });
    });
  });
});
