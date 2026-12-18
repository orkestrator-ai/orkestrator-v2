import { afterEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { CONTROLLER_HEADER } from "@orkestrator/protocol/command-nodes";
import { createLogger } from "@orkestrator/protocol/logger";
import { emptyContainerLifecycle } from "@orkestrator/protocol/container-lifecycle";
import { OrkestratorGateway } from "../../gateway.js";
import { registrarFrom } from "../commands/registry-contracts.js";
import { registerNodeCommands } from "../commands/registry-nodes.js";
import type { CommandContext, CommandHandler } from "../commands/context.js";
import { SETUP_FAILED_OSC_SEQUENCE } from "../containers/scripts.js";
import { diagnosticsLink, LINK_HEADER } from "./diagnostics-link.js";
import { readNodeDiagnostics } from "./node-diagnostics.js";
import { installNodeLog } from "./node-log.js";
import { stopTestNodeNetworks, TestNodeNetwork } from "./node-network-test-support.js";
import { probePortable } from "./portable-diagnostics.js";

const dirs: string[] = [];
let sink: ReturnType<typeof installNodeLog> | undefined;
let gateway: OrkestratorGateway | undefined;
afterEach(async () => {
  await sink?.stop();
  sink = undefined;
  await gateway?.stop();
  gateway = undefined;
  await stopTestNodeNetworks();
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

const name = "get_node_diagnostics";
const controllerId = "bk_control";
const proof = "orklink_" + "A".repeat(43);
const custom = "custom-gateway-fixture";
const exact = (line: string) => line.replaceAll(custom, "[redacted]");
const link = diagnosticsLink(controllerId, proof, exact)!;
const invoke = { diagnosticsLink: link };
const stamp = "2026-12-01T12:00:00.000Z";
async function fixture() {
  const dir = await mkdtemp(path.join(tmpdir(), "node-diagnostics-"));
  dirs.push(dir);
  const folder = path.join(dir, "backend", "logs");
  await mkdir(folder, { recursive: true });
  const network = new TestNodeNetwork();
  const leaf = await network.add("worker");
  await leaf.service.attachController({ controllerId, displayName: "Desk" }, link);
  const rows: unknown[] = [];
  const context = {
    nodes: leaf.service,
    storage: { getDataDir: () => dir, readEnvironmentsSnapshot: async () => rows },
  } as unknown as CommandContext;
  return { dir, folder, file: path.join(folder, "node.log"), context, leaf, network, rows };
}

test("the backend logger rotates private files, caps oversized entries and appends after restart", async () => {
  const { dir, folder, file } = await fixture();
  const log = createLogger("backend");
  sink = installNodeLog(dir, exact, 200);
  for (let i = 0; i < 10; i++) log.info("starting", { version: "build-" + i });
  expect(await sink.stop()).toBe(0);
  expect((await readdir(folder)).sort()).toEqual(["node.log", "node.log.1", "node.log.2"]);
  const before = await readFile(file, "utf8");
  expect(before).toContain("build-9");
  sink = installNodeLog(dir, exact, 200);
  log.info("starting", { version: "orkpair_canary" });
  log.info("starting", { version: "Z.".repeat(300) });
  await sink.flush();
  const files = await Promise.all(
    ["node.log.2", "node.log.1", "node.log"].map(async (f) => {
      const target = path.join(folder, f);
      expect((await stat(target)).size).toBeLessThanOrEqual(200);
      expect((await stat(target)).mode & 0o077).toBe(0);
      return readFile(target, "utf8");
    }),
  );
  expect(files.join("")).toContain(before);
  expect(files.join("")).toContain("[redacted]");
  expect(files.join("")).not.toContain("orkpair_canary");
  expect(files.join("")).toContain("[oversized entry omitted]");
});

test("filters complete lines across rolls before taking the tail, newest last", async () => {
  const { file, context } = await fixture();
  await writeFile(file + ".1", `2026-11-03T00:00:00.000Z disk old\n${stamp} disk failed\n`);
  await writeFile(file, `${stamp} network failed\n${stamp} DISK full\n${stamp} incomplete`);
  const snapshot = await readNodeDiagnostics({ filter: "disk", since: stamp }, context, invoke);
  expect(snapshot.logs).toEqual([`${stamp} disk failed`, `${stamp} DISK full`]);
  expect(snapshot.freeDiskBytes).toBeGreaterThan(0);
  expect(snapshot.freeMemoryBytes).toBeGreaterThan(0);
  expect(snapshot.uptimeSeconds).toBeGreaterThanOrEqual(0);
  expect(snapshot.version).toBeTruthy();
  expect(snapshot.portable).toBeUndefined();
  expect(
    await readNodeDiagnostics(
      { lines: 1, filter: "disk.*failed$|full$", regex: true },
      context,
      invoke,
    ),
  ).toMatchObject({ logs: [`${stamp} DISK full`], truncated: true });
  for (const args of [
    { lines: 0 },
    { lines: 501 },
    { lines: 1.5 },
    { filter: "a".repeat(129) },
    { since: "monday" },
    { filter: "(.*)+", regex: true },
  ]) {
    await expect(readNodeDiagnostics(args, context, invoke)).rejects.toThrow();
  }
});

test("enforces line and UTF-8 byte caps, discarding partial records", async () => {
  const { file, context } = await fixture();
  await writeFile(file, `${stamp} short\n`.repeat(550));
  expect((await readNodeDiagnostics({ lines: 500 }, context, invoke)).logs).toHaveLength(500);
  expect((await readNodeDiagnostics({}, context, invoke)).logs).toHaveLength(100);
  await writeFile(
    file,
    "orkpair_" + "x".repeat(270000) + "\n" + `${stamp} ${"🙂".repeat(1200)}\n`.repeat(16),
  );
  const result = await readNodeDiagnostics({ lines: 500 }, context, invoke);
  expect(result.truncated).toBe(true);
  expect(result.logs.length).toBeGreaterThan(0);
  expect(Buffer.byteLength(result.logs.join("\n"))).toBeLessThanOrEqual(65536);
  expect(result.logs.every((line) => line.startsWith(stamp))).toBe(true);
});

test("scrubs secrets before matching, including setup output, identities and lifecycle errors", async () => {
  const { file, context, rows } = await fixture();
  const secrets = [
    custom,
    "a".repeat(43),
    proof,
    "orkpair_fixture",
    "orkworker_fixture",
    "tskey-auth-example-123",
    "github_pat_fake",
    "ghp_fake",
    "sk-proj-canary",
    "sk-ant-provider",
    "xai-provider",
    "lin_api_service",
    "AIza" + "b".repeat(32),
    "okg_" + "h".repeat(30),
  ];
  const inputs = [
    ...secrets,
    "gatewayToken=custom-secret",
    'credentialApprovalValue="two words"',
    '{"source":{"kind":"value","value":"two words"}}',
    "Bearer bearerCanary",
    "Bearer " + "a".repeat(64) + ".bearerCanary",
    "OPENAI_API_KEY=tiny",
  ];
  await writeFile(
    file,
    inputs.map((s, i) => `${stamp} item${i} ${s}\n`).join("") +
      `${stamp} error [environment] lifecycle.failed operation=start environmentId=env-b exitCode=23\n`,
  );
  rows.push(
    {
      id: "env-a",
      name: "orkpair_fixture",
      setupPhase: "failed",
      setupStartedAt: stamp,
      setupCompletedAt: stamp,
      lifecycleError: "tskey-auth-example-123",
    },
    {
      id: "env-b",
      name: "Box",
      createdAt: stamp,
      lifecycleError: "Failed",
      containerLifecycle: {
        ...emptyContainerLifecycle(),
        outcomes: [
          {
            operationId: "one",
            kind: "start",
            status: "failed",
            completedAt: stamp,
            failureCode: "unknown",
          },
        ],
      },
    },
  );
  context.runtime = {
    environments: {
      setupSession: () => ({
        sessionId: "env-a:setup",
        startedAt: stamp,
        success: false,
        running: false,
      }),
    },
    terminals: {
      readOutput: () =>
        "intro\n".repeat(12) +
        "credential_value=two words\n\x1b[31mghp_fake\x1b[0m\n" +
        SETUP_FAILED_OSC_SEQUENCE +
        "private shell",
      isOutputTruncated: () => false,
    },
  } as unknown as CommandContext["runtime"];
  const data = await readNodeDiagnostics({}, context, invoke);
  for (const s of [
    ...secrets,
    "two words",
    "custom-secret",
    "bearerCanary",
    "tiny",
    "private shell",
  ])
    expect(JSON.stringify(data)).not.toContain(s);
  expect(data.logs.filter((s) => s.includes("[redacted]"))).toHaveLength(inputs.length);
  expect(data.failures[0]).toMatchObject({
    environmentId: "env-a",
    name: "[redacted]",
    step: "setup",
    exitCode: null,
    message: "[redacted]",
  });
  expect(data.failures[0]?.output).toHaveLength(6);
  expect(data.failures[0]?.output.at(-1)).toContain("[redacted]");
  expect(data.failures[1]).toMatchObject({ environmentId: "env-b", step: "start", exitCode: 23 });
  expect(data.failures[2]?.message).toBe("unknown");
  expect((await readNodeDiagnostics({ filter: "canary" }, context, invoke)).logs).toEqual([]);
});

test("only the attached link can read, through the gateway, until detached", async () => {
  const { dir, context, network, leaf } = await fixture();
  const commands = new Map<string, CommandHandler>();
  registerNodeCommands(registrarFrom((key, handler) => commands.set(key, handler)));
  gateway = new OrkestratorGateway({
    backend: {
      invoke: async <T>(key: string, args = {}, invocation?: Parameters<CommandHandler>[2]) =>
        (await commands.get(key)!(args, context, invocation)) as T,
      hasCommand: (key) => commands.has(key),
      commandAccess: () => "internal",
    },
    dataDir: dir,
    rendererRoot: dir,
    bindAddress: "127.0.0.1",
    port: 0,
    controlBindAddress: "127.0.0.1",
    controlPort: 0,
    allowNonTailscaleBind: true,
  });
  const info = (await gateway.start())!;
  const url = info.browserUrl + "__orkestrator/invoke";
  leaf.token = info.token;
  const command = await network.add("desk", {
    forceRegistration: true,
    extra: {
      fetchImpl: (async (input, init) => {
        if (String(input).endsWith("/invoke")) return fetch(url, init);
        return network.fetch(input, init);
      }) as typeof fetch,
    },
  });
  const node = await command.service.addNode({
    routes: [{ id: "route", kind: "https", enabled: true, origin: leaf.origin }],
    token: info.token,
  });
  const active = command.service.link(node.nodeId)!;
  expect(await active.invoke(name, {})).toMatchObject({ logs: [] });
  // A matching proof from a different controller, and a forged body,
  // cannot take the attached link's place.
  await expect(
    readNodeDiagnostics({}, context, { diagnosticsLink: { ...link, controllerId: "bk_desk" } }),
  ).rejects.toThrow("attached command node");
  for (const headers of [
    {},
    { [CONTROLLER_HEADER]: "bk_desk" },
    { [CONTROLLER_HEADER]: "bk_desk", [LINK_HEADER]: proof },
    { [CONTROLLER_HEADER]: "bk_impostor", [LINK_HEADER]: proof },
  ] as Record<string, string>[]) {
    const reply = await fetch(url, {
      method: "POST",
      headers: {
        authorization: "Bearer " + info.token,
        ...headers,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        command: name,
        args: { controllerId: "bk_desk" },
        diagnosticsLink: link,
      }),
    });
    expect(reply.ok).toBe(false);
    expect(await reply.text()).toContain("attached command node");
  }
  await leaf.service.detachController("bk_desk");
  await expect(active.invoke(name, {})).rejects.toThrow("attached command node");
  await expect(readNodeDiagnostics({}, context)).rejects.toThrow("attached command node");
});

test("portable probes cap captures, select only public fields, and tolerate missing tools", async () => {
  const snapshot = await probePortable(
    { DOCKER_HOST: "unix:///inner", XDG_RUNTIME_DIR: "/runtime" },
    async (cmd, args = [], opts) => {
      expect(opts?.maxOutputBytes).toBe(65536);
      expect(opts?.timeoutMs).toBe(3000);
      if (cmd === "tailscale") expect(args[0]).toBe("--socket=/runtime/ts.sock");
      const stdout =
        cmd === "docker"
          ? args[0] === "info"
            ? "27\toverlay2\t30\t20\t4"
            : "id\tname\trunning\n".repeat(30)
          : args.includes("serve")
            ? '{"TCP":{"443":{}},"key":"hidden"}'
            : '{"Self":{"HostName":"worker","PublicKey":"hidden"},"BackendState":"Running"}';
      return { stdout, stderr: "hidden" };
    },
  );
  expect(snapshot.docker?.running).toBe(20);
  expect(snapshot.containers).toHaveLength(25);
  expect(snapshot.tailscale).toEqual({ name: "worker", state: "Running", serve: "enabled" });
  expect(JSON.stringify(snapshot)).not.toContain("hidden");
  expect(
    await probePortable({ DOCKER_HOST: "unix:///inner", XDG_RUNTIME_DIR: "/runtime" }, async () => {
      throw new Error("hidden");
    }),
  ).toMatchObject({ docker: null, containers: null, tailscale: { serve: "unavailable" } });
});
