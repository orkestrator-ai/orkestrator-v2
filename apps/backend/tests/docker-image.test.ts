import { configureLogger, resetLogger, type LogRecord } from "@orkestrator/protocol/logger";
import { existsSync, readFileSync } from "node:fs";
import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { promises as fs } from "node:fs";
import path from "node:path";
import {
  IMAGE_CAPABILITIES,
  MAX_IMAGE_MANIFEST_BYTES,
  formatCapabilityLabel,
  missingImageCapabilities,
  parseImageManifest,
} from "@orkestrator/protocol/image-manifest";
import {
  classifyDockerEndpoint,
  detectDockerTopology,
  getImageStatus,
  readImageManifest,
  resetDockerTopologyCache,
  resetImageManifestCache,
  resolveDockerImage,
} from "../src/core/containers/image";
import { egressGatewayOf, resetNetworkOwnerCache } from "../src/core/containers/network-owner";
import { prepareEgressGatewayForStart } from "../src/core/egress-gateway";
import { githubRangesSeedDirectory } from "../src/core/git/github-ranges-cache";
import { extractSingleTarFile } from "../src/core/containers/copy-out";
import { resolveOperationImage } from "../src/core/commands/environment";
import { shouldAddDockerHostGatewayAlias } from "../src/core/commands/container-exec";
import {
  probeCapabilities,
  CONTRACT_FILES,
  reportedVersion,
  verifiedAgentVersion,
} from "../../../docker/image-manifest";
import {
  lifecycleEnvironment,
  memoryLifecycleContext,
  tempDir,
  withDockerScript,
} from "./container-lifecycle-fixtures";

const cleanup: string[] = [];
afterEach(async () => {
  resetNetworkOwnerCache();
  resetImageManifestCache();
  resetDockerTopologyCache();
  await Promise.all(cleanup.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

const IMAGE_ID = `sha256:${"c".repeat(64)}`;
const DIGEST = `sha256:${"d".repeat(64)}`;

function validManifest(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    schemaVersion: 1,
    appVersion: "2.17.0",
    sourceRevision: "b27421dcfa8de61b9c20a08e79efd7dfbd0c7fc2",
    architecture: "amd64",
    runtimes: { bun: "1.4.3", node: "24.21.0" },
    agents: { claude: "2.1.280" },
    bridges: ["claude-bridge"],
    capabilities: { "workspace-prepare": 1, "staged-inputs": 5, "future-capability": 3 },
    stateFormats: {},
    ...overrides,
  });
}

async function tarOf(fileName: string, content: string, options: { symlink?: boolean } = {}) {
  const dir = await tempDir("ork-image-tar-");
  cleanup.push(dir);
  if (options.symlink) await fs.symlink("/etc/passwd", path.join(dir, fileName));
  else await fs.writeFile(path.join(dir, fileName), content);
  const tarPath = path.join(dir, "out.tar");
  // Docker emits a plain archive; macOS tar must not add AppleDouble metadata.
  const result = spawnSync("tar", ["--format=ustar", "-cf", tarPath, "-C", dir, fileName], {
    env: { ...process.env, COPYFILE_DISABLE: "1" },
  });
  expect(result.status).toBe(0);
  return tarPath;
}

describe("image manifest contract", () => {
  test("parses a valid manifest and drops unknown capabilities", () => {
    const parsed = parseImageManifest(validManifest());
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.manifest.capabilities).toEqual({ "workspace-prepare": 1, "staged-inputs": 5 });
    expect(missingImageCapabilities(parsed.manifest, { "workspace-prepare": 1 })).toEqual([]);
    expect(missingImageCapabilities(parsed.manifest, { "boot-status": 1 })).toEqual([
      "boot-status",
    ]);
    // A legacy image never gains a capability by default.
    expect(missingImageCapabilities(null, { "workspace-prepare": 1 })).toEqual([
      "workspace-prepare",
    ]);
  });

  test("rejects truncated, unknown-version, oversized and unsafe manifests", () => {
    expect(parseImageManifest(validManifest().slice(0, 40))).toEqual({
      ok: false,
      reason: "malformed",
    });
    expect(parseImageManifest(validManifest({ schemaVersion: 9 }))).toEqual({
      ok: false,
      reason: "unsupported-schema",
    });
    expect(parseImageManifest(" ".repeat(MAX_IMAGE_MANIFEST_BYTES + 1))).toEqual({
      ok: false,
      reason: "oversized",
    });
    // Host paths and free text are not representable in manifest fields.
    const unsafe = parseImageManifest(
      validManifest({ agents: { claude: "/home/user/.token secret" } }),
    );
    expect(unsafe.ok && unsafe.manifest.agents).toEqual({});
  });

  test("extracts one regular file from a tar stream and refuses anything else", async () => {
    const tar = await fs.readFile(await tarOf("image-manifest.json", validManifest()));
    const extracted = extractSingleTarFile(tar, MAX_IMAGE_MANIFEST_BYTES);
    expect(extracted.ok && JSON.parse(extracted.content).appVersion).toBe("2.17.0");
    const link = await fs.readFile(await tarOf("image-manifest.json", "", { symlink: true }));
    expect(extractSingleTarFile(link, MAX_IMAGE_MANIFEST_BYTES)).toEqual({
      ok: false,
      reason: "not-a-regular-file",
    });
    expect(extractSingleTarFile(tar, 10)).toEqual({ ok: false, reason: "oversized" });
    expect(extractSingleTarFile(tar.subarray(0, 600), MAX_IMAGE_MANIFEST_BYTES)).toEqual({
      ok: false,
      reason: "truncated",
    });
  });

  test("declares only capabilities whose marker is installed", () => {
    const files = new Map([
      ["/usr/local/bin/workspace-setup.sh", "# ORKESTRATOR_CAPABILITY workspace-prepare=1\n"],
      ["/usr/local/bin/entrypoint.sh", "echo no markers here\n"],
    ]);
    const capabilities = probeCapabilities((file) => files.get(file.installed) ?? null);
    expect(capabilities).toEqual({ "workspace-prepare": 1 });
    expect(formatCapabilityLabel(capabilities)).toBe("workspace-prepare=1");
    expect(() => probeCapabilities(() => "# ORKESTRATOR_CAPABILITY invented=1\n")).toThrow(
      "Unknown capability marker",
    );
    expect(() =>
      probeCapabilities(
        () =>
          `# ORKESTRATOR_CAPABILITY workspace-prepare=${IMAGE_CAPABILITIES["workspace-prepare"] + 1}\n`,
      ),
    ).toThrow("newer than the contract");
    // A name with a digit is read, not skipped.
    expect(probeCapabilities(() => "# ORKESTRATOR_CAPABILITY opencode2-launch=1\n")).toEqual({
      "opencode2-launch": 1,
    });
    // Every marker in the repository's own contract scripts is picked up.
    const repository = new URL("../../../", import.meta.url).pathname;
    const declared = probeCapabilities((file) => {
      const source = `${repository}${file.source}`;
      return existsSync(source) ? readFileSync(source, "utf8") : null;
    });
    expect(declared["opencode2-launch"]).toBe(1);
    // Every contract source path exists in the repository or is reserved for
    // a later step; none point outside docker/.
    for (const file of CONTRACT_FILES) expect(file.source.startsWith("docker/")).toBe(true);
  });
});

describe("image identity", () => {
  test("resolves a tag to its immutable id and registry digest", async () => {
    await withDockerScript(
      `#!/bin/sh
case "$*" in
  *"image inspect"*missing*) printf 'Error: No such image: missing\\n' >&2; exit 1 ;;
  *"image inspect"*) printf '%s\\t["ghcr.io/o/r@${DIGEST}"]\\tamd64\\n' '${IMAGE_ID}' ;;
esac
`,
      async () => {
        expect(await resolveDockerImage("orkestrator-v2:latest")).toEqual({
          kind: "present",
          imageRef: "orkestrator-v2:latest",
          imageId: IMAGE_ID,
          registryDigest: DIGEST,
          architecture: "amd64",
        });
        expect(await resolveDockerImage("missing")).toEqual({
          kind: "missing",
          imageRef: "missing",
        });
        await expect(resolveOperationImage({ dockerImage: "missing" })).rejects.toThrow(
          "No such image",
        );
        // The persisted id, not the tag, is what a create uses.
        expect(await resolveOperationImage({ dockerImage: "orkestrator-v2:latest" })).toEqual({
          imageRef: "orkestrator-v2:latest",
          imageId: IMAGE_ID,
          registryDigest: DIGEST,
        });
      },
    );
  });

  test("missing custom images ask the operator to provide the image", async () => {
    const dir = await tempDir("ork-custom-image-");
    cleanup.push(dir);
    const { context } = memoryLifecycleContext([], dir);
    await withDockerScript(
      "#!/bin/sh\nprintf 'No such image: custom:dev\\n' >&2\nexit 1\n",
      async () => {
        const status = await getImageStatus({ ...context, dockerImage: "custom:dev" });
        expect(status.state).toBe("missing");
        expect(status.remediation).toContain("Provide or build");
        expect(status.remediation).not.toContain("automatically");
        const defaultStatus = await getImageStatus(context);
        expect(defaultStatus.remediation).toContain("downloads automatically");
      },
    );
  });

  test("reads the manifest from a never-started probe container and removes it", async () => {
    const dir = await tempDir("ork-image-probe-");
    cleanup.push(dir);
    const { context } = memoryLifecycleContext([lifecycleEnvironment()], dir);
    const tarPath = await tarOf("image-manifest.json", validManifest());
    await withDockerScript(
      `#!/bin/sh
printf '%s\\n' "$*" >> "$FAKE_DOCKER_LOG"
case "$1" in
  create) printf 'probe-container\\n' ;;
  cp) cat '${tarPath}' ;;
  rm) exit 0 ;;
  start|run|exec) printf 'must not run\\n' >&2; exit 9 ;;
esac
`,
      async (log) => {
        const read = await readImageManifest(IMAGE_ID, context);
        expect(read.kind).toBe("manifest");
        const calls = await log.read();
        expect(calls).toContain("--network none");
        expect(calls).toContain("orkestrator-resource-role=manifest-probe");
        expect(calls).toContain(
          "cp probe-container:/usr/local/share/orkestrator/image-manifest.json -",
        );
        expect(calls).toContain("rm -f probe-container");
        expect(calls).not.toMatch(/^(start|run|exec) /m);
        // Cached by immutable id: a second read does not create another probe.
        await readImageManifest(IMAGE_ID, context);
        expect((await log.read()).match(/^create /gm)).toHaveLength(1);
      },
    );
  });

  test("a daemon lost between the probe's create and its copy is unavailable, never legacy", async () => {
    const dir = await tempDir("ork-image-probe-daemon-lost-");
    cleanup.push(dir);
    const { context } = memoryLifecycleContext([lifecycleEnvironment()], dir);
    const tarPath = await tarOf("image-manifest.json", validManifest());
    const marker = path.join(dir, "daemon-back");
    await withDockerScript(
      `#!/bin/sh
case "$1" in
  create) printf 'probe-container\\n' ;;
  cp)
    if [ -f '${marker}' ]; then cat '${tarPath}'; exit 0; fi
    printf 'failed to connect to the docker API at unix:///var/run/docker.sock; check if the path is correct and if the daemon is running: dial unix /var/run/docker.sock: connect: no such file or directory\\n' >&2
    exit 1 ;;
  rm) exit 0 ;;
esac
`,
      async () => {
        // The CLI's own "no such file or directory" is about the socket, not
        // the manifest.
        expect((await readImageManifest(IMAGE_ID, context)).kind).toBe("unavailable");
        // Not cached: the next read, with the daemon back, finds the manifest.
        await fs.writeFile(marker, "");
        expect((await readImageManifest(IMAGE_ID, context)).kind).toBe("manifest");
      },
    );
  });

  test("classifies a legacy image and reports compatibility", async () => {
    const dir = await tempDir("ork-image-status-");
    cleanup.push(dir);
    const { context } = memoryLifecycleContext([lifecycleEnvironment()], dir);
    await withDockerScript(
      `#!/bin/sh
case "$*" in
  *"image inspect"*) printf '%s\\t[]\\tarm64\\n' '${IMAGE_ID}' ;;
  create*) printf 'probe\\n' ;;
  cp*) printf 'Error response from daemon: Could not find the file /usr/local/share/orkestrator/image-manifest.json in container probe\\n' >&2; exit 1 ;;
esac
`,
      async () => {
        const status = await getImageStatus(context);
        expect(status.state).toBe("legacy");
        expect(status.imageId).toBe(IMAGE_ID);
        expect(status.registryDigest).toBeNull();
        expect(status.missingCapabilities).toEqual(["workspace-prepare", "staged-inputs"]);
        expect(status.remediation).toContain("predates image manifests");
      },
    );
  });
});

describe("daemon topology", () => {
  test("classifies endpoints without trusting an unset DOCKER_HOST", () => {
    expect(classifyDockerEndpoint("unix:///var/run/docker.sock", "Debian")).toBe("local-engine");
    expect(
      classifyDockerEndpoint("unix:///Users/me/.docker/run/docker.sock", "Docker Desktop"),
    ).toBe("desktop");
    expect(classifyDockerEndpoint("tcp://127.0.0.1:2375", "Ubuntu")).toBe("local-engine");
    expect(classifyDockerEndpoint("tcp://build-host.internal:2376", "Ubuntu")).toBe("remote");
    expect(classifyDockerEndpoint("ssh://user@build-host", "Ubuntu")).toBe("remote");
    expect(shouldAddDockerHostGatewayAlias("linux", "local-engine")).toBe(true);
    expect(shouldAddDockerHostGatewayAlias("linux", "desktop")).toBe(false);
    expect(shouldAddDockerHostGatewayAlias("darwin", "desktop")).toBe(false);
  });

  test("reports rootless and remote daemons without exposing the endpoint", async () => {
    await withDockerScript(
      `#!/bin/sh
case "$1" in
  context) printf 'ssh://secret-user@private-host\\n' ;;
  info) printf '{"OSType":"linux","OperatingSystem":"Ubuntu","Architecture":"aarch64","ServerVersion":"27.0.1","SecurityOptions":["name=seccomp","name=rootless"]}\\n' ;;
esac
`,
      async () => {
        const topology = await detectDockerTopology({ refresh: true });
        expect(topology).toMatchObject({
          kind: "remote",
          rootless: true,
          supportsLocalResources: false,
          serverVersion: "27.0.1",
        });
        expect(JSON.stringify(topology)).not.toContain("secret-user");
        expect(JSON.stringify(topology)).not.toContain("private-host");
      },
    );
  });
});

describe("topology gate", () => {
  test("an unsupported remote daemon is refused before anything is created", async () => {
    const dir = await tempDir("ork-topology-gate-");
    cleanup.push(dir);
    const { context } = memoryLifecycleContext([lifecycleEnvironment()], dir);
    Object.assign(context.storage, {
      getProject: async () => ({
        id: "project-1",
        name: "Project",
        gitUrl: "https://github.com/example/project.git",
        localPath: null,
        addedAt: new Date(0).toISOString(),
        order: 0,
      }),
      loadConfig: async () => ({
        version: "1.0.0",
        global: { allowedDomains: [] },
        repositories: {},
      }),
    });
    const { createDockerContainer } = await import("../src/core/commands/containers");
    await withDockerScript(
      `#!/bin/sh
printf '%s\\n' "$*" >> "$FAKE_DOCKER_LOG"
case "$1" in
  context) printf 'tcp://10.0.0.5:2376\\n' ;;
  info) printf '{"OSType":"linux","OperatingSystem":"Ubuntu","Architecture":"x86_64","ServerVersion":"27.0.1","SecurityOptions":[]}\\n' ;;
esac
`,
      async (log) => {
        await expect(createDockerContainer(lifecycleEnvironment(), context)).rejects.toThrow(
          "ContainerLifecycleError:unsupported-topology",
        );
        expect(await log.read()).not.toMatch(/^create /m);
      },
    );
  });

  test("a budget a rootless daemon cannot enforce is refused before anything is created", async () => {
    const dir = await tempDir("ork-rootless-gate-");
    cleanup.push(dir);
    const { context } = memoryLifecycleContext([lifecycleEnvironment()], dir);
    Object.assign(context.storage, {
      getProject: async () => ({
        id: "project-1",
        gitUrl: "https://github.com/example/project.git",
        localPath: null,
      }),
      loadConfig: async () => ({
        version: "1.0.0",
        global: {
          allowedDomains: [],
          containerResourceLimits: { cpus: 2, memoryMiB: 4096, pids: null },
        },
        repositories: {},
      }),
    });
    const { createDockerContainer } = await import("../src/core/commands/containers");
    const { resetResourceCaches } = await import("../src/core/containers/resources");
    // A rootless daemon without delegated cgroups (driver `none`) would accept
    // these limits, record them in HostConfig and enforce none of them.
    const info = JSON.stringify({
      OSType: "linux",
      OperatingSystem: "Ubuntu 24.04",
      Architecture: "x86_64",
      ServerVersion: "29.9.2",
      SecurityOptions: ["name=seccomp,profile=builtin", "name=rootless", "name=cgroupns"],
      CgroupVersion: "2",
      CgroupDriver: "none",
      CpuCfsQuota: false,
      MemoryLimit: false,
      PidsLimit: false,
    });
    resetResourceCaches();
    try {
      await withDockerScript(
        `#!/bin/sh
printf '%s\\n' "$*" >> "$FAKE_DOCKER_LOG"
case "$1" in
  context) printf 'unix:///run/user/1000/docker.sock\\n' ;;
  info) printf '%s\\n' '${info}' ;;
esac
`,
        async (log) => {
          await expect(createDockerContainer(lifecycleEnvironment(), context)).rejects.toThrow(
            "ContainerLifecycleError:unsupported-topology: This Docker engine (rootless) cannot enforce the CPU, memory limits in the environment's budget. Nothing was created.",
          );
          expect(await log.read()).not.toMatch(/^(create|network create|volume create) /m);
        },
      );
      // The capacity probe fails after the topology probe saw a rootless
      // daemon: support is unknown, so the budget is still not passed through.
      resetResourceCaches();
      resetDockerTopologyCache();
      await withDockerScript(
        `#!/bin/sh
printf '%s\\n' "$*" >> "$FAKE_DOCKER_LOG"
case "$1" in
  context) printf 'unix:///run/user/1000/docker.sock\\n' ;;
  info) [ "$3" = '{{json .}}' ] && exit 1; printf '%s\\n' '${info}' ;;
esac
`,
        async (log) => {
          await expect(createDockerContainer(lifecycleEnvironment(), context)).rejects.toThrow(
            "ContainerLifecycleError:daemon-unavailable: Docker runs rootless",
          );
          expect(await log.read()).not.toMatch(/^(create|network create|volume create) /m);
        },
      );
    } finally {
      resetResourceCaches();
    }
  });

  test("with no budget set a new runtime gets the built-in default, minus axes the daemon cannot enforce", async () => {
    const dir = await tempDir("ork-default-budget-");
    cleanup.push(dir);
    const { context } = memoryLifecycleContext([lifecycleEnvironment()], dir);
    Object.assign(context.storage, {
      getProject: async () => ({
        id: "project-1",
        gitUrl: "https://github.com/example/project.git",
        localPath: null,
      }),
      loadConfig: async () => ({
        version: "1.0.0",
        global: { allowedDomains: [] },
        repositories: {},
      }),
    });
    const { createDockerContainer } = await import("../src/core/commands/containers");
    const { resetResourceCaches } = await import("../src/core/containers/resources");
    const daemon = (extra: Record<string, unknown>) =>
      JSON.stringify({
        OSType: "linux",
        OperatingSystem: "Ubuntu 24.04",
        Architecture: "x86_64",
        ServerVersion: "29.9.2",
        CgroupVersion: "2",
        CpuCfsQuota: true,
        MemoryLimit: true,
        PidsLimit: true,
        NCPU: 12,
        MemTotal: 32 * 1024 ** 3,
        ...extra,
      });
    const tar = await tarOf("image-manifest.json", validManifest());
    const script = (info: string, endpoint: string) => `#!/bin/sh
printf '%s\\n' "$*" >> "$FAKE_DOCKER_LOG"
case "$1" in
  context) printf '${endpoint}\\n' ;;
  info) printf '%s\\n' '${info}' ;;
  cp) cat '${tar}' ;;
esac
`;
    const createLine = async (log: { read: () => Promise<string> }) =>
      (await log.read()).split("\n").find((line) => line.startsWith("create --name")) ?? "";
    try {
      resetResourceCaches();
      await withDockerScript(
        script(
          daemon({ SecurityOptions: ["name=seccomp,profile=builtin"] }),
          "unix:///var/run/docker.sock",
        ),
        async (log) => {
          await createDockerContainer(lifecycleEnvironment(), context, {
            imageId: IMAGE_ID,
          }).catch(() => undefined);
          const line = await createLine(log);
          expect(line).toContain("--memory 8192m --memory-swap 8192m --pids-limit 4096");
          expect(line).toContain("--shm-size 1024m");
          expect(line).not.toContain("--cpus");
        },
      );
      // Rootless without delegation: the explicit budget above is refused,
      // but the default is not; it creates with nothing claimed.
      resetResourceCaches();
      resetDockerTopologyCache();
      await withDockerScript(
        script(
          daemon({
            SecurityOptions: ["name=seccomp,profile=builtin", "name=rootless", "name=cgroupns"],
            CgroupDriver: "none",
            CpuCfsQuota: false,
            MemoryLimit: false,
            PidsLimit: false,
          }),
          "unix:///run/user/1000/docker.sock",
        ),
        async (log) => {
          await createDockerContainer(lifecycleEnvironment(), context, {
            imageId: IMAGE_ID,
          }).catch(() => undefined);
          const line = await createLine(log);
          expect(line).toContain("--shm-size 1024m");
          expect(line).not.toMatch(/--memory|--pids-limit|--cpus/);
        },
      );
    } finally {
      resetResourceCaches();
      resetDockerTopologyCache();
    }
  });
});

describe("pinned image identity", () => {
  test("a policy 3 image creates a labelled tuple-aware container with the configured entries", async () => {
    const dir = await tempDir("ork-policy3-create-");
    cleanup.push(dir);
    const entries = ["github.com:80", "service.example:443/udp", "service.example:5432"];
    const environment = lifecycleEnvironment({ allowedDomains: entries });
    const { context } = memoryLifecycleContext([environment], dir);
    Object.assign(context, { runtimeFlavor: "agent-test", credentialSources: new Set() });
    Object.assign(context.storage, {
      getProject: async () => ({
        id: "project-1",
        gitUrl: "https://example.invalid/project.git",
        localPath: null,
      }),
      loadConfig: async () => ({
        version: "1.0.0",
        global: { enabledAgentPlatforms: [] },
        repositories: {},
      }),
    });
    // Seed locally so creation is deterministic and makes no external request.
    await fs.writeFile(
      path.join(dir, "github-ranges.txt"),
      "# github-ranges fixture\n203.0.113.0/24\n",
    );
    const tar = await tarOf(
      "image-manifest.json",
      validManifest({
        capabilities: { "network-policy": 3, "network-refresh": 1, "staged-inputs": 2 },
      }),
    );
    const { createDockerContainer } = await import("../src/core/commands/containers");
    const originalPolicy = process.env.ORKESTRATOR_NETWORK_POLICY;
    delete process.env.ORKESTRATOR_NETWORK_POLICY;
    try {
      await withDockerScript(
        `#!/bin/sh
printf '%s\\n' "$*" >> "$FAKE_DOCKER_LOG"
case "$1" in
  context) printf 'unix:///var/run/docker.sock\\n' ;;
  info) printf '{"OSType":"linux","OperatingSystem":"Debian","Architecture":"x86_64","SecurityOptions":[]}\\n' ;;
  create) printf 'created-policy3\\n' ;;
  cp) cat '${tar}' ;;
  network) [ "$2" = inspect ] && { echo "network not found" >&2; exit 1; }; exit 0 ;;
esac
`,
        async (log) => {
          expect(await createDockerContainer(environment, context, { imageId: IMAGE_ID })).toBe(
            "created-policy3",
          );
          const create = (await log.read())
            .split("\n")
            .find((line) => line.startsWith("create --name"));
          expect(create).toContain("--label orkestrator-network-policy=3");
          expect(create).toContain("-e ORKESTRATOR_NETWORK_POLICY=3");
          expect(create).toContain(`-e ALLOWED_DOMAINS=${entries.join(",")}`);
          expect(create).toContain("--network ork-");
        },
      );
    } finally {
      if (originalPolicy === undefined) delete process.env.ORKESTRATOR_NETWORK_POLICY;
      else process.env.ORKESTRATOR_NETWORK_POLICY = originalPolicy;
    }
  });

  test("a capable image ignores the retired host-mount and shared-bridge opt-outs", async () => {
    const dir = await tempDir("ork-retired-switches-");
    cleanup.push(dir);
    const environment = lifecycleEnvironment();
    const { context } = memoryLifecycleContext([environment], dir);
    Object.assign(context, { runtimeFlavor: "agent-test", credentialSources: new Set() });
    Object.assign(context.storage, {
      getProject: async () => ({
        id: "project-1",
        gitUrl: "https://example.invalid/project.git",
        localPath: null,
      }),
      loadConfig: async () => ({
        version: "1.0.0",
        global: { enabledAgentPlatforms: [] },
        repositories: {},
      }),
    });
    await fs.writeFile(
      path.join(dir, "github-ranges.txt"),
      "# github-ranges fixture\n203.0.113.0/24\n",
    );
    const tar = await tarOf(
      "image-manifest.json",
      validManifest({
        capabilities: { "network-policy": 3, "network-refresh": 1, "staged-inputs": 2 },
      }),
    );
    const { createDockerContainer } = await import("../src/core/commands/containers");
    const saved = {
      ORKESTRATOR_NETWORK_POLICY: process.env.ORKESTRATOR_NETWORK_POLICY,
      ORKESTRATOR_PORTABLE_INPUTS: process.env.ORKESTRATOR_PORTABLE_INPUTS,
    };
    process.env.ORKESTRATOR_NETWORK_POLICY = "1";
    process.env.ORKESTRATOR_PORTABLE_INPUTS = "host-mounts";
    const diagnostics: LogRecord[] = [];
    configureLogger({
      level: "warn",
      sink: ({ record }) => {
        if (record?.event === "capabilities.staging-failed") diagnostics.push(record);
      },
    });
    try {
      await withDockerScript(
        `#!/bin/sh
printf '%s\\n' "$*" >> "$FAKE_DOCKER_LOG"
case "$1" in
  context) printf 'unix:///var/run/docker.sock\\n' ;;
  info) printf '{"OSType":"linux","OperatingSystem":"Debian","Architecture":"x86_64","SecurityOptions":[]}\\n' ;;
  create) printf 'created-retired\\n' ;;
  cp) cat '${tar}' ;;
  network) [ "$2" = inspect ] && { echo "network not found" >&2; exit 1; }; exit 0 ;;
esac
`,
        async (log) => {
          for (const phase of ["prepare", "write"] as const) {
            const fail = () => {
              throw new Error("fixture details stay out of the log");
            };
            Object.assign(context, {
              capabilities: {
                prepareContainerStaging: async () => {
                  if (phase === "prepare") fail();
                  return { stage: async () => fail() };
                },
              },
            });
            expect(await createDockerContainer(environment, context, { imageId: IMAGE_ID })).toBe(
              "created-retired",
            );
          }
          expect(diagnostics.map((entry) => entry.fields?.phase)).toEqual(["prepare", "write"]);
          expect(JSON.stringify(diagnostics)).not.toContain("fixture details stay out of the log");
          const create = (await log.read())
            .split("\n")
            .find((line) => line.startsWith("create --name"));
          expect(create).toContain("--label orkestrator-network-policy=3");
          expect(create).toContain("--network ork-");
          expect(create).toContain("--label orkestrator-inputs-revision=");
        },
      );
    } finally {
      resetLogger();
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });

  test("a restricted runtime on a gateway image joins its egress gateway with no capability", async () => {
    const dir = await tempDir("ork-egress-gateway-");
    cleanup.push(dir);
    const environment = lifecycleEnvironment({
      portMappings: [{ containerPort: 3000, hostPort: 3000, protocol: "tcp" }],
    });
    const { context } = memoryLifecycleContext([environment], dir);
    Object.assign(context, { runtimeFlavor: "agent-test", credentialSources: new Set() });
    Object.assign(context.storage, {
      getProject: async () => ({
        id: "project-1",
        gitUrl: "https://example.invalid/project.git",
        localPath: null,
      }),
      loadConfig: async () => ({
        version: "1.0.0",
        global: { enabledAgentPlatforms: [], allowedDomains: ["one.example"] },
        repositories: {},
      }),
    });
    await fs.writeFile(
      path.join(dir, "github-ranges.txt"),
      "# github-ranges fixture\n203.0.113.0/24\n",
    );
    const tar = await tarOf(
      "image-manifest.json",
      validManifest({
        capabilities: {
          "network-policy": 3,
          "network-refresh": 1,
          "staged-inputs": 2,
          "egress-gateway": 1,
        },
      }),
    );
    const gatewayId = "d".repeat(64);
    const { createDockerContainer } = await import("../src/core/commands/containers");
    const script = (workloadCreate: string) => `#!/bin/sh
printf '%s\\n' "$*" >> "$FAKE_DOCKER_LOG"
case "$1" in
  context) printf 'unix:///var/run/docker.sock\\n' ;;
  info) printf '{"OSType":"linux","OperatingSystem":"Debian","Architecture":"x86_64","MemoryLimit":true,"PidsLimit":true,"SecurityOptions":[]}\\n' ;;
  create)
    case "$*" in
      *"--entrypoint /usr/local/bin/orkestrator-egress-gateway"*) printf '${gatewayId}\\n' ;;
      *) ${workloadCreate} ;;
    esac ;;
  inspect)
    case "$*" in
      *"{{.Id}}"*) printf '${gatewayId}\\ttrue\\t2026-10-25T10:00:00Z\\towner\\tegress-gateway\\tworkload\\tenv\\n' ;;
      *"{{.State.Running}}"*) printf 'false\\t2026-10-25T11:00:00Z\\n' ;;
      *) echo 'Unexpected inspection' >&2; exit 1 ;;
    esac ;;
  exec) printf '{"state":"applied"}' ;;
  ps) case "$*" in *orkestrator-operation-id=*) printf 'reconciled-workload\\t1\\n' ;; esac ;;
  cp) cat '${tar}' ;;
  network) [ "$2" = inspect ] && { echo "network not found" >&2; exit 1; }; exit 0 ;;
esac
`;
    const saved = process.env.ORKESTRATOR_EGRESS;
    const originalPlatform = Object.getOwnPropertyDescriptor(process, "platform")!;
    // This fixture describes a local Linux Engine, including its explicit
    // host alias. Simulate the host too when the suite runs on macOS.
    Object.defineProperty(process, "platform", { configurable: true, value: "linux" });
    try {
      delete process.env.ORKESTRATOR_EGRESS;
      resetNetworkOwnerCache();
      await withDockerScript(script("printf 'created-workload\\n'"), async (log) => {
        expect(await createDockerContainer(environment, context, { imageId: IMAGE_ID })).toBe(
          "created-workload",
        );
        const lines = (await log.read()).split("\n");
        const creates = lines.filter((line) => line.startsWith("create --name ork-"));
        // The seed directory is bound into the gateway, never copied in: a
        // copy into a container that is not running is what a rootless
        // daemon refused (to-do 7549 task 2).
        expect(lines.some((line) => line.endsWith(":/etc/orkestrator-seed"))).toBe(false);
        expect(creates).toHaveLength(2);
        const [gateway, workload] = creates as [string, string];
        // The gateway owns the namespace: capability, network, IPv6 setting,
        // published ports and policy.
        expect(gateway).toMatch(/--name ork-[0-9a-f]{16}-env-lifecycle-egress /);
        expect(gateway).toContain("--label orkestrator-resource-role=egress-gateway");
        expect(gateway).toContain("--label orkestrator-egress-environment=env-lifecycle");
        expect(gateway).toMatch(
          /--label orkestrator-egress-workload=ork-[0-9a-f]{16}-env-lifecycle /,
        );
        expect(gateway).not.toContain("--label app=");
        expect(gateway).not.toContain("--label environment-id=");
        expect(gateway).toContain("--entrypoint /usr/local/bin/orkestrator-egress-gateway");
        expect(gateway).toContain("--cap-add NET_ADMIN");
        expect(gateway).toContain("--tmpfs /run:rw,nosuid,nodev,mode=0755");
        expect(gateway).toContain("--network ork-");
        expect(gateway).toContain("--sysctl net.ipv6.conf.all.disable_ipv6=1");
        expect(gateway).toContain(
          `--mount type=bind,src=${githubRangesSeedDirectory(dir)},dst=/etc/orkestrator-seed,readonly`,
        );
        if (process.platform === "linux") {
          expect(gateway).toContain("--add-host host.docker.internal:host-gateway");
        } else {
          expect(gateway).not.toContain("--add-host host.docker.internal:");
        }
        expect(gateway).toContain("-p 127.0.0.1:3000:3000/tcp");
        expect(gateway).toContain("-p 127.0.0.1::4097/tcp");
        expect(gateway).toContain("-e NETWORK_MODE=restricted");
        expect(gateway).toContain("-e ALLOWED_DOMAINS=one.example");
        expect(gateway).toContain("-e ORKESTRATOR_NETWORK_POLICY=3");
        expect(gateway).toMatch(/-e ORKESTRATOR_INGRESS_PORTS=3000,4097,/);
        // OpenCode 1.x's retired port is no longer published; 2.x's is.
        expect(gateway).not.toContain("::4096/tcp");
        expect(gateway).toContain("-p 127.0.0.1::4102/tcp");
        // The workload joins it by id and holds nothing of the namespace.
        expect(workload).toContain(`--network container:${gatewayId}`);
        expect(workload).toMatch(
          /--label orkestrator-egress-gateway=ork-[0-9a-f]{16}-env-lifecycle-egress /,
        );
        expect(workload).toContain("-e ORKESTRATOR_EGRESS=gateway");
        expect(workload).toContain("--label orkestrator-network-policy=3");
        expect(workload).not.toContain("NET_ADMIN");
        expect(workload).not.toContain(" -p ");
        expect(workload).not.toContain("--sysctl");
        expect(workload).not.toContain("--add-host");
        expect(workload).not.toContain("github-ranges");
        expect(await egressGatewayOf("created-workload")).toBe(gatewayId);
        expect(await prepareEgressGatewayForStart("created-workload")).toBe("ready");
        expect(await log.read()).not.toContain("{{.HostConfig.NetworkMode}}");
      });

      // A lost create reply is reconciled by operation identity and caches the same owner.
      resetNetworkOwnerCache();
      await withDockerScript(script("echo 'create reply lost' >&2; exit 1"), async (log) => {
        expect(
          await createDockerContainer(environment, context, {
            imageId: IMAGE_ID,
            operationId: "0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b",
            runtimeGeneration: 1,
          }),
        ).toBe("reconciled-workload");
        expect(await egressGatewayOf("reconciled-workload")).toBe(gatewayId);
        expect(await prepareEgressGatewayForStart("reconciled-workload")).toBe("ready");
        const calls = await log.read();
        expect(calls).toContain("orkestrator-operation-id=0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b");
        expect(calls).not.toContain("{{.HostConfig.NetworkMode}}");
        expect(calls).not.toContain(`rm -f ${gatewayId}`);
      });

      // A workload Docker certainly did not create takes its gateway with it.
      resetNetworkOwnerCache();
      await withDockerScript(
        script("echo 'Error response from daemon: invalid' >&2; exit 1"),
        async (log) => {
          await expect(
            createDockerContainer(environment, context, { imageId: IMAGE_ID }),
          ).rejects.toThrow();
          expect(await log.read()).toContain(`rm -f ${gatewayId}`);
        },
      );

      // The retired rollout cap no longer moves the firewall into the workload.
      process.env.ORKESTRATOR_EGRESS = "in-container";
      resetNetworkOwnerCache();
      await withDockerScript(script("printf 'created-workload\\n'"), async (log) => {
        await createDockerContainer(environment, context, { imageId: IMAGE_ID });
        const creates = (await log.read())
          .split("\n")
          .filter((line) => line.startsWith("create --name ork-"));
        expect(creates).toHaveLength(2);
        expect(creates[0]).toContain("--cap-add NET_ADMIN");
        expect(creates[1]).toContain(`--network container:${gatewayId}`);
        expect(creates[1]).toContain("-e ORKESTRATOR_EGRESS=gateway");
        expect(creates[1]).not.toContain("NET_ADMIN");
      });

      // An image without the gateway keeps the firewall in the workload.
      delete process.env.ORKESTRATOR_EGRESS;
      resetNetworkOwnerCache();
      const noGatewayImage = `sha256:${"e".repeat(64)}`;
      const noGatewayTar = await tarOf(
        "image-manifest.json",
        validManifest({
          capabilities: { "network-policy": 3, "network-refresh": 1, "staged-inputs": 2 },
        }),
      );
      await withDockerScript(
        script("printf 'created-workload\\n'").replace(`cat '${tar}'`, `cat '${noGatewayTar}'`),
        async (log) => {
          await createDockerContainer(environment, context, { imageId: noGatewayImage });
          const lines = (await log.read()).split("\n");
          const creates = lines.filter((line) => line.startsWith("create --name ork-"));
          expect(creates).toHaveLength(1);
          // The workload runs the firewall, so it binds the seed directory.
          expect(creates[0]).toContain(
            `--mount type=bind,src=${githubRangesSeedDirectory(dir)},dst=/etc/orkestrator-seed,readonly`,
          );
          expect(lines.some((line) => line.endsWith(":/etc/orkestrator-seed"))).toBe(false);
          expect(creates[0]).toContain("--cap-add NET_ADMIN");
          expect(creates[0]).toContain("--network ork-");
          expect(creates[0]).toContain("-p 127.0.0.1::4097/tcp");
          expect(creates[0]).not.toContain("ORKESTRATOR_EGRESS");
          expect(await egressGatewayOf("created-workload")).toBeNull();
          expect(await prepareEgressGatewayForStart("created-workload")).toBe("none");
          expect(await log.read()).not.toContain("{{.HostConfig.NetworkMode}}");
        },
      );
    } finally {
      Object.defineProperty(process, "platform", originalPlatform);
      if (saved === undefined) delete process.env.ORKESTRATOR_EGRESS;
      else process.env.ORKESTRATOR_EGRESS = saved;
    }
  });

  test.each(["rootless", "portable"])("%s pins the verified host alias", async (mode) => {
    const dir = await tempDir("ork-rootless-alias-");
    cleanup.push(dir);
    const environment = lifecycleEnvironment();
    const { context } = memoryLifecycleContext([environment], dir);
    const resolved: number[] = [];
    Object.assign(context, {
      runtimeFlavor: "agent-test",
      credentialSources: new Set(),
      containerHostReachability: {
        resolveContainerHostAddress: async () => {
          resolved.push(1);
          return "10.0.2.2";
        },
      },
    });
    Object.assign(context.storage, {
      getProject: async () => ({
        id: "project-1",
        gitUrl: "https://example.invalid/project.git",
        localPath: null,
      }),
      loadConfig: async () => ({
        version: "1.0.0",
        global: { enabledAgentPlatforms: [] },
        repositories: {},
      }),
    });
    await fs.writeFile(
      path.join(dir, "github-ranges.txt"),
      "# github-ranges fixture\n203.0.113.0/24\n",
    );
    const tar = await tarOf(
      "image-manifest.json",
      validManifest({
        capabilities: { "network-policy": 3, "network-refresh": 1, "staged-inputs": 2 },
      }),
    );
    const { createDockerContainer } = await import("../src/core/commands/containers");
    resetDockerTopologyCache();
    const originalPlatform = Object.getOwnPropertyDescriptor(process, "platform")!;
    Object.defineProperty(process, "platform", { configurable: true, value: "linux" });
    const previous = process.env.ORKESTRATOR_PORTABLE_WORKER;
    process.env.ORKESTRATOR_PORTABLE_WORKER = mode === "portable" ? "1" : "0";
    try {
      await withDockerScript(
        `#!/bin/sh
printf '%s\\n' "$*" >> "$FAKE_DOCKER_LOG"
case "$1" in
  context) printf 'unix:///run/user/1000/docker.sock\\n' ;;
  info) printf '{"OSType":"linux","OperatingSystem":"Arch Linux","Architecture":"x86_64","SecurityOptions":["name=seccomp,profile=builtin",${mode === "rootless" ? '"name=rootless",' : ""}"name=cgroupns"]}\\n' ;;
  create) printf 'created-rootless\\n' ;;
  cp) cat '${tar}' ;;
  network) [ "$2" = inspect ] && { echo "network not found" >&2; exit 1; }; exit 0 ;;
esac
`,
        async (log) => {
          await createDockerContainer(environment, context, { imageId: IMAGE_ID });
          const create = (await log.read())
            .split("\n")
            .find((line) => line.startsWith("create --name"));
          if (process.platform === "linux") {
            expect(create).toContain("--add-host host.docker.internal:10.0.2.2");
            expect(resolved).toHaveLength(1);
          } else {
            expect(create).not.toContain("--add-host host.docker.internal:");
            expect(resolved).toHaveLength(0);
          }
          expect(create).not.toContain("host-gateway");
        },
      );
    } finally {
      if (previous === undefined) delete process.env.ORKESTRATOR_PORTABLE_WORKER;
      else process.env.ORKESTRATOR_PORTABLE_WORKER = previous;
      Object.defineProperty(process, "platform", originalPlatform);
      resetDockerTopologyCache();
    }
  });

  test("a create uses the id resolved at admission even after the tag moves", async () => {
    const dir = await tempDir("ork-pinned-image-");
    cleanup.push(dir);
    const { context } = memoryLifecycleContext([lifecycleEnvironment()], dir);
    Object.assign(context.storage, {
      getProject: async () => ({
        id: "project-1",
        name: "Project",
        gitUrl: "https://github.com/example/project.git",
        localPath: null,
        addedAt: new Date(0).toISOString(),
        order: 0,
      }),
      loadConfig: async () => ({
        version: "1.0.0",
        global: { allowedDomains: [] },
        repositories: {},
      }),
    });
    const { createDockerContainer } = await import("../src/core/commands/containers");
    const retagged = `sha256:${"e".repeat(64)}`;
    const tar = await tarOf("image-manifest.json", validManifest());
    await withDockerScript(
      `#!/bin/sh
printf '%s\\n' "$*" >> "$FAKE_DOCKER_LOG"
case "$1" in
  context) printf 'unix:///var/run/docker.sock\\n' ;;
  info) printf '{"OSType":"linux","OperatingSystem":"Debian","Architecture":"x86_64","ServerVersion":"29.7.2","SecurityOptions":[]}\\n' ;;
  image) printf '%s\\t[]\\tamd64\\n' '${retagged}' ;;
  create) printf 'created-from-pinned\\n' ;;
  cp) cat '${tar}' ;;
esac
`,
      async (log) => {
        await createDockerContainer(lifecycleEnvironment(), context, {
          imageId: IMAGE_ID,
          operationId: "0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b",
          runtimeGeneration: 2,
        });
        const create = (await log.read())
          .split("\n")
          .find((line) => line.startsWith("create --name"));
        expect(create?.endsWith(IMAGE_ID)).toBe(true);
        expect(create).not.toContain(retagged);
        expect(create).toContain("orkestrator-runtime-generation=2");
        expect(create).toContain("orkestrator-operation-id=0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b");
        expect(create).toMatch(/--name ork-[0-9a-f]{16}-env-lifecycle-g2 /);
        // Restricted runtimes get the capability the firewall needs...
        expect(create).toContain("--cap-add NET_ADMIN");
        await fs.writeFile(log.path, "");
        await createDockerContainer(lifecycleEnvironment({ networkAccessMode: "full" }), context, {
          imageId: IMAGE_ID,
          runtimeGeneration: 3,
        });
        const full = (await log.read())
          .split("\n")
          .find((line) => line.startsWith("create --name"));
        // ...and full access, which never runs it, does not.
        expect(full).toBeTruthy();
        expect(full).not.toContain("NET_ADMIN");
      },
    );
  });
});

describe("registry digests", () => {
  test("a local build's repo digest is not reported as a registry digest", async () => {
    await withDockerScript(
      `#!/bin/sh
case "$*" in
  *local-only*) printf '%s\\t["local-only@${IMAGE_ID}"]\\tamd64\\n' '${IMAGE_ID}' ;;
  *) printf '%s\\t["local-only@${IMAGE_ID}","ghcr.io/owner/repo@${DIGEST}"]\\tarm64\\n' '${IMAGE_ID}' ;;
esac
`,
      async () => {
        expect(await resolveDockerImage("local-only:latest")).toMatchObject({
          registryDigest: null,
        });
        expect(await resolveDockerImage("ghcr.io/owner/repo:2.17.0")).toMatchObject({
          registryDigest: DIGEST,
          architecture: "arm64",
        });
      },
    );
  });
});

describe("manifest versions come from the installed binaries", () => {
  test("a CLI's reported version must match the image's pin", () => {
    expect(reportedVersion("2.1.280 (Claude Code)")).toBe("2.1.280");
    expect(reportedVersion("codex-cli 0.155.1")).toBe("0.155.1");
    expect(reportedVersion("grok 1.0.41 (4220f3b224a6)")).toBe("1.0.41");
    expect(reportedVersion("Version 1.63.0")).toBe("1.63.0");
    expect(verifiedAgentVersion("node", "24.21.0", () => "v24.21.0\n")).toBe("24.21.0");
    expect(() => verifiedAgentVersion("claude", "2.1.280", () => "2.1.279 (Claude Code)")).toThrow(
      "claude reports 2.1.279; the image pins 2.1.280",
    );
    expect(() => verifiedAgentVersion("pi", "0.87.0", () => null)).toThrow("no version");
    // Unpinned: whatever is installed, or unknown.
    expect(verifiedAgentVersion("x", "unknown", () => "x 3.2.1")).toBe("3.2.1");
    expect(verifiedAgentVersion("x", "unknown", () => null)).toBe("unknown");
  });
});

describe("storage formats an image may write", () => {
  test("volume storage needs the image to declare it writes every role's current version", async () => {
    const { imageWritesVolumeStorage } = await import("../src/core/containers/image");
    const both = { read: [1], write: [1] };
    expect(imageWritesVolumeStorage({ workspace: both, "provider-state": both })).toBe(true);
    expect(imageWritesVolumeStorage({ workspace: both })).toBe(false);
    expect(
      imageWritesVolumeStorage({ workspace: both, "provider-state": { read: [1], write: [] } }),
    ).toBe(false);
    expect(imageWritesVolumeStorage({})).toBe(false);
    expect(imageWritesVolumeStorage(null)).toBe(false);
  });
});
