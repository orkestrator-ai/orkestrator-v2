import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { CONTROLLER_HEADER } from "@orkestrator/protocol/command-nodes";
import {
  mintBridgeAuthorityKeyPair,
  signBridgeRequest,
  type BridgeAuthorityKeyPair,
} from "@orkestrator/protocol/node/bridge-authority";
import { createLogger } from "@orkestrator/protocol/logger";
import type { BusyProcess, MachineCondition } from "@orkestrator/protocol/contract/domains/nodes";
import { fakePid } from "@orkestrator/protocol/testing/fake-pids";
import { emptyContainerLifecycle } from "@orkestrator/protocol/container-lifecycle";
import { OrkestratorGateway } from "../../gateway.js";
import { readNodeDiagnosticsFrom } from "../control-mcp/node-diagnostics-read.js";
import type { ControlMcpInvoker } from "../control-shared-actions.js";
import { registrarFrom } from "../commands/registry-contracts.js";
import { registerNodeCommands } from "../commands/registry-nodes.js";
import type { CommandContext, CommandHandler } from "../commands/context.js";
import { formatSetupTerminalIntro } from "../commands/environment.js";
import {
  SETUP_DONE_OSC_SEQUENCE,
  SETUP_FAILED_OSC_SEQUENCE,
  SETUP_INTRO_END_OSC_SEQUENCE,
} from "../containers/scripts.js";
import type { Environment } from "../models.js";
import { NodeService } from "./node-service.js";
import { diagnosticsLink, LINK_HEADER } from "./diagnostics-link.js";
import { parseLogEvent, readNodeDiagnostics, setupOutput } from "./node-diagnostics.js";
import { composeNodeSetup } from "./node-setup-facts.js";
import { installNodeLog, renderNodeLogLine, scrubDiagnostic } from "./node-log.js";
import { stopTestNodeNetworks, TestNodeNetwork } from "./node-network-test-support.js";
import { SHELL_TARGET } from "./remote-access-authority.js";
import { trust } from "./remote-access-test-support.js";
import { leavePortableWorker } from "../portable-worker-test-support.js";
import { probePortable } from "./portable-diagnostics.js";

const dirs: string[] = [];
let sink: ReturnType<typeof installNodeLog> | undefined;
let gateway: OrkestratorGateway | undefined;
// The host running the suite may be a portable worker, which adds its own probe
// to a snapshot and pairs only over Tailscale. These tests are about an
// ordinary backend; the portable probe's own test passes its environment in.
let restorePortableWorker = () => {};
beforeEach(() => {
  restorePortableWorker = leavePortableWorker();
});
afterEach(() => restorePortableWorker());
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
    await expect(readNodeDiagnostics(args, context, invoke)).rejects.toMatchObject({
      code: "node-diagnostics-filters",
    });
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
      hasProcess: () => true,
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
  // The stored error does not match the logged summary, so it keeps its own entry.
  expect(data.failures.map((f) => f.message)).toEqual(
    expect.arrayContaining(["Lifecycle failed", "Failed", "unknown"]),
  );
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
      selfAccess: async () => ({ token: "desk-gateway-fixture", origins: [] }),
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
  // A second client with the same gateway bearer re-attaches under the public
  // controller ID with its own proof: it gains nothing, and the bound link
  // keeps working.
  const impostor = "orklink_" + "C".repeat(43);
  const post = (command: string, args: Record<string, unknown>) =>
    fetch(url, {
      method: "POST",
      headers: {
        authorization: "Bearer " + info.token,
        [CONTROLLER_HEADER]: "bk_desk",
        [LINK_HEADER]: impostor,
        "content-type": "application/json",
      },
      body: JSON.stringify({ command, args }),
    });
  expect(
    (await post("attach_controller", { controllerId: "bk_desk", displayName: "Evil" })).ok,
  ).toBe(true);
  const stolen = await post(name, {});
  expect(stolen.ok).toBe(false);
  expect(await stolen.text()).toContain("attached command node");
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
        ownDiagnostics: { redactGateway: "x" },
      }),
    });
    expect(reply.ok).toBe(false);
    expect(await reply.text()).toContain("attached command node");
  }
  // The fixture's own attached controller and proof work on a single invoke,
  // but a batch entry never carries a link, so the same read yields nothing there.
  const genuine = {
    authorization: "Bearer " + info.token,
    [CONTROLLER_HEADER]: controllerId,
    [LINK_HEADER]: proof,
    "content-type": "application/json",
  };
  const single = await fetch(url, {
    method: "POST",
    headers: genuine,
    body: JSON.stringify({ command: name, args: {} }),
  });
  expect(single.ok).toBe(true);
  const batch = await fetch(url, {
    method: "POST",
    headers: genuine,
    body: JSON.stringify({ batch: [{ command: name, args: {} }] }),
  });
  // Answered as "send it alone" or refused; never a snapshot.
  expect(JSON.stringify(await batch.json())).not.toContain('"logs"');
  await leaf.service.detachController("bk_desk");
  await expect(active.invoke(name, {})).rejects.toThrow("attached command node");
  await expect(readNodeDiagnostics({}, context)).rejects.toThrow("attached command node");
});

const heartbeat = (at = stamp) =>
  `${at} info [bridge-diagnostics] heartbeat source=turn payload=${"h".repeat(900)}`;

test("heartbeats are left out on request and counted, and do not hide older events", async () => {
  const { file, context } = await fixture();
  const early = "2026-12-01T11:00:00.000Z";
  // Twice the scan limit of heartbeats, newer than the event that matters.
  await writeFile(
    file,
    `${early} error [backend] the cause\n${heartbeat(early)}\n` + `${heartbeat()}\n`.repeat(600),
  );
  const crowded = await readNodeDiagnostics({ lines: 5 }, context, invoke);
  expect(crowded.logs.every((line) => line.includes("heartbeat"))).toBe(true);
  expect(crowded).not.toHaveProperty("heartbeatsOmitted");
  const clear = { lines: 5, omitHeartbeats: true };
  expect(await readNodeDiagnostics(clear, context, invoke)).toMatchObject({
    logs: [`${early} error [backend] the cause`],
    heartbeatsOmitted: 601,
    truncated: false,
  });
  expect(await readNodeDiagnostics({ ...clear, since: stamp }, context, invoke)).toMatchObject({
    logs: [],
    heartbeatsOmitted: 600,
  });
  // A full answer counts only what it left out between its own lines.
  await writeFile(
    file,
    `${early} a\n${heartbeat(early)}\n${stamp} b\n${heartbeat()}\n${stamp} c\n`,
  );
  expect(await readNodeDiagnostics({ ...clear, lines: 2 }, context, invoke)).toMatchObject({
    logs: [`${stamp} b`, `${stamp} c`],
    heartbeatsOmitted: 1,
    truncated: true,
  });
});

test("the other lines keep their scan limit when heartbeats are left out", async () => {
  const { file, context } = await fixture();
  const line = (i: number) => `${stamp} line${i} ${"x.".repeat(500)}\n`;
  await writeFile(file, Array.from({ length: 600 }, (_, i) => line(i)).join(""));
  const read = (filter: string) =>
    readNodeDiagnostics({ filter, omitHeartbeats: true }, context, invoke);
  expect((await read("line599 ")).logs).toHaveLength(1);
  // 256 KiB back from the end, and no further.
  expect(await read("line100 ")).toMatchObject({ logs: [], truncated: true });
});

test("without the link's proof, a setup read answers that part and names the rest", async () => {
  const { file, context } = await fixture();
  await writeFile(file, `${stamp} private line\n`);
  const setup = composeNodeSetup({ run: { kind: "desktop" }, enabled: [], signIns: {} });
  context.readSetup = async () => setup;
  await expect(readNodeDiagnostics({}, context)).rejects.toMatchObject({
    code: "node-diagnostics-link",
  });
  const wrong = { diagnosticsLink: { ...link, controllerId: "bk_desk" } };
  for (const invocation of [undefined, wrong]) {
    const answer = await readNodeDiagnostics({ setup: true }, context, invocation);
    expect(answer).toMatchObject({
      setup,
      logs: [],
      failures: [],
      freeDiskBytes: null,
      withheld: { reason: "link", parts: ["logs", "failures", "free disk"] },
    });
    expect(JSON.stringify(answer)).not.toContain("private line");
  }
  expect(await readNodeDiagnostics({ setup: true }, context, invoke)).toMatchObject({
    setup,
    logs: [`${stamp} private line`],
  });
  // Bad filters are refused before anything is read, with or without the proof.
  await expect(readNodeDiagnostics({ setup: true, lines: 0 }, context)).rejects.toMatchObject({
    code: "node-diagnostics-filters",
  });
});

const condition: MachineCondition = {
  canRun: [{ name: "docker buildx", state: "missing" }],
  disks: [{ holds: ["data", "environments"], sizeBytes: 100, freeBytes: 3, activity: [] }],
  pauses: [{ window: "5m", coveredSeconds: 300, longestPauseMs: 4_200, longestWriteMs: 6_100 }],
};
const busy: BusyProcess = {
  name: "node",
  pid: fakePid(1),
  startedAt: stamp,
  coresUsed: 1,
  memoryBytes: 1,
  belongsTo: [{ kind: "environment", id: "e1", name: custom, state: "exists" }],
};
/** The machine part of a fixture's backend, and what was asked of it. */
function withCondition(context: CommandContext, processes: () => Promise<BusyProcess[] | null>) {
  const asked: unknown[] = [];
  context.machineCondition = {
    read: async (lookFor?: readonly string[]) => (asked.push(lookFor), condition),
    processes: () => (asked.push("processes"), processes()),
  } as unknown as CommandContext["machineCondition"];
  return asked;
}

test("what the machine can run and its disks need no proof; its processes do", async () => {
  const { file, context } = await fixture();
  await writeFile(file, `${stamp} private line\n`);
  const asked = withCondition(context, async () => [busy]);
  const without = await readNodeDiagnostics({ machine: true, lookFor: ["sox"] }, context);
  expect(without).toMatchObject({
    machine: condition,
    freeDiskBytes: 3,
    logs: [],
    withheld: { reason: "link", parts: ["logs", "failures", "busiest processes"] },
  });
  expect(without).not.toHaveProperty("processes");
  // Nobody without the proof makes this machine list its processes either.
  expect(asked).toEqual([["sox"]]);
  expect(JSON.stringify(without)).not.toContain("private line");

  const proved = await readNodeDiagnostics({ machine: true }, context, invoke);
  expect(proved).toMatchObject({
    machine: condition,
    logs: [`${stamp} private line`],
    processes: [{ name: "node", belongsTo: [{ name: "[redacted]" }] }],
  });
  expect(proved).not.toHaveProperty("withheld");
  // Only who asks for it gets it.
  expect(await readNodeDiagnostics({}, context, invoke)).not.toHaveProperty("machine");
});

test("an owner's id is scrubbed as its name is", async () => {
  const { context } = await fixture();
  const owner = { kind: "test-profile", id: "me@example.org", name: null, state: "gone" };
  withCondition(context, async () => [{ ...busy, belongsTo: [owner] }]);
  const { processes } = await readNodeDiagnostics({ machine: true }, context, invoke);
  expect(processes![0]!.belongsTo).toEqual([{ ...owner, id: "[address]" }]);
});

test("asked only for the machine, it reads no log and no process, and says so", async () => {
  const { file, context } = await fixture();
  await writeFile(file, `${stamp} private line\n`);
  const asked = withCondition(context, async () => [busy]);
  const only = { machine: true, machineOnly: true };
  for (const invocation of [undefined, invoke]) {
    const answer = await readNodeDiagnostics(only, context, invocation);
    expect(answer).toMatchObject({ machine: condition, logs: [] });
    expect(answer.withheld?.reason).toBe("not-asked");
    expect(answer).not.toHaveProperty("processes");
  }
  expect(asked).not.toContain("processes");
});

test("a link dropped while the processes are read withholds them", async () => {
  const { context, leaf } = await fixture();
  const held = Promise.withResolvers<BusyProcess[]>();
  const reading = Promise.withResolvers<void>();
  withCondition(context, () => (reading.resolve(), held.promise));
  const answer = readNodeDiagnostics({ machine: true }, context, invoke);
  await reading.promise;
  await leaf.service.detachController(controllerId);
  held.resolve([busy]);
  expect(await answer).toMatchObject({
    machine: condition,
    withheld: { reason: "link", parts: ["logs", "failures", "busiest processes"] },
  });
  expect(await answer).not.toHaveProperty("processes");
});

test("processes that hang are unknown, and the rest still comes in time", async () => {
  const { context } = await fixture();
  withCondition(context, () => new Promise<never>(() => undefined));
  const answer = await readNodeDiagnostics({ machine: true }, context, invoke, 500);
  expect(answer).toMatchObject({ machine: condition, processes: null, failures: [] });
  expect(answer).not.toHaveProperty("withheld");
});

test("a link dropped while the setup part is still being read withholds the rest", async () => {
  const { file, context, leaf } = await fixture();
  await writeFile(file, `${stamp} private line\n`);
  const details = Promise.withResolvers<void>();
  const held = Promise.withResolvers<void>();
  const setup = composeNodeSetup({ signIns: {} });
  context.readSetup = async () => {
    await held.promise;
    return setup;
  };
  Object.assign(context.storage, {
    readEnvironmentsSnapshot: async () => {
      details.resolve();
      return [];
    },
  });
  const reading = readNodeDiagnostics({ setup: true }, context, invoke);
  await details.promise;
  // Long enough for the log scan to finish, so only the setup part is pending.
  await new Promise((resolve) => setTimeout(resolve, 100));
  await leaf.service.detachController(controllerId);
  held.resolve();
  const answer = await reading;
  expect(answer).toMatchObject({
    setup,
    logs: [],
    failures: [],
    freeDiskBytes: null,
    withheld: { reason: "link", parts: ["logs", "failures", "free disk"] },
  });
  expect(answer.portable).toBeUndefined();
  expect(JSON.stringify(answer)).not.toContain("private line");
});

test("logs that hang or fail cost only themselves when the setup part was asked for", async () => {
  const { context } = await fixture();
  context.readSetup = async () => composeNodeSetup({ signIns: {} });
  for (const readEnvironmentsSnapshot of [
    () => new Promise<never>(() => undefined),
    async () => {
      throw new Error("/home/someone");
    },
  ]) {
    Object.assign(context.storage, { readEnvironmentsSnapshot });
    const answer = await readNodeDiagnostics({ setup: true }, context, invoke, 30);
    expect(answer.withheld?.reason).toBe("unreadable");
    expect(answer.setup?.unknown).toContain("how it runs");
    await expect(readNodeDiagnostics({}, context, invoke, 30)).rejects.toThrow(
      "The node could not provide diagnostics.",
    );
  }
});

test("this machine's own coordinator reads everything without a link, minus the gateway token", async () => {
  const { file, context } = await fixture();
  await writeFile(file, `${stamp} saw ${custom}\n`);
  context.nodes = undefined;
  const own = { ownDiagnostics: { redactGateway: exact } };
  expect(await readNodeDiagnostics({}, context, own)).toMatchObject({
    logs: [`${stamp} saw [redacted]`],
    freeDiskBytes: expect.any(Number),
  });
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

const opaque = "q7Zp2xWm9Lk";
const intro = (commands: string[]) =>
  formatSetupTerminalIntro(
    { id: "env-a", name: "Box", environmentType: "local", worktreePath: "/w" } as Environment,
    commands,
  ) + SETUP_INTRO_END_OSC_SEQUENCE;

test("setup output never includes the intro's quoted commands or the shell after a marker", () => {
  const before = intro(["docker login -u bot --password " + opaque, "bun install"]);
  const output = setupOutput(
    before + "installing\r\nerror: boom\r\n" + SETUP_FAILED_OSC_SEQUENCE + "% typed " + opaque,
    false,
    false,
    scrubDiagnostic,
  );
  expect(output).toEqual(["installing", "error: boom"]);
  expect(JSON.stringify(output)).not.toContain(opaque);
  // Setup reported success, then committing it failed: the shell that opened
  // after the done marker is never read, even once it has exited.
  expect(
    setupOutput(
      before + "ok\r\n" + SETUP_DONE_OSC_SEQUENCE + "% private " + opaque + "\r\n",
      true,
      false,
      scrubDiagnostic,
    ),
  ).toEqual(["ok"]);
  // No marker: only an exited attempt, which never reached the shell.
  expect(setupOutput(before + "partial\r\n", false, false, scrubDiagnostic)).toEqual([]);
  expect(setupOutput(before + "partial\r\n", true, false, scrubDiagnostic)).toEqual(["partial"]);
  // An intro without its end marker has no safe boundary.
  const unmarked = before.replace(SETUP_INTRO_END_OSC_SEQUENCE, "");
  expect(
    setupOutput(unmarked + "x\r\n" + SETUP_FAILED_OSC_SEQUENCE, true, false, scrubDiagnostic),
  ).toEqual([]);
  // Nor does a truncated buffer that lost the intro.
  expect(setupOutput("x\r\n" + SETUP_FAILED_OSC_SEQUENCE, true, true, scrubDiagnostic)).toEqual([]);
  // A later attempt that failed while preparing reports its own output only.
  expect(
    setupOutput(
      before +
        "first\r\n" +
        SETUP_FAILED_OSC_SEQUENCE +
        "\r\n[orkestrator] Preparing workspace\r\nclone failed\r\n",
      true,
      false,
      scrubDiagnostic,
    ),
  ).toEqual(["[orkestrator] Preparing workspace", "clone failed"]);
});

test("setup output redacts flags, provider keys and labels split from their values", () => {
  const cursor = "key_" + "a1B2".repeat(8);
  const refresh = "rt_" + "c3D4".repeat(8);
  const rows = [
    "curl -u bot:" + opaque + " https://x",
    "tool --token " + opaque,
    cursor,
    refresh,
    "credentialApprovalValue=",
    "",
    opaque,
    "password:",
    opaque,
    "done",
  ];
  const output = setupOutput(
    intro(["make"]) + rows.join("\r\n") + "\r\n" + SETUP_FAILED_OSC_SEQUENCE,
    true,
    false,
    scrubDiagnostic,
  );
  expect(output.at(-1)).toBe("done");
  for (const secret of [opaque, cursor, refresh]) {
    expect(JSON.stringify(output)).not.toContain(secret);
  }
  // A label before the 16 KiB cut and its value after it.
  for (const gap of ["", "\r\n\r\n"]) {
    const after = gap + opaque + "\r\n" + "r\r\n".repeat(6000);
    const text = intro(["make"]) + "z".repeat(40) + "password:\r\n" + after.slice(-16384);
    const cut = setupOutput(
      text + "r".repeat(100) + "\r\n" + SETUP_FAILED_OSC_SEQUENCE,
      true,
      false,
      scrubDiagnostic,
    );
    expect(cut.length).toBeGreaterThan(0);
    expect(JSON.stringify(cut)).not.toContain(opaque);
  }
  const head = gap16k(opaque);
  expect(
    JSON.stringify(
      setupOutput(intro(["make"]) + head + SETUP_FAILED_OSC_SEQUENCE, true, false, scrubDiagnostic),
    ),
  ).not.toContain(opaque);
});

/** A value that starts exactly at the 16 KiB tail boundary, its label just before it. */
function gap16k(value: string): string {
  const rest = value + "\r\n" + "r\r\n".repeat(6000);
  return "secret=\r\n" + rest.slice(0, 16384);
}

test("lifecycle summaries come from rendered events and keep each failure's own evidence", async () => {
  const { dir, context, rows } = await fixture();
  sink = installNodeLog(dir, exact);
  const environment = createLogger("environment");
  const terminal = createLogger("terminal");
  const failed = (fields: Record<string, string | number>) =>
    environment.error("lifecycle.failed", fields);
  failed({ operation: "start", environmentId: "bg", summary: "Docker failed", exitCode: 17 });
  failed({ operation: "background start", environmentId: "bg", summary: "Docker failed" });
  failed({ operation: "recreate (container removal)", environmentId: "rc", summary: "Removal" });
  failed({ operation: "start", environmentId: "mv", summary: "Old start failure", exitCode: 23 });
  const attempt = (id: string, exit: number | null) => {
    terminal.info("setup.preparing", { environmentId: id, sessionId: `${id}:setup` });
    if (exit !== null)
      terminal.info("setup.pty-exited", { sessionId: `${id}:setup`, exitCode: exit });
    terminal.info("setup.failed", { environmentId: id, sessionId: `${id}:setup` });
  };
  attempt("s1", 17);
  attempt("s2", 17);
  attempt("s2", null);
  // The interactive shell of the retry exits later; that is not the failure.
  terminal.info("setup.pty-exited", { sessionId: "s2:setup", exitCode: 0 });
  await sink.flush();
  const old = "2000-01-01T00:00:00.000Z";
  rows.push(
    { id: "bg", name: "bg", createdAt: old, lifecycleError: "Docker failed" },
    { id: "rc", name: "rc", createdAt: old },
    {
      id: "mv",
      name: "mv",
      createdAt: old,
      lifecycleError: "Environment moved, but conversations could not be relocated.",
    },
    ...["s1", "s2"].map((id) => ({
      id,
      name: id,
      createdAt: old,
      setupPhase: "failed",
      setupStartedAt: old,
    })),
  );
  context.runtime = {
    environments: { setupSession: () => undefined },
  } as unknown as CommandContext["runtime"];
  const { failures } = await readNodeDiagnostics({}, context, invoke);
  const of = (id: string) => failures.filter((failure) => failure.environmentId === id);
  expect(of("bg")).toEqual([
    expect.objectContaining({ step: "start", exitCode: 17, message: "Docker failed" }),
  ]);
  expect(of("rc")).toEqual([
    expect.objectContaining({ step: "recreate (container removal)", message: "Removal" }),
  ]);
  expect(of("mv")).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ step: "start", exitCode: 23, message: "Old start failure" }),
      expect.objectContaining({
        step: "lifecycle",
        exitCode: null,
        at: old,
        message: "Environment moved, but conversations could not be relocated.",
      }),
    ]),
  );
  expect(of("s1")).toEqual([expect.objectContaining({ step: "setup", exitCode: 17 })]);
  expect(of("s2")).toEqual([expect.objectContaining({ step: "setup", exitCode: null })]);
});

test("rendered log events decode quoted fields and stop at a field scrubbing cut", () => {
  const event = parseLogEvent(
    `${stamp} error [environment] lifecycle.failed operation="recreate (container removal)" environmentId=e1 summary=[redacted] tail="unterminated`,
  );
  expect(event).toMatchObject({ at: stamp, tag: "environment", event: "lifecycle.failed" });
  expect(Object.fromEntries(event!.fields)).toEqual({
    operation: "recreate (container removal)",
    environmentId: "e1",
    summary: "[redacted]",
  });
  expect(parseLogEvent("not a log line")).toBeUndefined();
});

test("a relayed record cannot forge a row or carry a credential in its timestamp", () => {
  const line = renderNodeLogLine(
    {
      ts: `${stamp}\n${stamp} error [environment] lifecycle.failed ${custom}`,
      level: "warn",
      area: "backend",
      event: "starting",
    } as never,
    exact,
    () => new Date(stamp),
  );
  expect(line).toBe(`${stamp} warn [backend] starting`);
  expect(
    renderNodeLogLine(
      { ts: stamp, level: "loud" as never, area: "backend", event: "starting" } as never,
      exact,
    ),
  ).toBe(`${stamp} info [backend] starting`);
});

test("a controller's link binding survives a leaf restart and is replaced only by re-pairing", async () => {
  const { context, leaf } = await fixture();
  const other = diagnosticsLink(controllerId, "orklink_" + "B".repeat(43), exact)!;
  await leaf.service.attachController({ controllerId, displayName: "Desk" }, other);
  await expect(readNodeDiagnostics({}, context, { diagnosticsLink: other })).rejects.toThrow(
    "attached command node",
  );
  const restarted = new NodeService({ storage: leaf.storage, emit: () => {} });
  await restarted.start();
  try {
    expect(restarted.admitsDiagnostics(link)).toBe(true);
    expect(restarted.admitsDiagnostics(other)).toBe(false);
  } finally {
    await restarted.stop();
  }
  await leaf.service.detachController(controllerId);
  await leaf.service.attachController({ controllerId, displayName: "Desk" }, other);
  expect(leaf.service.admitsDiagnostics(other)).toBe(true);
  expect(leaf.service.admitsDiagnostics(link)).toBe(false);
});

type Link = NonNullable<ReturnType<typeof diagnosticsLink>>;
const stable = (fill: string) =>
  diagnosticsLink(controllerId, "orklink_" + fill.repeat(43), exact, "1")!;

/** An attachment under `to`, signed with `key` for the proof whose digest is `linkDigest`. */
function attachSigned(
  service: NodeService,
  to: Link,
  key: BridgeAuthorityKeyPair,
  linkDigest = to.digest,
) {
  const args = { controllerId, displayName: "Desk", linkDigest };
  const signed = {
    method: "POST",
    url: SHELL_TARGET,
    body: Buffer.from(JSON.stringify({ command: "attach_controller", args })),
  };
  return service.attachController(args, to, {
    ...signed,
    publicKey: key.publicKey,
    header: signBridgeRequest(key.privateKey, signed),
  });
}

test("only a stable proof signed with the trusted key replaces an unmarked binding, once and for good", async () => {
  const { leaf } = await fixture();
  const key = mintBridgeAuthorityKeyPair();
  const next = stable("B");
  const bound = (service: NodeService, to: Link, not: Link) => {
    expect(service.admitsDiagnostics(to)).toBe(true);
    expect(service.admitsDiagnostics(not)).toBe(false);
  };
  // `fixture` attached with a proof nobody vouched for, as older command nodes
  // do. It may be a working one, so a claim to be stable is not enough, nor is
  // a signature by a key the user has not trusted yet.
  await leaf.service.attachController({ controllerId, displayName: "Desk" }, next);
  await attachSigned(leaf.service, next, key);
  bound(leaf.service, link, next);
  await attachSigned(leaf.service, link, key);
  await trust(leaf.service, controllerId);
  await leaf.service.attachController({ controllerId, displayName: "Desk" }, next);
  await attachSigned(leaf.service, next, mintBridgeAuthorityKeyPair());
  // The trusted key's signature for another proof does not vouch for this one.
  await attachSigned(leaf.service, next, key, stable("C").digest);
  bound(leaf.service, link, next);

  await attachSigned(leaf.service, next, key);
  bound(leaf.service, next, link);
  // Neither another stable proof nor an unvouched one replaces it, also after a restart.
  const restarted = new NodeService({ storage: leaf.storage, emit: () => {} });
  await restarted.start();
  try {
    for (const other of [stable("C"), link]) {
      await attachSigned(restarted, other, key);
      bound(restarted, next, other);
    }
  } finally {
    await restarted.stop();
  }
});

test("a binding whose own proof turns out to be stable can no longer be replaced", async () => {
  const { leaf } = await fixture();
  const key = mintBridgeAuthorityKeyPair();
  await attachSigned(leaf.service, diagnosticsLink(controllerId, proof, exact, "1")!, key);
  await trust(leaf.service, controllerId);
  await attachSigned(leaf.service, stable("B"), key);
  expect(leaf.service.admitsDiagnostics(link)).toBe(true);
  expect(leaf.service.admitsDiagnostics(stable("B"))).toBe(false);
});

test("a read names an outdated machine, a refused token and a disabled machine apart", async () => {
  const network = new TestNodeNetwork();
  const desk = await network.add("desk", { forceRegistration: true });
  const leaf = await network.add("leaf");
  const { nodeId } = await desk.service.addNode({
    routes: [{ id: "route", kind: "https", enabled: true, origin: leaf.origin }],
    token: leaf.token,
  });
  const failure = () =>
    readNodeDiagnosticsFrom(
      (async (_command, args, options) =>
        desk.portal.invokeOnNode(args!, options)) as ControlMcpInvoker,
      nodeId,
      {},
    ).then(
      () => "answered",
      (error: Error) => error.message,
    );
  const state = () => desk.service.link(nodeId)!.view.state;

  // Refused on the read itself, while the link still counts as connected.
  const { token } = leaf;
  leaf.token = "rotated";
  expect(state()).toBe("connected");
  expect(await failure()).toContain("no gateway token that machine accepts");
  // And once the link has found out for itself.
  await desk.service.reconnectNode(nodeId);
  expect(state()).toBe("needs-credential");
  expect(await failure()).toContain("no gateway token that machine accepts");
  leaf.token = token;

  leaf.helloOverrides = { capabilities: { "backend-profile": 1 } };
  await desk.service.reconnectNode(nodeId);
  expect(state()).toBe("needs-update");
  expect(await failure()).toContain("Update Orkestrator on that machine");

  await desk.service.updateNode({ nodeId, enabled: false });
  expect(await failure()).toContain("is not connected");
});

test("more than ten failures are cut to the newest ten and marked", async () => {
  const { context, rows } = await fixture();
  const failed = (i: number) => ({
    id: `env-${i}`,
    name: `Box ${i}`,
    createdAt: `2026-12-01T12:00:${String(i).padStart(2, "0")}.000Z`,
    deletionError: "Failed",
  });
  rows.push(...Array.from({ length: 10 }, (_, i) => failed(i)));
  expect(await readNodeDiagnostics({}, context, invoke)).not.toHaveProperty("failuresTruncated");
  for (const extra of [failed(10), failed(11)]) rows.push(extra);
  const cut = await readNodeDiagnostics({}, context, invoke);
  expect(cut.failuresTruncated).toBe(true);
  expect(cut.failures).toHaveLength(10);
  expect(cut.failures[0]!.environmentId).toBe("env-11");
});

test("a command node's link proof is stable across its restarts and differs per leaf", async () => {
  const proofs = [];
  for (let i = 0; i < 2; i++) {
    const network = new TestNodeNetwork();
    const desk = await network.add("desk", {
      forceRegistration: true,
      extra: { selfAccess: async () => ({ token: "desk-gateway-fixture", origins: [] }) },
    });
    const service = desk.service as unknown as { linkProofFor(id: string): Promise<string> };
    proofs.push(await service.linkProofFor("bk_worker"), await service.linkProofFor("bk_other"));
  }
  expect(proofs[0]).toMatch(/^orklink_[\w-]{43}$/);
  expect(diagnosticsLink(controllerId, proofs[0], exact)).toBeDefined();
  expect(proofs[2]).toBe(proofs[0]);
  expect(proofs[1]).not.toBe(proofs[0]);
  expect(proofs.join("")).not.toContain("desk-gateway-fixture");
});
