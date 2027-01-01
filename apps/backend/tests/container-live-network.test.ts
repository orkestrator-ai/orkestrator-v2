/**
 * Real-Docker qualification for environment networks (plan step 09).
 *
 * Opt-in: RUN_LIVE_DOCKER_TESTS=1 and ORKESTRATOR_QUALIFICATION_IMAGE=<image>.
 * Restricted mode needs outbound access to api.github.com (the firewall
 * resolves GitHub's published ranges). Every resource is labelled with this
 * run's private owner namespace and removed by that label afterwards.
 */
import { createAgentToolsLoopbackSigner } from "../src/core/agent-tools-loopback-proof";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { runCommand } from "../src/core/shell";
import { dockerOwnerNamespace } from "../src/core/containers/ownership";
import { waitForContainerBoot } from "../src/core/containers/readiness";
import type { Environment } from "../src/core/models";
import { lifecycleEnvironment, memoryLifecycleContext } from "./container-lifecycle-fixtures";
import { restartRuntime, startRuntime } from "./container-live-start";
import { removeLabelledResources } from "./container-live-cleanup";
import { agentToolsStandIn } from "./container-live-host-service-context";

const IMAGE = process.env.ORKESTRATOR_QUALIFICATION_IMAGE?.trim() ?? "";
const ENABLED = process.env.RUN_LIVE_DOCKER_TESTS === "1" && IMAGE.length > 0;
const live = ENABLED ? test : test.skip;
const RUN = `n${Date.now().toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`;
const LIVE_TIMEOUT_MS = 600_000;

let dataDir = "";
let owner = "";
const servers: Array<{ stop: (force?: boolean) => void }> = [];

async function docker(args: string[], timeoutMs = 120_000): Promise<string> {
  return (await runCommand("docker", args, { timeoutMs })).stdout.trim();
}

async function dockerStatus(args: string[], timeoutMs = 60_000): Promise<number> {
  try {
    await runCommand("docker", args, { timeoutMs });
    return 0;
  } catch {
    return 1;
  }
}

beforeAll(async () => {
  if (!ENABLED) return;
  dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "ork-network-"));
  owner = dockerOwnerNamespace(dataDir);
});

afterAll(async () => {
  if (!ENABLED) return;
  for (const server of servers) server.stop(true);
  const leftovers = await removeLabelledResources(docker, [`label=orkestrator-owner=${owner}`]);
  if (dataDir) await fs.rm(dataDir, { recursive: true, force: true });
  expect(leftovers).toEqual([]);
  // Removing containers takes several seconds on a loaded host; the default
  // hook timeout would abandon the cleanup part-way and leak the networks.
}, 180_000);

function hostListener(signLoopbackProbe?: (challenge: string) => string): number {
  const server = Bun.serve({
    hostname: "0.0.0.0",
    port: 0,
    fetch: (request) => agentToolsStandIn(request, "host-ok", signLoopbackProbe),
  });
  servers.push(server);
  return server.port!;
}

function networkContext(environments: Environment[], servicePort: number) {
  const fixture = memoryLifecycleContext(environments, dataDir);
  Object.assign(fixture.context, {
    runtimeFlavor: "agent-test",
    credentialSources: new Set(),
    agentTools: {
      connection: () => {
        throw new Error("not used");
      },
      revokeEnvironment: () => undefined,
      servicePort: () => servicePort,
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
      global: { allowedDomains: ["registry.npmjs.org"], enabledAgentPlatforms: [] },
      repositories: {},
    }),
  });
  return fixture;
}

/**
 * curl's exit status from inside the container: 0 reached, 7 refused or
 * rejected (the container firewall answers REJECT at once), 28 timed out
 * (the packet left the container; a host firewall may still drop it).
 */
async function probe(containerId: string, url: string): Promise<number> {
  const out = await docker([
    "exec",
    "-u",
    "node",
    containerId,
    "sh",
    "-c",
    `curl -fsS -o /dev/null --max-time 4 ${url} 2>/dev/null; echo $?`,
  ]);
  return Number(out.split("\n").at(-1));
}

/** Where the policy says the runtime's firewall runs. */
function policy0(policy: { enforcement?: string }): string | undefined {
  return policy.enforcement;
}

/**
 * What the host reachability check must answer before C22 creates anything:
 * reachable on a Linux host, and its fixed `not-linux` answer elsewhere
 * (`containers/host-reachability.ts`), so the case still runs on Docker Desktop.
 */
function expectedHostReachability(platform: NodeJS.Platform): {
  status: string;
  reason?: string;
} {
  return platform === "linux"
    ? { status: "reachable" }
    : { status: "not-applicable", reason: "not-linux" };
}

/** Left the container: reached, or dropped further on by the host. */
const LEFT_CONTAINER = [0, 28];

describe("C22 environment networks and narrow host access", () => {
  // Runs without Docker: the expectation above matches what the real check
  // answers on a host that is not Linux, so C22 runs on Docker Desktop.
  test("off Linux the expected reachability is the check's own answer", async () => {
    const { ContainerHostReachabilityService } =
      await import("../src/core/containers/host-reachability");
    for (const platform of ["darwin", "win32"] as const) {
      const service = new ContainerHostReachabilityService({
        servicePort: () => 4100,
        ownerNamespace: "c22-expectation",
        fallbackImage: () => "unused",
        platform,
        run: async () => {
          throw new Error("the check must not run Docker off Linux");
        },
      });
      try {
        expect(await service.check("manual")).toMatchObject(expectedHostReachability(platform));
        expect(service.containerHostAddress()).toBeNull();
      } finally {
        await service.dispose();
      }
    }
    expect(expectedHostReachability("linux")).toEqual({ status: "reachable" });
  });

  live(
    "a restricted runtime reaches only the backend service port and not its siblings",
    async () => {
      const { createDockerContainer } = await import("../src/core/commands/containers");
      const { resolveDockerImage } = await import("../src/core/containers/image");
      const { ensureContainerHostServicePorts } = await import("../src/core/commands/environment");
      const { environmentNetworkPolicy, removeEnvironmentNetwork, environmentNetworkName } =
        await import("../src/core/containers/network");
      const signLoopbackProbe = createAgentToolsLoopbackSigner();
      const servicePort = hostListener(signLoopbackProbe);
      const otherPort = hostListener();
      const restricted = lifecycleEnvironment({
        id: `env-${RUN}-a`,
        networkAccessMode: "restricted",
      });
      const sibling = lifecycleEnvironment({ id: `env-${RUN}-b`, networkAccessMode: "full" });
      const { context } = networkContext([restricted, sibling], servicePort);
      const { ContainerHostReachabilityService } =
        await import("../src/core/containers/host-reachability");
      const reachability = new ContainerHostReachabilityService({
        servicePort: () => servicePort,
        signLoopbackProbe,
        ownerNamespace: owner,
        fallbackImage: () => IMAGE,
      });
      context.containerHostReachability = reachability;
      // Use the backend's real host discovery before creating either runtime.
      // RootlessKit's host address differs from the namespace bridge gateway.
      // The check is Linux-only by design: off Linux (Docker Desktop on macOS
      // or Windows) it answers not-applicable, there is no RootlessKit address
      // to find, and creation keeps `host-gateway`; the probes below still run.
      expect(await reachability.check("manual")).toMatchObject(
        expectedHostReachability(process.platform),
      );
      const resolved = await resolveDockerImage(IMAGE);
      if (resolved.kind !== "present") throw new Error("qualification image missing");

      const siblingId = await createDockerContainer(sibling, context, {
        imageId: resolved.imageId,
        runtimeGeneration: 1,
      });
      await startRuntime(siblingId);
      await waitForContainerBoot(siblingId);
      await docker([
        "exec",
        "-d",
        "-u",
        "node",
        siblingId,
        "bun",
        "-e",
        'Bun.serve({ hostname: "0.0.0.0", port: 8080, fetch: () => new Response("sibling") })',
      ]);
      const siblingIp = await docker([
        "inspect",
        "-f",
        "{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}",
        siblingId,
      ]);

      const containerId = await createDockerContainer(restricted, context, {
        imageId: resolved.imageId,
        runtimeGeneration: 1,
      });
      await context.storage.updateEnvironment(restricted.id, { containerId, status: "running" });
      await startRuntime(containerId);
      await waitForContainerBoot(containerId);
      // The namespace owner: the egress gateway on a gateway image.
      const { networkOwnerContainer } = await import("../src/core/containers/network-owner");
      const firewall = await networkOwnerContainer(containerId);

      // Each environment has its own labelled network; neither is the default bridge.
      const networks = await docker([
        "inspect",
        "-f",
        "{{range $name, $_ := .NetworkSettings.Networks}}{{$name}}{{end}}",
        firewall,
      ]);
      expect(networks).toBe(environmentNetworkName(owner, restricted.id));
      if (firewall !== containerId) {
        expect(policy0(await environmentNetworkPolicy(restricted.id, context))).toBe("gateway");
        expect(
          await docker(["exec", containerId, "awk", "/^CapEff/ { print $2 }", "/proc/self/status"]),
        ).toBe("0000000000000000");
      }

      const policy = await environmentNetworkPolicy(restricted.id, context);
      expect(policy.policyVersion).toBe(3);
      expect(policy.effective).toMatchObject({
        mode: "restricted",
        state: "applied",
        hostServicePorts: String(servicePort),
      });
      expect(["blocked", "disabled"]).toContain(policy.effective!.ipv6!);
      expect(
        await docker(["exec", containerId, "cat", "/proc/sys/net/ipv6/conf/all/disable_ipv6"]),
      ).toBe("1");

      // Host: exactly the service port leaves the container; any other host
      // port is rejected by the container firewall itself.
      expect(await probe(containerId, `http://host.docker.internal:${servicePort}/`)).toBe(0);
      expect(await probe(containerId, `http://host.docker.internal:${otherPort}/`)).toBe(7);
      // Sibling: rejected, not merely unanswered.
      expect(await probe(containerId, `http://${siblingIp}:8080/`)).toBe(7);
      // ...also through this environment network's own gateway address and
      // through a port the sibling publishes on the host.
      const gateway = await docker([
        "network",
        "inspect",
        "-f",
        "{{range .IPAM.Config}}{{.Gateway}}{{end}}",
        environmentNetworkName(owner, restricted.id),
      ]);
      expect(await probe(containerId, `http://${gateway}:${otherPort}/`)).toBe(7);
      const siblingPublished = (await docker(["port", siblingId, "4097/tcp"]))
        .split("\n")[0]!
        .split(":")
        .at(-1)!;
      expect(await probe(containerId, `http://${gateway}:${siblingPublished}/`)).toBe(7);
      expect(await probe(containerId, `http://host.docker.internal:${siblingPublished}/`)).toBe(7);
      // The internet beyond the allowlist.
      expect(await probe(containerId, "https://example.com/")).not.toBe(0);
      // Policy 3 allows address, protocol and port tuples: the allowed
      // registry answers on HTTPS, another port on the same address is
      // rejected, and Git over SSH reaches GitHub's published ranges.
      expect([0, 22]).toContain(await probe(containerId, "https://registry.npmjs.org/"));
      expect(await probe(containerId, "http://registry.npmjs.org/")).toBe(7);
      const ssh = await docker([
        "exec",
        "-u",
        "node",
        containerId,
        "sh",
        "-c",
        "ssh -T -o BatchMode=yes -o ConnectTimeout=10 git@github.com 2>&1; true",
      ]);
      expect(ssh).toMatch(/Permission denied \(publickey\)|successfully authenticated/);
      // A full-access sibling proves the listener itself answers.
      expect(await probe(siblingId, "http://127.0.0.1:8080/")).toBe(0);

      // Ingress through a published port still works (OpenCode's, which no
      // server holds here).
      await docker([
        "exec",
        "-d",
        "-u",
        "node",
        containerId,
        "bun",
        "-e",
        'Bun.serve({ hostname: "0.0.0.0", port: 4102, fetch: () => new Response("ingress-ok") })',
      ]);
      const published = await docker(["port", firewall, "4102/tcp"]);
      const hostPort = published.split("\n")[0]!.split(":").at(-1)!;
      let ingress = "";
      for (let attempt = 0; attempt < 20 && ingress !== "ingress-ok"; attempt += 1) {
        // Host curl: the test runner's global fetch is a DOM implementation.
        ingress = await runCommand(
          "curl",
          ["-sS", "--max-time", "3", `http://127.0.0.1:${hostPort}/`],
          {
            timeoutMs: 10_000,
          },
        ).then(
          (result) => result.stdout.trim(),
          () => "",
        );
        if (ingress !== "ingress-ok") await Bun.sleep(250);
      }
      expect(ingress).toBe("ingress-ok");

      // A backend restart on another port: the durable policy follows it.
      await ensureContainerHostServicePorts(containerId, otherPort);
      expect(LEFT_CONTAINER).toContain(
        await probe(containerId, `http://host.docker.internal:${otherPort}/`),
      );
      expect(await probe(containerId, `http://host.docker.internal:${servicePort}/`)).toBe(7);
      expect(await docker(["exec", firewall, "cat", "/etc/orkestrator/host-service-ports"])).toBe(
        String(otherPort),
      );
      // ...and survives a restart of the container.
      await restartRuntime(containerId);
      await waitForContainerBoot(containerId);
      expect(LEFT_CONTAINER).toContain(
        await probe(containerId, `http://host.docker.internal:${otherPort}/`),
      );
      expect(await probe(containerId, `http://host.docker.internal:${servicePort}/`)).toBe(7);

      // The network is removed only once nothing is attached.
      expect(await removeEnvironmentNetwork(context, restricted.id)).toBe("in-use");
      // The runtime goes with its gateway, which held the network.
      const { removeRuntimeContainer } = await import("../src/core/egress-gateway");
      await removeRuntimeContainer(containerId, owner);
      expect(await removeEnvironmentNetwork(context, restricted.id)).toBe("removed");
      expect(await removeEnvironmentNetwork(context, restricted.id)).toBe("absent");
    },
    LIVE_TIMEOUT_MS,
  );
});

describe("C24 resource budgets are enforced and reported as applied", () => {
  live(
    "limits are applied, pressure stays inside the container, and a live update is read back",
    async () => {
      const { createDockerContainer } = await import("../src/core/commands/containers");
      const { resolveDockerImage } = await import("../src/core/containers/image");
      const {
        environmentResourcePolicy,
        sampleContainerUsage,
        updateEnvironmentResources,
        resetResourceCaches,
      } = await import("../src/core/containers/resources");
      resetResourceCaches();
      const limited = lifecycleEnvironment({
        id: `env-${RUN}-limited`,
        networkAccessMode: "full",
        containerResourceLimits: { cpus: 1, memoryMiB: 512, pids: 256 },
      });
      const { context } = networkContext([limited], 1);
      const resolved = await resolveDockerImage(IMAGE);
      if (resolved.kind !== "present") throw new Error("qualification image missing");
      const containerId = await createDockerContainer(limited, context, {
        imageId: resolved.imageId,
        runtimeGeneration: 1,
      });
      await context.storage.updateEnvironment(limited.id, { containerId, status: "running" });
      await startRuntime(containerId);
      await waitForContainerBoot(containerId);

      const policy = await environmentResourcePolicy(limited.id, context);
      expect(policy.source).toBe("environment");
      expect(policy.applied).toEqual({ cpus: 1, memoryMiB: 512, pids: 256 });

      // PID pressure: creation beyond the limit fails inside the container;
      // the container itself stays usable once the processes are gone.
      const pidResult = await docker([
        "exec",
        "-u",
        "node",
        containerId,
        "bash",
        "-c",
        "for i in $(seq 1 400); do sleep 4 2>/dev/null & done 2>/dev/null; echo started=$(jobs -p | wc -l); wait; true",
      ]).catch((error: unknown) => String(error));
      const started = Number(/started=(\d+)/.exec(pidResult)?.[1] ?? "0");
      expect(started).toBeLessThan(400);
      // Once those processes exit, the container is usable again.
      let alive = "";
      for (let attempt = 0; attempt < 30 && alive !== "alive"; attempt += 1) {
        alive = await docker(["exec", containerId, "echo", "alive"]).catch(() => "");
        if (alive !== "alive") await Bun.sleep(1_000);
      }
      expect(alive).toBe("alive");

      // Memory pressure: the allocating process is killed; PID 1 survives.
      const oom = await dockerStatus(
        [
          "exec",
          "-u",
          "node",
          containerId,
          "bun",
          "-e",
          "const a = []; for (;;) a.push(Buffer.alloc(32 * 1024 * 1024, 1));",
        ],
        120_000,
      );
      expect(oom).not.toBe(0);
      expect(await docker(["inspect", "-f", "{{.State.Status}}", containerId])).toBe("running");

      const usage = await sampleContainerUsage(context);
      const sample = usage.containers.find((entry) => entry.containerId === containerId);
      expect(sample?.memoryLimitBytes).toBe(512 * 1024 * 1024);
      expect(sample?.cpuCores).not.toBeNull();

      // A live update goes through the lifecycle and is read back.
      const updated = await updateEnvironmentResources(
        {
          environmentId: limited.id,
          limits: { cpus: 2, memoryMiB: 1024, pids: 512 },
          applyNow: true,
        },
        context,
      );
      expect(updated.applied).toEqual({ cpus: 2, memoryMiB: 1024, pids: 512 });
      await docker(["rm", "-f", containerId]);
    },
    LIVE_TIMEOUT_MS,
  );
});
describe("C24 one environment at its CPU limit leaves another usable", () => {
  live(
    "a CPU-saturated environment stays inside its budget while a sibling answers promptly",
    async () => {
      const { createDockerContainer } = await import("../src/core/commands/containers");
      const { resolveDockerImage } = await import("../src/core/containers/image");
      const { sampleContainerUsage, resetResourceCaches } =
        await import("../src/core/containers/resources");
      resetResourceCaches();
      const busy = lifecycleEnvironment({
        id: `env-${RUN}-busy`,
        networkAccessMode: "full",
        containerResourceLimits: { cpus: 1, memoryMiB: 512, pids: 512 },
      });
      const quiet = lifecycleEnvironment({
        id: `env-${RUN}-quiet`,
        networkAccessMode: "full",
        containerResourceLimits: { cpus: 1, memoryMiB: 1024, pids: 512 },
      });
      const { context } = networkContext([busy, quiet], 1);
      const resolved = await resolveDockerImage(IMAGE);
      if (resolved.kind !== "present") throw new Error("qualification image missing");
      const ids: string[] = [];
      for (const environment of [busy, quiet]) {
        const id = await createDockerContainer(environment, context, {
          imageId: resolved.imageId,
          runtimeGeneration: 1,
        });
        ids.push(id);
        await context.storage.updateEnvironment(environment.id, {
          containerId: id,
          status: "running",
        });
        await startRuntime(id);
        await waitForContainerBoot(id);
      }
      const [busyId, quietId] = ids as [string, string];
      // Shared memory under a 512 MiB budget is half of it.
      expect(
        await docker(["exec", busyId, "sh", "-c", "df -m /dev/shm | awk 'NR == 2 { print $2 }'"]),
      ).toBe("256");
      // Saturate far more cores than the budget allows.
      await docker([
        "exec",
        "-d",
        "-u",
        "node",
        busyId,
        "sh",
        "-c",
        "for i in 1 2 3 4 5 6 7 8; do timeout 300 sh -c 'while :; do :; done' & done; wait",
      ]);
      await Bun.sleep(3_000);
      const timings: number[] = [];
      for (let index = 0; index < 10; index += 1) {
        const started = performance.now();
        await docker(["exec", quietId, "true"]);
        timings.push(performance.now() - started);
      }
      timings.sort((a, b) => a - b);
      // The sibling still answers like an idle container would.
      expect(timings[5]!).toBeLessThan(1_500);
      const usage = await sampleContainerUsage(context);
      const busySample = usage.containers.find((entry) => entry.containerId === busyId);
      expect(busySample?.cpuCores).not.toBeNull();
      // Held to its one-core budget (with sampling slack), not eight cores.
      expect(busySample!.cpuCores!).toBeLessThan(1.3);
      for (const id of ids) await docker(["rm", "-f", id]);
    },
    LIVE_TIMEOUT_MS,
  );
});

describe("C26 bounded logs", () => {
  live(
    "new runtimes use the bounded local driver, bridge output rotates and followers stop",
    async () => {
      const { createDockerContainer } = await import("../src/core/commands/containers");
      const { resolveDockerImage } = await import("../src/core/containers/image");
      const { ContainerLogService } = await import("../src/core/containers/log-service");
      const { boundedBackgroundLaunch } = await import("../src/core/containers/log-bounds");
      const { resetResourceCaches } = await import("../src/core/containers/resources");
      resetResourceCaches();
      const environment = lifecycleEnvironment({
        id: `env-${RUN}-logs`,
        networkAccessMode: "full",
      });
      const { context } = networkContext([environment], 1);
      const resolved = await resolveDockerImage(IMAGE);
      if (resolved.kind !== "present") throw new Error("qualification image missing");
      const containerId = await createDockerContainer(environment, context, {
        imageId: resolved.imageId,
        runtimeGeneration: 1,
      });
      expect(
        await docker([
          "inspect",
          "-f",
          "{{.HostConfig.LogConfig.Type}} {{json .HostConfig.LogConfig.Config}}",
          containerId,
        ]),
      ).toBe('local {"max-file":"3","max-size":"10m"}');
      await startRuntime(containerId);
      await waitForContainerBoot(containerId);

      // A chatty process through the same launch the bridges use: ~40 MB of
      // output stays within 3 × 5 MiB, and the producer is never blocked.
      const launch = boundedBackgroundLaunch(
        "sh -c 'yes orkestrator-bounded-log-line-with-some-padding | head -c 40000000'",
        "/tmp/chatty.log",
      );
      await docker(["exec", "-u", "node", containerId, "bash", "-c", launch]);
      let files = "";
      for (let attempt = 0; attempt < 60; attempt += 1) {
        files = await docker([
          "exec",
          containerId,
          "sh",
          "-c",
          "pgrep -f [o]rkestrator-log-writer >/dev/null && echo running || ls /tmp/chatty.log*",
        ]);
        if (files !== "running") break;
        await Bun.sleep(1_000);
      }
      expect(files.split("\n").sort()).toEqual([
        "/tmp/chatty.log",
        "/tmp/chatty.log.1",
        "/tmp/chatty.log.2",
      ]);
      const total = Number(
        await docker(["exec", containerId, "sh", "-c", "cat /tmp/chatty.log* | wc -c"]),
      );
      expect(total).toBeLessThanOrEqual(3 * 5 * 1024 * 1024);

      // Real followers: open, read, close; the `docker logs -f` child is gone
      // after the idle grace.
      const service = new ContainerLogService();
      const first = service.open(containerId);
      const second = service.open(containerId);
      expect(service.followerCount()).toBe(1);
      await Bun.sleep(1_000);
      const read = service.read(first.subscriptionId, first.sourceId, first.cursor);
      expect(read.kind).toBe("records");
      service.close(first.subscriptionId);
      service.close(second.subscriptionId);
      await Bun.sleep(6_000);
      expect(service.followerCount()).toBe(0);
      service.shutdown();
      await docker(["rm", "-f", containerId]);
    },
    LIVE_TIMEOUT_MS,
  );
});
