/**
 * Container performance baselines. The regression targets the report is
 * compared against are in docs/development/container-qualification.md.
 *
 * Opt-in and slow: RUN_CONTAINER_BENCHMARKS=1 and
 * ORKESTRATOR_QUALIFICATION_IMAGE=<image>. Runtimes get the built-in default
 * budget, as a new install's would; ORKESTRATOR_BENCHMARK_UNRESTRICTED=1 runs
 * them without limits instead. The report records the budget Docker applied.
 * Uses synthetic fixtures only, runs
 * with concurrency 1 (and a bounded 3-environment case), and removes every
 * resource it labelled. Results go to output/benchmarks/<run>.json and a table
 * on stdout; nothing here records commands, paths or file contents.
 */
import { benchmarkTeardown, cleanupBenchmarkResources } from "./container-benchmark-teardown";
import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseContainerLifecycle } from "@orkestrator/protocol/container-lifecycle";
import { commandInvocationCount, observeCommandInvocations, runCommand } from "../src/core/shell";
import { dockerOwnerNamespace } from "../src/core/containers/ownership";
import { waitForContainerBoot } from "../src/core/containers/readiness";
import { egressGatewayOf } from "../src/core/containers/network-owner";
import {
  deliverRuntimeSeedBeforeBoot,
  prepareEgressGatewayWithSeed,
} from "../src/core/git/github-ranges-seed-delivery";
import { startDockerContainer } from "../src/core/containers/start";
import {
  attributeCalls,
  callDurations,
  callKey,
  collectBreakdowns,
  freshIdentities,
  gatewayShareMs,
  totalsBy,
  type CallIdentities,
} from "./container-benchmark-attribution";
import type { Environment } from "../src/core/models";
import {
  lifecycleEnvironment,
  memoryLifecycleContext,
  withDockerScript,
} from "./container-lifecycle-fixtures";
import { waitForFileSource } from "../../../tests/helpers/fake-script-wait";

const IMAGE = process.env.ORKESTRATOR_QUALIFICATION_IMAGE?.trim() ?? "";
const ENABLED = process.env.RUN_CONTAINER_BENCHMARKS === "1" && IMAGE.length > 0;
const bench = ENABLED ? test : test.skip;
const RUN = `b${Date.now().toString(36)}`;
const TIMEOUT = 1_800_000;
const UNRESTRICTED = process.env.ORKESTRATOR_BENCHMARK_UNRESTRICTED === "1";

let dataDir = "";
let owner = "";
const results: Record<string, unknown> = {};

async function docker(args: string[], timeoutMs = 120_000): Promise<string> {
  return (await runCommand("docker", args, { timeoutMs })).stdout.trim();
}

function summarize(samples: number[]) {
  const sorted = [...samples].sort((a, b) => a - b);
  const at = (q: number) =>
    sorted[Math.min(sorted.length - 1, Math.floor(q * (sorted.length - 1)))]!;
  return {
    n: sorted.length,
    min: Math.round(sorted[0] ?? 0),
    median: Math.round(at(0.5)),
    p90: Math.round(at(0.9)),
    max: Math.round(sorted.at(-1) ?? 0),
  };
}

async function timed<T>(
  fn: () => Promise<T>,
): Promise<{ ms: number; value: T; dockerCalls: number }> {
  const calls = commandInvocationCount("docker");
  const start = performance.now();
  const value = await fn();
  return {
    ms: performance.now() - start,
    value,
    dockerCalls: commandInvocationCount("docker") - calls,
  };
}

/**
 * The Docker calls made while it runs, each tagged with the step that was
 * current and timed through its own completion. Arguments are held only until
 * `attributeCalls` or `callDurations` reduces them to a verb and a target;
 * nothing else reads or keeps them.
 */
function recordDockerCalls() {
  const calls: Array<{ step: string; args: readonly string[]; durationMs: Promise<number> }> = [];
  let step = "";
  const stop = observeCommandInvocations("docker", (args, durationMs) =>
    calls.push({ step, args: [...args], durationMs }),
  );
  return {
    calls,
    stop,
    step: (next: string) => {
      step = next;
    },
  };
}

/** Each sample follows its own invocation, even when commands overlap. */
function recordDockerTimings(step: string, ids: CallIdentities) {
  const timings: Array<{ key: string; durationMs: Promise<number> }> = [];
  const seen: Record<string, number> = {};
  const stop = observeCommandInvocations("docker", (args, durationMs) => {
    const call = callKey({ step, args }, ids);
    seen[call] = (seen[call] ?? 0) + 1;
    timings.push({ key: `${call} #${seen[call]}`, durationMs });
  });
  return { timings, stop };
}

test("command timings follow each completion while commands overlap", async () => {
  let now = 0;
  const clock = spyOn(performance, "now").mockImplementation(() => now);
  const durations: Promise<number>[] = [];
  const stop = observeCommandInvocations(process.execPath, (_args, durationMs) =>
    durations.push(durationMs),
  );
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "ork-command-timing-"));
  const release = path.join(dir, "release");
  const long = runCommand(process.execPath, ["-e", waitForFileSource("process.argv[1]"), release]);
  // This handler also covers a child startup failure before the assertions.
  void long.catch(() => undefined);
  try {
    now = 10;
    const short = runCommand(process.execPath, ["-e", ""]);
    now = 30;
    await short;
    expect(await durations[1]).toBe(20);
    now = 80;
    await fs.writeFile(release, "");
    await long;
    now = 1000; // Backend work after both invocations completed.
    expect(await Promise.all(durations)).toEqual([80, 20]);
  } finally {
    stop();
    clock.mockRestore();
    await fs.writeFile(release, "");
    await long.catch(() => undefined);
    await fs.rm(dir, { recursive: true, force: true });
  }
});

/**
 * Starts a runtime the way `startContainerWithAgentAccounts`
 * (`agent-accounts/containers.ts`) does, without its login staging,
 * timing its three steps: the egress gateway brought up to an applied
 * firewall (with the gateway's GitHub ranges seed refreshed before it boots),
 * the runtime's own seed delivery and `docker start`, and its entrypoint to
 * current-boot readiness. The seed calls are the production helpers, so the
 * Docker calls counted here are the ones a user's start makes.
 */
async function bootRuntime(
  containerId: string,
  step: (name: string) => void = () => undefined,
  networkAccessMode: "restricted" | "full" = "restricted",
): Promise<Record<BootStep, number>> {
  const steps = {} as Record<BootStep, number>;
  let at = performance.now();
  const mark = (name: BootStep) => {
    const now = performance.now();
    steps[name] = now - at;
    at = now;
  };
  step("boot.gateway");
  const gateway = await prepareEgressGatewayWithSeed(dataDir, containerId);
  mark("gateway");
  step("boot.runtimeStart");
  await deliverRuntimeSeedBeforeBoot(dataDir, containerId, { gateway, networkAccessMode });
  // The production start, so a rootless daemon's automatic-port collision is
  // retried here as it is for users rather than failing the run.
  await startDockerContainer(containerId, { timeoutMs: 120_000 });
  mark("runtimeStart");
  step("boot.ready");
  await waitForContainerBoot(containerId);
  mark("ready");
  return steps;
}

type BootStep = "gateway" | "runtimeStart" | "ready";
const BOOT_STEPS: BootStep[] = ["gateway", "runtimeStart", "ready"];

beforeAll(async () => {
  if (!ENABLED) return;
  dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "ork-bench-"));
  owner = dockerOwnerNamespace(dataDir);
  // A small synthetic provider home, staged for every new runtime.
  const home = path.join(dataDir, "fixture-home");
  await fs.mkdir(path.join(home, ".claude", "commands"), { recursive: true });
  await fs.writeFile(path.join(home, ".claude", "CLAUDE.md"), "fixture");
  await fs.writeFile(path.join(home, ".claude", ".credentials.json"), "{}");
  for (let index = 0; index < 50; index += 1) {
    await fs.writeFile(path.join(home, ".claude", "commands", `c${index}.md`), "x".repeat(512));
  }
  process.env.ORKESTRATOR_AGENT_TEST_HOST_CLAUDE_CONFIG_DIR = path.join(home, ".claude");
  process.env.ORKESTRATOR_AGENT_TEST_HOST_HOME = home;
});

afterAll(async () => {
  if (!ENABLED) return;
  await benchmarkTeardown(
    async () => {
      if (Object.keys(results).length > 0) await writeReport();
    },
    () => cleanupBenchmarkResources(docker, owner, dataDir),
  );
}, 600_000);

function benchContext(environments: Environment[]) {
  const fixture = memoryLifecycleContext(environments, dataDir);
  Object.assign(fixture.context, {
    dockerImage: IMAGE,
    runtimeFlavor: "agent-test",
    credentialSources: new Set(["claude"]),
    agentTools: {
      connection: () => {
        throw new Error("unused");
      },
      revokeEnvironment: () => undefined,
      servicePort: () => 41234,
    },
  });
  Object.assign(fixture.context.storage, {
    getProject: async () => ({
      id: "project-1",
      name: "Project",
      gitUrl: "https://example.invalid/none.git",
      localPath: null,
      addedAt: new Date(0).toISOString(),
      order: 0,
    }),
    loadConfig: async () => ({
      version: "1.0.0",
      global: {
        allowedDomains: ["registry.npmjs.org"],
        enabledAgentPlatforms: ["claude"],
        ...(UNRESTRICTED
          ? { containerResourceLimits: { cpus: null, memoryMiB: null, pids: null } }
          : {}),
      },
      repositories: {},
    }),
    listMultiReviewWorkflows: async () => [],
    listAllBuildPipelines: async () => [],
  });
  return fixture;
}

async function writeReport(): Promise<void> {
  const out = path.resolve(import.meta.dir, "../../../output/benchmarks");
  await fs.mkdir(out, { recursive: true });
  // Reports are kept for 30 days; only this harness's own `<run>.json` files.
  const cutoff = Date.now() - 30 * 24 * 60 * 60_000;
  for (const name of await fs.readdir(out)) {
    if (!/^b[0-9a-z]+\.json$/.test(name)) continue;
    const file = path.join(out, name);
    const stat = await fs.stat(file).catch(() => null);
    if (stat && stat.mtimeMs < cutoff) await fs.rm(file, { force: true });
  }
  const engine = await docker(["version", "--format", "{{.Server.Version}}"]).catch(
    () => "unknown",
  );
  const imageId = await docker(["image", "inspect", "-f", "{{.Id}}", IMAGE]).catch(() => "unknown");
  const report = {
    run: RUN,
    at: new Date().toISOString(),
    platform: `${process.platform}/${process.arch}`,
    cpus: os.cpus().length,
    engine,
    image: imageId,
    budget: UNRESTRICTED ? "unrestricted" : "built-in default",
    results,
  };
  await fs.writeFile(path.join(out, `${RUN}.json`), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));
}

async function measureFreshStart<T extends { containerId: string; phases: Record<string, number> }>(
  image: string,
  attribute: boolean,
  start: (imageId: string, step: (name: string) => void) => Promise<T>,
) {
  const started = performance.now();
  const { resolveDockerImage } = await import("../src/core/containers/image");
  const resolved = await resolveDockerImage(image);
  if (resolved.kind !== "present") throw new Error("image missing");
  if (!attribute) {
    const runtime = await start(resolved.imageId, () => undefined);
    return { ...runtime, attribution: null };
  }

  // The wall clock includes image resolution. The call budget starts after
  // that lookup, and only sequential samples can attribute their own calls.
  const recorder = recordDockerCalls();
  const measurement = await timed(() => start(resolved.imageId, recorder.step)).finally(
    recorder.stop,
  );
  const totalMs = performance.now() - started;
  const runtime = measurement.value;
  const ids = freshIdentities(recorder.calls, runtime.containerId);
  const calls = await Promise.all(
    recorder.calls.map(async (call) => ({ ...call, durationMs: await call.durationMs })),
  );
  const gatewayMs = gatewayShareMs(calls, ids, runtime.phases["startToReady.gateway"]!);
  return {
    ...runtime,
    attribution: {
      totalMs,
      dockerCalls: measurement.dockerCalls,
      callBreakdown: attributeCalls(calls, ids),
      dockerCallMs: callDurations(calls, ids),
      gatewayShareMs: gatewayMs,
      runtimePathMs: totalMs - gatewayMs,
    },
  };
}

test.each([true, false])(
  "fresh start reconciles the measured call window and timing with gateway=%s",
  async (withGateway) => {
    const imageId = `sha256:${"a".repeat(64)}`;
    await withDockerScript(
      `#!/bin/sh
case "$1 $2" in
  "image inspect") printf '%s\\t[]\\tamd64\\n' '${imageId}' ;;
esac
`,
      async () => {
        let now = 0;
        const clock = spyOn(performance, "now").mockImplementation(() => now);
        const stop = observeCommandInvocations("docker", ([verb]) => {
          if (verb === "image") now += 25;
        });
        try {
          const { attribution } = await measureFreshStart(
            "fixture-image",
            true,
            async (id, step) => {
              expect(id).toBe(imageId);
              step("create");
              if (withGateway) {
                const create = docker(["create", "--name", "runtime-egress"]);
                now += 15;
                await create;
              }
              const network = withGateway ? ["--network", "container:gateway-id"] : [];
              const create = docker(["create", "--name", "runtime", ...network]);
              now += 10;
              await create;
              step("boot.gateway");
              now += 40; // Lookup and, if present, gateway boot.
              step("boot.runtimeStart");
              const start = docker(["start", "runtime-id"]);
              now += 20;
              await start;
              return { containerId: "runtime-id", phases: { "startToReady.gateway": 40 } };
            },
          );
          expect(attribution).toEqual({
            totalMs: withGateway ? 110 : 95,
            dockerCalls: withGateway ? 3 : 2,
            callBreakdown: {
              ...(withGateway ? { "create gateway create": 1 } : {}),
              "create runtime create": 1,
              "boot.runtimeStart runtime start": 1,
            },
            dockerCallMs: {
              ...(withGateway ? { "create gateway create #1": 15 } : {}),
              "create runtime create #1": 10,
              "boot.runtimeStart runtime start #1": 20,
            },
            gatewayShareMs: withGateway ? 55 : 0,
            runtimePathMs: withGateway ? 55 : 95,
          });
        } finally {
          stop();
          clock.mockRestore();
        }
      },
    );
  },
);

function freshRuntime(id: string, mode: "restricted" | "full", attribute = false) {
  return measureFreshStart(IMAGE, attribute, (imageId, step) =>
    provisionFreshRuntime(id, mode, imageId, step),
  );
}

async function provisionFreshRuntime(
  id: string,
  mode: "restricted" | "full",
  imageId: string,
  step: (name: string) => void,
) {
  const { createDockerContainer } = await import("../src/core/commands/containers");
  const { ensureStorageVolumes, initializeStorageSet, planStorageSet } =
    await import("../src/core/containers/storage");
  const environment = lifecycleEnvironment({ id, networkAccessMode: mode });
  const fixture = benchContext([environment]);
  const storage = planStorageSet(id, owner, 1);
  const phases: Record<string, number> = {};
  step("storage");
  const storageStep = await timed(async () => {
    await ensureStorageVolumes(fixture.context, id, storage);
    await initializeStorageSet(fixture.context, imageId, id, storage);
  });
  phases.storage = storageStep.ms;
  step("create");
  const create = await timed(() =>
    createDockerContainer(environment, fixture.context, {
      imageId,
      runtimeGeneration: 1,
      storage,
    }),
  );
  phases.create = create.ms;
  const containerId = create.value;
  const boot = await timed(() => bootRuntime(containerId, step, mode));
  phases.startToReady = boot.ms;
  for (const name of BOOT_STEPS) phases[`startToReady.${name}`] = boot.value[name];
  await fixture.context.storage.updateEnvironment(id, {
    containerId,
    status: "running",
    containerLifecycle: {
      schemaVersion: 1,
      revision: 1,
      lastRuntimeGeneration: 1,
      runtime: {
        containerId,
        runtimeGeneration: 1,
        owner,
        imageRef: IMAGE,
        imageId,
      },
      storage,
      outcomes: [],
    },
  });
  return { fixture, containerId, mode, phases };
}

describe("container baselines", () => {
  bench(
    "fresh environment, warm stop/start, rebuild, sampler and observer churn",
    async () => {
      const { inspectAppliedLimits, resetResourceCaches, sampleContainerUsage } =
        await import("../src/core/containers/resources");
      const { drainContainerProcesses } = await import("../src/core/containers/readiness");
      const { replaceRuntimePreservingState } = await import("../src/core/containers/replacement");
      const { ContainerLogService } = await import("../src/core/containers/log-service");

      // Fresh environments (per-environment cold: new network, volumes, staged
      // inputs; the image and Docker's global caches are left alone).
      const fresh: Record<string, number[]> = {
        total: [],
        storage: [],
        create: [],
        startToReady: [],
        ...Object.fromEntries(BOOT_STEPS.map((step) => [`startToReady.${step}`, []])),
      };
      const freshCalls: number[] = [];
      const freshBreakdowns: Array<Record<string, number>> = [];
      const freshCallMs: Record<string, number[]> = {};
      const gatewayShare: number[] = [];
      const runtimePath: number[] = [];
      let last: Awaited<ReturnType<typeof freshRuntime>> | null = null;
      const incomplete: string[] = [];
      for (let index = 0; index < 5; index += 1) {
        let runtime: Awaited<ReturnType<typeof freshRuntime>>;
        try {
          runtime = await freshRuntime(`env-${RUN}-fresh-${index}`, "restricted", true);
        } catch (error) {
          // Recorded, not retried: a fail-closed firewall start is a result.
          incomplete.push(
            /not-ready|container-exited/.test(String(error)) ? "boot-failed" : "error",
          );
          continue;
        }
        last = runtime;
        const sample = runtime.attribution!;
        expect(Object.values(sample.callBreakdown).reduce((sum, count) => sum + count, 0)).toBe(
          sample.dockerCalls,
        );
        expect(Object.keys(sample.dockerCallMs)).toHaveLength(sample.dockerCalls);
        expect(sample.runtimePathMs).toBeGreaterThanOrEqual(0);
        expect(sample.runtimePathMs + sample.gatewayShareMs).toBeCloseTo(sample.totalMs);
        fresh.total!.push(sample.totalMs);
        for (const [phase, ms] of Object.entries(runtime.phases)) fresh[phase]!.push(ms);
        freshCalls.push(sample.dockerCalls);
        freshBreakdowns.push(sample.callBreakdown);
        for (const [key, ms] of Object.entries(sample.dockerCallMs)) {
          (freshCallMs[key] ??= []).push(ms);
        }
        gatewayShare.push(sample.gatewayShareMs);
        runtimePath.push(sample.runtimePathMs);
      }
      if (!last) last = await freshRuntime(`env-${RUN}-fresh-full`, "full");
      results.appliedLimits = await inspectAppliedLimits(last.containerId);
      results.freshRestricted = {
        ...Object.fromEntries(Object.entries(fresh).map(([key, value]) => [key, summarize(value)])),
        dockerCalls: summarize(freshCalls),
        // Where the calls go, per completed run: by phase, by container (the
        // runtime, its egress gateway, or neither), and by step, container
        // and verb.
        dockerCallsByPhase: collectBreakdowns(freshBreakdowns.map((entry) => totalsBy(entry, 0))),
        dockerCallsByTarget: collectBreakdowns(freshBreakdowns.map((entry) => totalsBy(entry, 1))),
        dockerCallBreakdown: collectBreakdowns(freshBreakdowns),
        // Each call's duration (`<step> <container> <verb> #n`), and the
        // fresh start split into the egress gateway's share (its boot step
        // and its create) and the runtime's own path (the rest of `total`).
        dockerCallMs: Object.fromEntries(
          Object.entries(freshCallMs).map(([key, samples]) => [key, summarize(samples)]),
        ),
        gatewayShare: summarize(gatewayShare),
        runtimePath: summarize(runtimePath),
        incomplete,
      };

      // Three fresh environments at once: total wall time and each one's
      // slowdown against the sequential median above.
      const concurrent = await timed(() =>
        Promise.allSettled(
          [0, 1, 2].map(async (index) => {
            const started = performance.now();
            await freshRuntime(`env-${RUN}-concurrent-${index}`, "restricted");
            return performance.now() - started;
          }),
        ),
      );
      const concurrentTotals = concurrent.value
        .filter((entry): entry is PromiseFulfilledResult<number> => entry.status === "fulfilled")
        .map((entry) => entry.value);
      const sequentialMedian = summarize(fresh.total!).median;
      results.freshConcurrent3 = {
        wallMs: Math.round(concurrent.ms),
        each: summarize(concurrentTotals),
        incomplete: concurrent.value.length - concurrentTotals.length,
        slowdownVsSequentialMedian:
          sequentialMedian && concurrentTotals.length > 0
            ? Math.round((summarize(concurrentTotals).median! / sequentialMedian) * 100) / 100
            : null,
      };

      // Warm stop (drain) and start to current-boot readiness.
      const warm = { stop: [] as number[], start: [] as number[] };
      const warmSteps = Object.fromEntries(BOOT_STEPS.map((step) => [step, [] as number[]]));
      const warmCalls: number[] = [];
      const warmBreakdowns: Array<Record<string, number>> = [];
      const containerId = last!.containerId;
      const warmMode = last!.mode;
      // Cached since the fresh start above, so this lookup runs no Docker call.
      const warmIds: CallIdentities = {
        runtime: [containerId],
        gateway: [(await egressGatewayOf(containerId)) ?? ""].filter(Boolean),
      };
      for (let index = 0; index < 10; index += 1) {
        const stop = await timed(async () => {
          await drainContainerProcesses(containerId);
          await docker(["stop", containerId]);
        });
        warm.stop.push(stop.ms);
        const recorder = recordDockerCalls();
        const start = await timed(() => bootRuntime(containerId, recorder.step, warmMode)).finally(
          recorder.stop,
        );
        warm.start.push(start.ms);
        for (const step of BOOT_STEPS) warmSteps[step]!.push(start.value[step]);
        warmCalls.push(start.dockerCalls);
        warmBreakdowns.push(attributeCalls(recorder.calls, warmIds));
      }
      results.warmStopStart = {
        stop: summarize(warm.stop),
        start: summarize(warm.start),
        startSteps: Object.fromEntries(
          Object.entries(warmSteps).map(([step, samples]) => [step, summarize(samples)]),
        ),
        startDockerCalls: summarize(warmCalls),
        startDockerCallBreakdown: collectBreakdowns(warmBreakdowns),
      };

      // Preserving rebuilds at two workspace sizes. Durations come from the
      // operation's own phase timing.
      const rebuild: Record<string, unknown> = {};
      for (const [label, files, bytesPerFile, repetitions] of [
        ["small", 200, 4 * 1024, 5],
        ["medium", 5_000, 20 * 1024, 3],
      ] as const) {
        const totals: number[] = [];
        const copying: number[] = [];
        let copiedBytes = 0;
        for (let index = 0; index < repetitions; index += 1) {
          const runtime = await freshRuntime(`env-${RUN}-rb-${label}-${index}`, "full");
          await docker([
            "exec",
            "-u",
            "node",
            runtime.containerId,
            "bash",
            "-c",
            `mkdir -p /workspace/data && cd /workspace/data && for i in $(seq 1 ${files}); do head -c ${bytesPerFile} /dev/urandom > f$i; done`,
          ]);
          const id = `env-${RUN}-rb-${label}-${index}`;
          const outcome = await replaceRuntimePreservingState(
            { environmentId: id, expectedContainerId: runtime.containerId },
            runtime.fixture.context,
          );
          copiedBytes = outcome?.bytes ?? 0;
          const record = parseContainerLifecycle(
            (await runtime.fixture.context.storage.getEnvironment(id))?.containerLifecycle,
          );
          const last = record.supported ? record.record.outcomes.at(-1) : undefined;
          expect(last?.status).toBe("succeeded");
          totals.push(last?.durationMs ?? 0);
          const copy = (last?.phases ?? [])
            .filter((entry) => entry.phase === "copying")
            .reduce((sum, entry) => sum + entry.ms, 0);
          copying.push(copy);
          rebuild[`${label}Phases`] = last?.phases;
        }
        rebuild[label] = {
          files,
          bytes: copiedBytes,
          total: summarize(totals),
          copying: summarize(copying),
        };
      }
      results.rebuild = rebuild;

      // Usage sampler cost with the environments above running.
      const sampler: number[] = [];
      const samplerCalls: number[] = [];
      for (let index = 0; index < 10; index += 1) {
        resetResourceCaches();
        const sample = await timed(() => sampleContainerUsage(last!.fixture.context));
        sampler.push(sample.ms);
        samplerCalls.push(sample.dockerCalls);
      }
      const running = (await sampleContainerUsage(last!.fixture.context)).containers.filter(
        (entry) => entry.state === "running",
      ).length;
      results.sampler = { running, ms: summarize(sampler), dockerCalls: summarize(samplerCalls) };

      // Docker calls per minute while the Docker view is open (it refreshes
      // every 5 s; the sampler shares one sample per interval).
      const viewMinute = await timed(async () => {
        const deadline = performance.now() + 60_000;
        while (performance.now() < deadline) {
          await sampleContainerUsage(last!.fixture.context);
          await Bun.sleep(5_000);
        }
      });
      results.dockerCallsPerMinuteViewOpen = viewMinute.dockerCalls;

      // Observer churn: 200 open/close cycles over 3 containers.
      const service = new ContainerLogService();
      const ids = (
        await docker(["ps", "-q", "--no-trunc", "--filter", `label=orkestrator-owner=${owner}`])
      )
        .split("\n")
        .filter(Boolean)
        .slice(0, 3);
      const rssBefore = process.memoryUsage().rss;
      const churn = await timed(async () => {
        for (let index = 0; index < 200; index += 1) {
          const handle = service.open(ids[index % ids.length]!);
          service.close(handle.subscriptionId);
        }
      });
      const peakFollowers = service.followerCount();
      await Bun.sleep(6_000);
      results.observerChurn = {
        cycles: 200,
        ms: Math.round(churn.ms),
        followersDuringChurn: peakFollowers,
        followersAfterGrace: service.followerCount(),
        dockerCalls: churn.dockerCalls,
        rssDeltaMiB: Math.round((process.memoryUsage().rss - rssBefore) / 1024 / 1024),
      };
      service.shutdown();
      expect(service.followerCount()).toBe(0);
    },
    TIMEOUT,
  );
});

/**
 * Opens a login shell the way the setup terminal and terminal tabs do
 * (`docker exec -it … zsh -l`): interactive, on a terminal, ignoring SIGTERM.
 * Waits until it is running.
 */
async function openInteractiveShell(containerId: string): Promise<void> {
  await docker(["exec", "-d", "-it", containerId, "zsh", "-lc", "zsh -l"]);
  const deadline = performance.now() + 15_000;
  while (performance.now() < deadline) {
    const shells = await docker(["exec", containerId, "pgrep", "-c", "-x", "zsh"]).catch(() => "0");
    if (Number(shells) > 0) return;
    await Bun.sleep(100);
  }
  throw new Error("interactive shell did not start");
}

describe("stop_environment", () => {
  bench(
    "stop_environment through the backend, idle and with a terminal open",
    async () => {
      const { stopEnvironmentOnce } = await import("../src/core/commands/environment");
      const id = `env-${RUN}-stop`;
      const runtime = await freshRuntime(id, "restricted");
      const { containerId, fixture } = runtime;
      const ids: CallIdentities = {
        runtime: [containerId],
        gateway: [(await egressGatewayOf(containerId)) ?? ""].filter(Boolean),
      };
      const report: Record<string, unknown> = {};
      for (const [label, terminal, cycles] of [
        ["idle", false, 3],
        ["terminalOpen", true, 5],
      ] as const) {
        const total: number[] = [];
        const outsideOperation: number[] = [];
        const phases: Record<string, number[]> = {};
        const calls: Record<string, number[]> = {};
        for (let index = 0; index < cycles; index += 1) {
          const environment = await fixture.context.storage.getEnvironment(id);
          if (environment?.status !== "running") {
            await bootRuntime(containerId);
            await fixture.context.storage.updateEnvironment(id, { status: "running" });
          }
          if (terminal) await openInteractiveShell(containerId);
          // Each Docker call's duration is the gap to the next one: the stop
          // path makes them one at a time. A repeated `<target> <verb>` is
          // numbered in call order, so the drain's exec stays apart.
          const timing = recordDockerTimings("stop", ids);
          const stop = await timed(() =>
            stopEnvironmentOnce(id, fixture.context, () => undefined),
          ).finally(timing.stop);
          total.push(stop.ms);
          for (const { key, durationMs } of timing.timings) {
            (calls[key] ??= []).push(await durationMs);
          }
          const record = parseContainerLifecycle(
            (await fixture.context.storage.getEnvironment(id))?.containerLifecycle,
          );
          const outcome = record.supported ? record.record.outcomes.at(-1) : undefined;
          expect(outcome?.kind).toBe("stop");
          expect(outcome?.status).toBe("succeeded");
          outsideOperation.push(stop.ms - (outcome?.durationMs ?? 0));
          for (const entry of outcome?.phases ?? []) (phases[entry.phase] ??= []).push(entry.ms);
        }
        report[label] = {
          total: summarize(total),
          // Before the operation is admitted and after it commits: ownership,
          // review and exec workers, agent settlement.
          outsideOperation: summarize(outsideOperation),
          phases: Object.fromEntries(
            Object.entries(phases).map(([phase, samples]) => [phase, summarize(samples)]),
          ),
          dockerCallMs: Object.fromEntries(
            Object.entries(calls).map(([key, samples]) => [key, summarize(samples)]),
          ),
        };
      }
      results.stopEnvironment = report;
    },
    TIMEOUT,
  );
});

describe("start_environment", () => {
  bench(
    "start_environment through the backend, from the command to the last post-ready step",
    async () => {
      const { startEnvironmentOnce, stopEnvironmentOnce } =
        await import("../src/core/commands/environment");
      const id = `env-${RUN}-start`;
      const runtime = await freshRuntime(id, "restricted");
      const { containerId, fixture } = runtime;
      // Setup already ran for this runtime, as on any restart after the first,
      // so the start ends at its last post-ready step rather than in a setup
      // script. The fixture is an agent-test profile: the GitHub credential
      // group is skipped there, as it is in the user's agent-test profiles.
      await fixture.context.storage.updateEnvironment(id, {
        setupScriptsComplete: true,
        setupPhase: "ready",
      });
      const ids: CallIdentities = {
        runtime: [containerId],
        gateway: [(await egressGatewayOf(containerId)) ?? ""].filter(Boolean),
      };
      const total: number[] = [];
      const outsideOperation: number[] = [];
      const dockerCalls: number[] = [];
      const phases: Record<string, number[]> = {};
      const breakdowns: Array<Record<string, number>> = [];
      const callMs: Record<string, number[]> = {};
      for (let index = 0; index < 5; index += 1) {
        await stopEnvironmentOnce(id, fixture.context, () => undefined);
        const recorder = recordDockerCalls();
        recorder.step("start");
        const timing = recordDockerTimings("start", ids);
        const start = await timed(() =>
          startEnvironmentOnce(id, fixture.context, () => undefined),
        ).finally(() => {
          recorder.stop();
          timing.stop();
        });
        expect(timing.timings).toHaveLength(start.dockerCalls);
        for (const { key, durationMs } of timing.timings) {
          const duration = await durationMs;
          expect(duration).toBeGreaterThanOrEqual(0);
          expect(duration).toBeLessThanOrEqual(start.ms);
          (callMs[key] ??= []).push(duration);
        }
        total.push(start.ms);
        dockerCalls.push(start.dockerCalls);
        const attributed = attributeCalls(recorder.calls, ids);
        expect(Object.values(attributed).reduce((sum, count) => sum + count, 0)).toBe(
          start.dockerCalls,
        );
        expect(Object.keys(attributed)).toContain("start runtime start");
        breakdowns.push(attributed);
        const record = parseContainerLifecycle(
          (await fixture.context.storage.getEnvironment(id))?.containerLifecycle,
        );
        const outcome = record.supported ? record.record.outcomes.at(-1) : undefined;
        expect(outcome?.kind).toBe("start");
        expect(outcome?.status).toBe("succeeded");
        // After the operation commits: the second post-ready group, the
        // status write and the diff and PR monitors.
        outsideOperation.push(start.ms - (outcome?.durationMs ?? 0));
        for (const entry of outcome?.phases ?? []) (phases[entry.phase] ??= []).push(entry.ms);
      }
      results.startEnvironment = {
        total: summarize(total),
        outsideOperation: summarize(outsideOperation),
        phases: Object.fromEntries(
          Object.entries(phases).map(([phase, samples]) => [phase, summarize(samples)]),
        ),
        dockerCalls: summarize(dockerCalls),
        dockerCallBreakdown: collectBreakdowns(breakdowns),
        dockerCallMs: Object.fromEntries(
          Object.entries(callMs).map(([key, samples]) => [key, summarize(samples)]),
        ),
      };
    },
    TIMEOUT,
  );
});
