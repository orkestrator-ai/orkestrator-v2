import { afterEach, describe, expect, test } from "bun:test";
import { promises as fs } from "node:fs";
import {
  builtInResourceDefault,
  parseResourceLimits,
} from "@orkestrator/protocol/container-resources";
import { captureLogs } from "@orkestrator/protocol/testing/log-capture";
import {
  dockerCapacity,
  dockerAdmissionCapacity,
  logDriverArguments,
  environmentResourcePolicy,
  parseAppliedLimits,
  parseDockerInfo,
  parseMemorySize,
  parseStatsLine,
  parseSystemDf,
  refuseUnenforceableLimits,
  resetResourceCaches,
  resolveResourceLimits,
  resourceArguments,
  sampleContainerUsage,
  sharedMemoryMiB,
  updateEnvironmentResources,
} from "../src/core/containers/resources";
import { detectDockerTopology, resetDockerTopologyCache } from "../src/core/containers/image";
import { dockerOwnerNamespace } from "../src/core/containers/ownership";
import { workerCapacity } from "../src/core/containers/worker-capacity";
import type { Environment } from "../src/core/models";
import {
  lifecycleEnvironment,
  memoryLifecycleContext,
  tempDir,
  withDockerScript,
} from "./container-lifecycle-fixtures";

const cleanup: string[] = [];
afterEach(async () => {
  resetResourceCaches();
  resetDockerTopologyCache();
  await Promise.all(cleanup.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

describe("resource limits", () => {
  test("portable capacity follows the shared cgroup before sizing defaults", async () => {
    const root = await tempDir("ork-worker-cgroup-");
    cleanup.push(root);
    const daemon = parseDockerInfo(JSON.stringify({ NCPU: 18, MemTotal: 46 * 1024 ** 3 }));
    await fs.writeFile(`${root}/cgroup.controllers`, "cpu memory pids");
    await fs.writeFile(`${root}/cgroup`, "0::/\n");
    await fs.writeFile(`${root}/cpu.max`, "200000 100000\n");
    await fs.writeFile(`${root}/memory.max`, "4294967296\n");
    await fs.writeFile(`${root}/pids.max`, "4096\n");
    const limited = await workerCapacity(daemon, root, root);
    expect(limited).toMatchObject({
      cpus: 2,
      memoryBytes: 4 * 1024 ** 3,
      workerLimits: { cpus: 2, memoryBytes: 4 * 1024 ** 3, pids: 4096 },
    });
    expect(builtInResourceDefault(limited).limits.memoryMiB).toBe(3072);
    await fs.writeFile(`${root}/cpu.max`, "max 100000");
    await fs.writeFile(`${root}/memory.max`, "max");
    await fs.writeFile(`${root}/pids.max`, "max");
    expect(await workerCapacity(daemon, root, root)).toMatchObject({
      cpus: 18,
      memoryBytes: daemon.memoryBytes,
      workerLimits: { cpus: null, memoryBytes: null, pids: null },
    });
    await fs.writeFile(`${root}/cpu.max`, "50000 100000");
    await fs.rm(`${root}/memory.max`);
    expect(await workerCapacity(daemon, root, root)).toMatchObject({
      cpus: 0.5,
      memoryBytes: null,
    });
  });

  test("host cgroup namespace resolves the mounted subtree and each tightest ancestor", async () => {
    const root = await tempDir("ork-worker-host-");
    cleanup.push(root);
    const daemon = parseDockerInfo(JSON.stringify({ NCPU: 18, MemTotal: 46 * 1024 ** 3 }));
    await fs.mkdir(`${root}/pool/worker`, { recursive: true });
    await fs.writeFile(`${root}/cgroup.controllers`, "cpu memory pids");
    await fs.writeFile(`${root}/cpu.max`, "max 100000");
    await fs.writeFile(`${root}/pool/cpu.max`, "150000 100000");
    await fs.writeFile(`${root}/pool/memory.max`, "4294967296");
    await fs.writeFile(`${root}/pool/pids.max`, "8192");
    await fs.writeFile(`${root}/pool/worker/cpu.max`, "200000 100000");
    await fs.writeFile(`${root}/pool/worker/memory.max`, "max");
    await fs.writeFile(`${root}/pool/worker/pids.max`, "512");
    for (const mount of ["/", "/slice"]) {
      await fs.writeFile(
        `${root}/mountinfo`,
        `42 1 0:2 ${mount} /sys/fs/cgroup ro - cgroup2 cgroup rw\n`,
      );
      await fs.writeFile(`${root}/cgroup`, `0::${mount === "/" ? "" : mount}/pool/worker\n`);
      const capacity = await workerCapacity(daemon, root, root);
      expect(capacity).toMatchObject({
        cpus: 1.5,
        memoryBytes: 4294967296,
        workerLimits: { cpus: 1.5, memoryBytes: 4294967296, pids: 512 },
      });
      expect(builtInResourceDefault(capacity).limits.memoryMiB).toBe(3072);
    }
    for (const membership of ["0::/outside", "0::/slice/../pool", "invalid"]) {
      await fs.writeFile(`${root}/cgroup`, membership);
      const capacity = await workerCapacity(daemon, root, root);
      expect(capacity.workerLimits).toEqual({});
      expect(capacity.cpus).toBeNull();
      expect(capacity.memoryBytes).toBeNull();
    }
  });

  test("portable cgroup v1 accepts unlimited values and cannot inflate daemon totals", async () => {
    const root = await tempDir("ork-worker-v1-");
    cleanup.push(root);
    const daemon = parseDockerInfo(JSON.stringify({ NCPU: 4, MemTotal: 8 * 1024 ** 3 }));
    await fs.mkdir(`${root}/cpu`);
    await fs.mkdir(`${root}/memory`);
    await fs.writeFile(`${root}/cpu/cpu.cfs_quota_us`, "-1");
    await fs.writeFile(`${root}/cpu/cpu.cfs_period_us`, "100000");
    await fs.writeFile(`${root}/memory/memory.limit_in_bytes`, "9223372036854771712");
    expect(await workerCapacity(daemon, root)).toMatchObject({
      cpus: 4,
      memoryBytes: daemon.memoryBytes,
      workerLimits: { cpus: null, memoryBytes: null },
    });
    await fs.writeFile(`${root}/cpu/cpu.cfs_quota_us`, "600000");
    await fs.writeFile(`${root}/memory/memory.limit_in_bytes`, "4294967296");
    expect(await workerCapacity(daemon, root)).toMatchObject({ cpus: 4, memoryBytes: 4294967296 });
  });

  test("validates bounds and units; null is explicitly unrestricted", () => {
    expect(parseResourceLimits({ cpus: 2.333, memoryMiB: 4096, pids: 1024 })).toEqual({
      ok: true,
      limits: { cpus: 2.33, memoryMiB: 4096, pids: 1024 },
    });
    expect(parseResourceLimits({ cpus: null })).toEqual({
      ok: true,
      limits: { cpus: null, memoryMiB: null, pids: null },
    });
    expect(parseResourceLimits({ cpus: 0 })).toMatchObject({ ok: false, field: "cpus" });
    expect(parseResourceLimits({ memoryMiB: 100 })).toMatchObject({
      ok: false,
      field: "memoryMiB",
    });
    expect(parseResourceLimits({ memoryMiB: 1024.5 })).toMatchObject({ ok: false });
    expect(parseResourceLimits({ pids: Number.POSITIVE_INFINITY })).toMatchObject({ ok: false });
    expect(parseResourceLimits({ pids: "1024" })).toMatchObject({ ok: false, field: "pids" });
  });

  const enforcing = {
    memoryBytes: 32 * 1024 ** 3,
    rootless: false,
    support: { cpuQuota: true, memoryLimit: true, pidsLimit: true },
  };

  test("an environment override wins, then Settings, then the built-in default", () => {
    const global = { containerResourceLimits: { cpus: 2, memoryMiB: 4096, pids: null } };
    expect(resolveResourceLimits({}, {}, enforcing)).toEqual({
      limits: { cpus: null, memoryMiB: 8192, pids: 4096 },
      source: "default",
      unenforced: [],
    });
    expect(resolveResourceLimits({}, global, enforcing).source).toBe("global");
    expect(
      resolveResourceLimits(
        { containerResourceLimits: { cpus: 1, memoryMiB: null, pids: 512 } },
        global,
        enforcing,
      ),
    ).toEqual({
      limits: { cpus: 1, memoryMiB: null, pids: 512 },
      source: "environment",
      unenforced: [],
    });
    // All-null limits are an explicit opt-out, at either level.
    const unrestricted = { cpus: null, memoryMiB: null, pids: null };
    expect(resolveResourceLimits({}, { containerResourceLimits: unrestricted }, enforcing)).toEqual(
      { limits: unrestricted, source: "global", unenforced: [] },
    );
    expect(
      resolveResourceLimits({ containerResourceLimits: unrestricted }, {}, enforcing).limits,
    ).toEqual(unrestricted);
  });

  test("the built-in default caps memory at three quarters of the daemon", () => {
    // Docker Desktop's default 8 GB VM (7.75 GiB reported).
    expect(builtInResourceDefault({ ...enforcing, memoryBytes: 8317267968 }).limits).toEqual({
      cpus: null,
      memoryMiB: 5888,
      pids: 4096,
    });
    expect(builtInResourceDefault({ ...enforcing, memoryBytes: null }).limits.memoryMiB).toBe(8192);
    // Never below the smallest accepted limit.
    expect(
      builtInResourceDefault({ ...enforcing, memoryBytes: 256 * 1024 ** 2 }).limits.memoryMiB,
    ).toBe(512);
  });

  test("the built-in default leaves off what the daemon cannot enforce, and says so", () => {
    expect(
      builtInResourceDefault({
        ...enforcing,
        support: { cpuQuota: true, memoryLimit: false, pidsLimit: true },
      }),
    ).toEqual({ limits: { cpus: null, memoryMiB: null, pids: 4096 }, unenforced: ["memoryMiB"] });
    // Rootless with unknown support (no delegation reported): nothing is claimed.
    const rootless = {
      ...enforcing,
      rootless: true,
      support: { cpuQuota: null, memoryLimit: null, pidsLimit: null },
    };
    expect(builtInResourceDefault(rootless)).toEqual({
      limits: { cpus: null, memoryMiB: null, pids: null },
      unenforced: ["memoryMiB", "pids"],
    });
    // Unknown support on a rootful daemon is trusted, as for explicit budgets.
    expect(builtInResourceDefault({ ...rootless, rootless: false }).limits).toEqual({
      cpus: null,
      memoryMiB: 8192,
      pids: 4096,
    });
    // The default is never refused, unlike an explicit unenforceable budget.
    expect(() =>
      refuseUnenforceableLimits(resolveResourceLimits({}, {}, rootless).limits, rootless, "x"),
    ).not.toThrow();
  });

  test("docker arguments disable swap by pinning it to the memory limit", () => {
    expect(resourceArguments({ cpus: 1.5, memoryMiB: 2048, pids: 512 })).toEqual([
      "--cpus",
      "1.5",
      "--memory",
      "2048m",
      "--memory-swap",
      "2048m",
      "--pids-limit",
      "512",
    ]);
    expect(resourceArguments({ cpus: null, memoryMiB: null, pids: null })).toEqual([]);
  });

  test("reads applied limits back from inspect, treating 0 and <nil> as none", () => {
    expect(parseAppliedLimits("1500000000\t2147483648\t512")).toEqual({
      cpus: 1.5,
      memoryMiB: 2048,
      pids: 512,
    });
    expect(parseAppliedLimits("0\t0\t<nil>")).toEqual({ cpus: null, memoryMiB: null, pids: null });
    // Docker Engine 29 renders the nil pointer as `<no value>`.
    expect(parseAppliedLimits("0\t0\t<no value>")).toEqual({
      cpus: null,
      memoryMiB: null,
      pids: null,
    });
    expect(parseAppliedLimits("garbage")).toBeNull();
  });
});

describe("container log driver", () => {
  const BOUNDS = ["--log-opt", "max-size=10m", "--log-opt", "max-file=3"];

  test("prefers local, else a bounded json-file, which every daemon ships", () => {
    expect(logDriverArguments(["json-file", "local", "journald"])).toEqual([
      "--log-driver",
      "local",
      ...BOUNDS,
    ]);
    // A daemon whose default is an uncapped json-file still gets a bound.
    expect(logDriverArguments(["journald", "json-file"])).toEqual([
      "--log-driver",
      "json-file",
      ...BOUNDS,
    ]);
  });

  test("a failed probe names no driver; a daemon with neither is warned about once", () => {
    const logs = captureLogs();
    try {
      expect(logDriverArguments([])).toEqual([]);
      expect(logs.records()).toEqual([]);
      expect(logDriverArguments(["k8s-file", "journald"])).toEqual([]);
      expect(logDriverArguments(["k8s-file"])).toEqual([]);
      expect(logs.records().map((record) => [record.level, record.event])).toEqual([
        ["warn", "log-driver.unbounded"],
      ]);
    } finally {
      logs.restore();
    }
  });
});

describe("shared memory under a budget", () => {
  test("is 1 GiB without a memory limit and at most half of one", () => {
    expect(sharedMemoryMiB({ cpus: null, memoryMiB: null, pids: null })).toBe(1024);
    expect(sharedMemoryMiB({ cpus: null, memoryMiB: 8192, pids: null })).toBe(1024);
    expect(sharedMemoryMiB({ cpus: null, memoryMiB: 512, pids: null })).toBe(256);
  });
});

describe("telemetry parsing", () => {
  test("memory sizes in binary and decimal units", () => {
    expect(parseMemorySize("1.5GiB")).toBe(1.5 * 1024 ** 3);
    expect(parseMemorySize("512MiB")).toBe(512 * 1024 ** 2);
    expect(parseMemorySize("12kB")).toBe(12_000);
    expect(parseMemorySize("0B")).toBe(0);
    expect(parseMemorySize("--")).toBeNull();
  });

  test("stats keep multi-core CPU unclamped and unknown values null", () => {
    expect(
      parseStatsLine('{"ID":"abc","CPUPerc":"250.50%","MemUsage":"1.5GiB / 4GiB","PIDs":"42"}'),
    ).toEqual({
      id: "abc",
      cpuCores: 2.51,
      memoryBytes: 1.5 * 1024 ** 3,
      memoryLimitBytes: 4 * 1024 ** 3,
      pids: 42,
    });
    expect(parseStatsLine('{"ID":"abc","CPUPerc":"--","MemUsage":"-- / --","PIDs":"--"}')).toEqual({
      id: "abc",
      cpuCores: null,
      memoryBytes: null,
      memoryLimitBytes: null,
      pids: null,
    });
    expect(parseStatsLine("not json")).toBeNull();
  });

  test("capacity comes from the daemon, with support flags and rootless", () => {
    const info = parseDockerInfo(
      JSON.stringify({
        NCPU: 8,
        MemTotal: 16 * 1024 ** 3,
        OperatingSystem: "Docker Desktop",
        CgroupVersion: "2",
        CpuCfsQuota: true,
        MemoryLimit: true,
        PidsLimit: false,
        SecurityOptions: ["name=seccomp", "name=rootless"],
      }),
    );
    expect(info).toMatchObject({
      scope: "docker-daemon",
      cpus: 8,
      memoryBytes: 16 * 1024 ** 3,
      rootless: true,
      support: { cpuQuota: true, memoryLimit: true, pidsLimit: false },
    });
    expect(parseDockerInfo("")).toMatchObject({ cpus: null, memoryBytes: null });
  });

  test("disk use by kind; a missing kind stays unknown", () => {
    const disk = parseSystemDf(
      [
        '{"Type":"Images","Size":"12.5GB"}',
        '{"Type":"Containers","Size":"300MB"}',
        '{"Type":"Local Volumes","Size":"2GB"}',
      ].join("\n"),
    );
    expect(disk.imagesBytes).toBe(12_500_000_000);
    expect(disk.containersBytes).toBe(300_000_000);
    expect(disk.volumesBytes).toBe(2_000_000_000);
    expect(disk.buildCacheBytes).toBeNull();
  });
});

describe("usage sampler", () => {
  test("shares one sample between concurrent callers and scopes to this owner", async () => {
    const dir = await tempDir("ork-usage-");
    cleanup.push(dir);
    const owner = dockerOwnerNamespace(dir);
    const { context } = memoryLifecycleContext([lifecycleEnvironment()], dir);
    await withDockerScript(
      `#!/bin/sh
printf '%s\\n' "$*" >> "$FAKE_DOCKER_LOG"
case "$1" in
  ps) printf 'c1\\trunning\\tenv-a\\nc2\\texited\\tenv-b\\n' ;;
  stats) sleep 0.2; printf '{"ID":"c1","CPUPerc":"150%%","MemUsage":"1GiB / 2GiB","PIDs":"7"}\\n' ;;
  inspect) printf 'c1\\tfalse\\t0\\nc2\\ttrue\\t137\\n' ;;
esac
`,
      async (log) => {
        const [a, b] = await Promise.all([
          sampleContainerUsage(context),
          sampleContainerUsage(context),
        ]);
        expect(a).toBe(b);
        const calls = (await log.read()).split("\n").filter(Boolean);
        expect(calls.filter((call) => call.startsWith("stats")).length).toBe(1);
        expect(calls.find((call) => call.startsWith("ps"))).toContain(
          `label=orkestrator-owner=${owner}`,
        );
        // Only running containers are asked for stats.
        expect(calls.find((call) => call.startsWith("stats"))).toMatch(/ c1$/);
        expect(a.containers).toEqual([
          {
            containerId: "c1",
            environmentId: "env-a",
            state: "running",
            cpuCores: 1.5,
            memoryBytes: 1024 ** 3,
            memoryLimitBytes: 2 * 1024 ** 3,
            pids: 7,
            oomKilled: false,
            oomEvents: null,
            exitCode: null,
          },
          {
            containerId: "c2",
            environmentId: "env-b",
            state: "exited",
            cpuCores: null,
            memoryBytes: null,
            memoryLimitBytes: null,
            pids: null,
            oomKilled: true,
            oomEvents: null,
            exitCode: 137,
          },
        ]);
        expect(a.scope).toBe("installation");
        expect(a.stale).toBe(false);
      },
    );
  });

  test("an unreachable daemon reports unknown, never zero usage", async () => {
    const dir = await tempDir("ork-usage-");
    cleanup.push(dir);
    const { context } = memoryLifecycleContext([lifecycleEnvironment()], dir);
    await withDockerScript("#!/bin/sh\nexit 1\n", async () => {
      const snapshot = await sampleContainerUsage(context);
      expect(snapshot).toMatchObject({
        sampledAt: null,
        stale: true,
        containers: [],
        error: "docker-unavailable",
      });
    });
  });
});

/**
 * `docker info` of a real rootless Engine 29.9.2 (docker:dind-rootless, no
 * systemd, so cgroup driver `none`). That daemon accepted `--cpus`,
 * `--memory` and `--pids-limit`, recorded them in HostConfig and enforced
 * none of them (memory.max and pids.max stayed `max`).
 */
const ROOTLESS_NO_CGROUPS_INFO = {
  ServerVersion: "29.9.2",
  OperatingSystem: "Alpine Linux v3.24",
  NCPU: 18,
  MemTotal: 8_317_267_968,
  SecurityOptions: ["name=seccomp,profile=builtin", "name=rootless", "name=cgroupns"],
  CgroupVersion: "2",
  CgroupDriver: "none",
  CpuCfsQuota: false,
  MemoryLimit: false,
  PidsLimit: false,
};

function rootlessDocker(applied = "0\t0\t<nil>"): string {
  return `#!/bin/sh
printf '%s\\n' "$*" >> "$FAKE_DOCKER_LOG"
case "$1" in
  info) printf '%s\\n' '${JSON.stringify(ROOTLESS_NO_CGROUPS_INFO)}' ;;
  inspect) printf '${applied}\\n' ;;
  update) exit 0 ;;
esac
exit 0
`;
}

async function rootlessFixture(overrides: Partial<Environment> = {}) {
  const dir = await tempDir("ork-rootless-");
  cleanup.push(dir);
  const built = memoryLifecycleContext([lifecycleEnvironment(overrides)], dir);
  Object.assign(built.context.storage, {
    loadConfig: async () => ({ version: "1.0.0", global: {}, repositories: {} }),
  });
  return built;
}

describe("rootless daemon without cgroup enforcement", () => {
  test("a real rootless daemon's info reports rootless and no enforceable axis", () => {
    expect(parseDockerInfo(JSON.stringify(ROOTLESS_NO_CGROUPS_INFO))).toMatchObject({
      rootless: true,
      cgroupVersion: "2",
      support: { cpuQuota: false, memoryLimit: false, pidsLimit: false },
    });
  });

  test("a budget the daemon cannot enforce is refused precisely, naming each axis", () => {
    const capacity = parseDockerInfo(JSON.stringify(ROOTLESS_NO_CGROUPS_INFO));
    expect(() =>
      refuseUnenforceableLimits(
        { cpus: 1, memoryMiB: 1024, pids: 512 },
        capacity,
        "Nothing was created.",
      ),
    ).toThrow(
      "ContainerLifecycleError:unsupported-topology: This Docker engine (rootless) cannot enforce the CPU, memory, process (PID) limits in the environment's budget. Nothing was created.",
    );
    // No budget is not refused; neither is unknown support on a rootful
    // daemon, whose read-back shows a dropped limit.
    expect(() =>
      refuseUnenforceableLimits({ cpus: null, memoryMiB: null, pids: null }, capacity, "x"),
    ).not.toThrow();
    const unknown = { cpuQuota: null, memoryLimit: null, pidsLimit: null };
    expect(() =>
      refuseUnenforceableLimits(
        { cpus: 1, memoryMiB: 1024, pids: 512 },
        { rootless: false, support: unknown },
        "x",
      ),
    ).not.toThrow();
    // A rootless daemon that did not say is refused: its read-back would lie.
    expect(() =>
      refuseUnenforceableLimits(
        { cpus: null, memoryMiB: 1024, pids: null },
        { rootless: true, support: unknown },
        "Nothing was created.",
      ),
    ).toThrow(
      "ContainerLifecycleError:daemon-unavailable: Docker runs rootless and did not report whether it can enforce the environment's budget. Nothing was created.",
    );
    // Partial delegation: only the missing controller is refused.
    expect(() =>
      refuseUnenforceableLimits(
        { cpus: 1, memoryMiB: 1024, pids: 512 },
        { rootless: true, support: { cpuQuota: false, memoryLimit: true, pidsLimit: true } },
        "x",
      ),
    ).toThrow(/cannot enforce the CPU limit in/);
  });

  for (const applyNow of [true, false]) {
    test(`an unenforceable update is refused before Docker or storage (applyNow=${applyNow})`, async () => {
      const { context, writes } = await rootlessFixture({ containerId: "c1" });
      await withDockerScript(rootlessDocker(), async (log) => {
        await expect(
          updateEnvironmentResources(
            {
              environmentId: "env-lifecycle",
              limits: { cpus: 1, memoryMiB: null, pids: 512 },
              applyNow,
            },
            context,
          ),
        ).rejects.toThrow(
          "ContainerLifecycleError:unsupported-topology: This Docker engine (rootless) cannot enforce the CPU, process (PID) limits",
        );
        expect(await log.read()).not.toMatch(/^update /m);
      });
      expect(writes).toEqual([]);
    });
  }

  for (const applyNow of [true, false]) {
    test(`failed capacity probing preserves rootless update admission (applyNow=${applyNow})`, async () => {
      const { context, writes } = await rootlessFixture({ containerId: "c1" });
      await withDockerScript(
        `#!/bin/sh
printf '%s\\n' "$*" >> "$FAKE_DOCKER_LOG"
case "$1" in
  info)
    [ "$3" = "{{json .}}" ] && exit 1
    printf '%s\\n' '{"SecurityOptions":["name=rootless"]}' ;;
esac
exit 0
`,
        async (log) => {
          await expect(
            updateEnvironmentResources(
              {
                environmentId: "env-lifecycle",
                limits: { cpus: 1, memoryMiB: null, pids: null },
                applyNow,
              },
              context,
            ),
          ).rejects.toThrow("ContainerLifecycleError:daemon-unavailable: Docker runs rootless");
          expect(await log.read()).not.toMatch(/^update /m);
          expect(writes).toEqual([]);
        },
      );
    });
  }

  test("a runtime carrying limits the daemon records but does not enforce is flagged", async () => {
    const { context } = await rootlessFixture({ containerId: "c1" });
    await withDockerScript(rootlessDocker("1000000000\t536870912\t256"), async () => {
      const policy = await environmentResourcePolicy("env-lifecycle", context);
      expect(policy.requested).toEqual({ cpus: null, memoryMiB: null, pids: null });
      expect(policy.applied).toEqual({ cpus: 1, memoryMiB: 512, pids: 256 });
      expect(policy.unsupported).toEqual(["cpus", "memoryMiB", "pids"]);
      expect(policy.daemonRootless).toBe(true);
    });
  });
});

describe("default policy reporting and inherited updates", () => {
  test("only portable capacity and admission apply the backend cgroup before sizing defaults", async () => {
    const saved = process.env.ORKESTRATOR_PORTABLE_WORKER;
    const info = JSON.stringify({ NCPU: 64, MemTotal: 64 * 1024 ** 3, MemoryLimit: true });
    const daemon = parseDockerInfo(info);
    const portable = await workerCapacity(daemon);
    try {
      await withDockerScript(
        `#!/bin/sh\nif [ "$1" = info ]; then echo '${info}'; fi\n`,
        async () => {
          for (const enabled of [false, true]) {
            process.env.ORKESTRATOR_PORTABLE_WORKER = enabled ? "1" : "0";
            const expected = enabled ? portable : daemon;
            const capacity = await dockerCapacity({ refresh: true });
            const admission = await dockerAdmissionCapacity({ rootless: false });
            for (const actual of [capacity, admission]) {
              expect(actual.workerLimits).toEqual(expected.workerLimits);
              expect(actual.cpus).toBe(expected.cpus);
              expect(actual.memoryBytes).toBe(expected.memoryBytes);
              expect(actual.builtInDefault).toEqual(builtInResourceDefault(expected));
            }
          }
        },
      );
    } finally {
      if (saved === undefined) delete process.env.ORKESTRATOR_PORTABLE_WORKER;
      else process.env.ORKESTRATOR_PORTABLE_WORKER = saved;
    }
  });

  test("public capacity agrees with admission and policy after a known-rootless probe failure", async () => {
    const { context } = await rootlessFixture();
    await withDockerScript(
      `#!/bin/sh
case "$1" in
  info)
    [ "$3" = "{{json .}}" ] && exit 1
    echo '{"SecurityOptions":["name=rootless"]}' ;;
esac
`,
      async () => {
        expect((await detectDockerTopology()).rootless).toBe(true);
        const capacity = await dockerCapacity({ refresh: true });
        const admission = await dockerAdmissionCapacity();
        const policy = await environmentResourcePolicy("env-lifecycle", context);
        expect(capacity.rootless).toBe(true);
        expect(capacity.builtInDefault).toEqual(admission.builtInDefault);
        expect(capacity.builtInDefault).toEqual({
          limits: { cpus: null, memoryMiB: null, pids: null },
          unenforced: ["memoryMiB", "pids"],
        });
        expect(policy).toMatchObject({
          source: "default",
          requested: capacity.builtInDefault!.limits,
          unsupported: capacity.builtInDefault!.unenforced,
          daemonRootless: true,
        });
      },
    );
  });

  for (const rootless of [false, true]) {
    for (const memoryLimit of [false, true]) {
      test(`default reports dropped axes and unsupported applied axes (rootless=${rootless}, memory=${memoryLimit})`, async () => {
        const { context } = await rootlessFixture({ containerId: "c1" });
        const info = {
          ...ROOTLESS_NO_CGROUPS_INFO,
          SecurityOptions: rootless ? ["name=rootless"] : [],
          MemoryLimit: memoryLimit,
          PidsLimit: false,
        };
        await withDockerScript(
          rootlessDocker("1000000000\t536870912\t256").replace(
            JSON.stringify(ROOTLESS_NO_CGROUPS_INFO),
            JSON.stringify(info),
          ),
          async () => {
            const policy = await environmentResourcePolicy("env-lifecycle", context);
            expect(policy.source).toBe("default");
            expect(policy.requested).toEqual({
              cpus: null,
              memoryMiB: memoryLimit ? 5888 : null,
              pids: null,
            });
            expect(policy.unsupported).toEqual(
              memoryLimit ? ["cpus", "pids"] : ["cpus", "memoryMiB", "pids"],
            );
          },
        );
      });
    }
  }

  for (const source of ["default", "global"] as const) {
    for (const applyNow of [false, true]) {
      test(`clearing an override inherits ${source} (applyNow=${applyNow})`, async () => {
        const { context, environments, writes } = await rootlessFixture({
          containerId: "c1",
          containerResourceLimits: { cpus: 2, memoryMiB: 16000, pids: 1000 },
        });
        if (source === "global")
          Object.assign(context.storage, {
            loadConfig: async () => ({
              global: { containerResourceLimits: { cpus: 1, memoryMiB: 2048, pids: 512 } },
            }),
          });
        const info = {
          ...ROOTLESS_NO_CGROUPS_INFO,
          SecurityOptions: [],
          CpuCfsQuota: true,
          MemoryLimit: true,
          PidsLimit: true,
        };
        await withDockerScript(
          `#!/bin/sh
printf '%s\\n' "$*" >> "$FAKE_DOCKER_LOG"
case "$1" in
  info) echo '${JSON.stringify(info)}' ;;
  ps) printf 'c1\\trunning\\tenv-lifecycle\\n' ;;
  stats) echo '{"ID":"c1","MemUsage":"1GiB / 16GiB","PIDs":"12"}' ;;
  inspect) printf '0\\t0\\t<nil>\\n' ;;
esac
`,
          async (log) => {
            const policy = await updateEnvironmentResources(
              { environmentId: "env-lifecycle", limits: undefined, applyNow },
              context,
            );
            expect(policy.source).toBe(source);
            expect(environments.get("env-lifecycle")).not.toHaveProperty("containerResourceLimits");
            expect(writes.length).toBeGreaterThan(0);
            const calls = await log.read();
            if (applyNow)
              expect(calls).toContain(
                source === "default"
                  ? "update --memory 5888m --memory-swap 5888m --pids-limit 4096 --cpus 0 c1"
                  : "update --cpus 1 --memory 2048m --memory-swap 2048m --pids-limit 512 c1",
              );
            else expect(calls).not.toMatch(/^update /m);
          },
        );
      });
    }
  }

  test("clearing an override below current use refuses without Docker or storage mutation, then applies on confirmation", async () => {
    const { context, environments, writes } = await rootlessFixture({
      containerId: "c1",
      containerResourceLimits: { cpus: null, memoryMiB: 16000, pids: null },
    });
    const info = {
      ...ROOTLESS_NO_CGROUPS_INFO,
      SecurityOptions: [],
      CpuCfsQuota: true,
      MemoryLimit: true,
      PidsLimit: true,
    };
    await withDockerScript(
      `#!/bin/sh
printf '%s\\n' "$*" >> "$FAKE_DOCKER_LOG"
case "$1" in
  info) echo '${JSON.stringify(info)}' ;;
  ps) printf 'c1\\trunning\\tenv-lifecycle\\n' ;;
  stats) echo '{"ID":"c1","MemUsage":"6GiB / 16GiB","PIDs":"12"}' ;;
  inspect) printf '0\\t0\\t<nil>\\n' ;;
esac
`,
      async (log) => {
        const request = { environmentId: "env-lifecycle", limits: undefined, applyNow: true };
        await expect(updateEnvironmentResources(request, context)).rejects.toThrow(
          "confirmation-required",
        );
        expect(await log.read()).not.toMatch(/^update /m);
        expect(writes).toEqual([]);
        expect(environments.get("env-lifecycle")!.containerResourceLimits!.memoryMiB).toBe(16000);
        const policy = await updateEnvironmentResources(
          { ...request, allowBelowUsage: true },
          context,
        );
        expect(policy.source).toBe("default");
        expect(await log.read()).toContain("update --memory 5888m");
        expect(environments.get("env-lifecycle")).not.toHaveProperty("containerResourceLimits");
      },
    );
  });
});

describe("rootless daemon with live-restore", () => {
  const infoScript = (info: Record<string, unknown>) => `#!/bin/sh
case "$1" in
  info) echo '${JSON.stringify(info)}' ;;
esac
`;

  test("is warned about once per process", async () => {
    const logs = captureLogs();
    try {
      await withDockerScript(
        infoScript({ SecurityOptions: ["name=rootless"], LiveRestoreEnabled: true }),
        async () => {
          await dockerCapacity({ refresh: true });
          await dockerCapacity({ refresh: true });
        },
      );
      expect(
        logs
          .records()
          .filter((record) => record.event === "daemon.rootless-live-restore")
          .map((record) => record.level),
      ).toEqual(["warn"]);
    } finally {
      logs.restore();
    }
  });

  test("a rootful live-restore daemon, or a rootless one without it, is not warned about", async () => {
    const logs = captureLogs();
    try {
      for (const info of [
        { SecurityOptions: ["name=seccomp,profile=builtin"], LiveRestoreEnabled: true },
        { SecurityOptions: ["name=rootless"], LiveRestoreEnabled: false },
      ]) {
        await withDockerScript(infoScript(info), async () => {
          await dockerCapacity({ refresh: true });
        });
      }
      expect(logs.records().map((record) => record.event)).not.toContain(
        "daemon.rootless-live-restore",
      );
    } finally {
      logs.restore();
    }
  });
});
