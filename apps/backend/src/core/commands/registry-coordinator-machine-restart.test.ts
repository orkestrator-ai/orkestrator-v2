import { afterEach, beforeEach, expect, setSystemTime, spyOn, test } from "bun:test";
import { mkdirSync } from "node:fs";
import path from "node:path";
import type { HostRestartImpact } from "@orkestrator/protocol/host-maintenance";
import { HOST_RESTART_RETURN_MS } from "@orkestrator/protocol/host-restart";
import { unknownBackendCommandMessage } from "@orkestrator/protocol/unknown-command";
import { MailWorld, type MailActor } from "../agent-mail-world-test-support.js";
import { BackendRuntime } from "../backend-runtime.js";
import { ControlMcpServer } from "../control-mcp/server.js";
import { coordinatorRoleCapabilities, type CoordinatorControlScope } from "../control-mcp/tools.js";
import { HostMaintenanceService } from "../host-maintenance.js";
import { NodeCoordination } from "../nodes/node-coordination.js";
import type { NodeActionRequest } from "../nodes/index.js";
import { NodeUnavailableError } from "../nodes/node-link.js";
import { NodeOutcomeLedger } from "../nodes/node-routing.js";
import type { CommandContext, CommandHandler } from "./context.js";
import { createCommandRegistry } from "./registry.js";
import { requestingTurnRuns } from "./user-turn.js";

// A coordinator restarting Orkestrator on this machine and on others: the real
// tool, command, request store and each machine's own restart record. Only the
// node transport, the turn state and the processes are simulated: `comeBack`
// stands for a process that stopped and started again.

const SELF = "bk_self";
const BUILD = "bk_build";
const LAB = "bk_lab";
const NAMES: Record<string, string> = { [SELF]: "Desk", [BUILD]: "Build node", [LAB]: "Lab node" };
const START = Date.parse("2026-10-16T12:00:00.000Z");

let world: MailWorld;
let main: MailActor;
let mcp: ControlMcpServer;
let scope: CoordinatorControlScope;
let coordination: NodeCoordination;
let context: CommandContext;
let machines: Map<string, Machine>;
let turn: "working" | "idle";
let leafMode: boolean;
/** Each request a machine received, in order. */
let asked: string[];
/** What the portal records about a write whose end it does not know. */
let outcomes: NodeOutcomeLedger;
let unknownOutcomes: number;

interface Machine {
  host: HostMaintenanceService;
  connected: boolean;
  /** Runs the command, then loses its answer, once. */
  loseNextAnswer?: string;
  /** The link waits in vain for this command's answer, whether or not the machine runs it. */
  unanswered?: { command: string; arrives: boolean };
  knowsRestart: boolean;
  impact: HostRestartImpact | null;
}

const idle = (patch: Partial<HostRestartImpact> = {}): HostRestartImpact => ({
  workingAgents: 0,
  waitingAgents: 0,
  activePipelines: 0,
  terminals: 0,
  hostServers: 0,
  measuredAt: new Date().toISOString(),
  ...patch,
});

function startHost(id: string, runsAs: "service" | "manual" = "service", version = "2.50.0") {
  const dataDir = path.join(world.root, `host-${id}`);
  mkdirSync(dataDir, { recursive: true });
  const host = new HostMaintenanceService({
    dataDir,
    updater: runsAs === "manual" ? "none" : "standalone",
    version,
    emit: () => undefined,
    restart: { runsAs, byHand: `restart ${NAMES[id]} by hand` },
    startedAt: new Date().toISOString(),
    readers: { impact: async () => machines.get(id)!.impact! },
  });
  host.init();
  host.markReady();
  return host;
}

/** The machine's process stopped and another one took its place. */
function comeBack(id: string, version?: string) {
  const machine = machines.get(id)!;
  // Starting takes a moment, so it never has the start time of the one before.
  setSystemTime(Date.now() + 1_000);
  machine.host.close();
  machine.host = startHost(id, "service", version);
  machine.connected = true;
}

const jobOn = (id: string) => machines.get(id)!.host.snapshot().restart!.job;

/** What the machine's executor reports once its work has ended. */
function beginRestart(id: string) {
  machines.get(id)!.host.report({ type: "restart", jobId: jobOn(id)!.id, state: "restarting" });
}

async function runOn(id: string, command: string, args: Record<string, unknown>) {
  const machine = machines.get(id)!;
  if (!machine.connected) throw new NodeUnavailableError("That node is not connected.");
  if (!machine.knowsRestart && command.endsWith("host_restart"))
    throw new Error(unknownBackendCommandMessage(command));
  if (command === "request_host_restart") asked.push(id);
  const handler = createCommandRegistry().get(command) as CommandHandler;
  const result = await handler(
    args as never,
    { hostMaintenance: machine.host } as unknown as CommandContext,
  );
  if (!machine.knowsRestart && command === "get_host_maintenance") {
    const { restart: _restart, ...older } = result as Record<string, unknown>;
    return older;
  }
  if (machine.loseNextAnswer === command) {
    machine.loseNextAnswer = undefined;
    throw new NodeUnavailableError("The connection was lost.");
  }
  return result;
}

const nodeList = () =>
  [BUILD, LAB].map((nodeId) => ({
    nodeId,
    displayName: NAMES[nodeId],
    connection: { state: machines.get(nodeId)!.connected ? "connected" : "disconnected" },
  }));

/** This machine's own backend, which a restart of this machine replaces too. */
function startCoordination() {
  coordination = new NodeCoordination({
    storage: world.storage,
    emit: () => undefined,
    nodes: {
      selfIdentity: async () => SELF,
      selfProfile: async () => ({ displayName: NAMES[SELF] }),
      isLeaf: () => leafMode,
      subscribe: () => () => undefined,
      listNodes: async () => ({ nodes: nodeList() }),
      link: () => ({}),
    } as never,
    portal: {
      readModel: { onNodeEvent: () => () => undefined },
      outcomes,
      invokeOnNode: async (call: {
        nodeId: string;
        command: string;
        args: Record<string, unknown>;
        requestKey?: string;
      }) => {
        const { nodeId, command, args, requestKey = crypto.randomUUID() } = call;
        const unanswered = machines.get(nodeId)!.unanswered;
        if (unanswered?.command !== command)
          return { outcome: "ok", result: await runOn(nodeId, command, args) };
        if (unanswered.arrives) await runOn(nodeId, command, args);
        unknownOutcomes += 1;
        const { outcomeId } = await outcomes.record({
          nodeId: nodeId as never,
          command,
          requestKey,
        });
        return { outcome: "unknown", requestKey, outcomeId };
      },
    } as never,
    invoke: async (command, args) => (await runOn(SELF, command, args ?? {})) as never,
    requestingTurnRuns: (request) => requestingTurnRuns(context, request),
  });
  context.nodeCoordination = coordination;
}

beforeEach(async () => {
  setSystemTime(START);
  world = await MailWorld.create();
  main = await world.main();
  machines = new Map();
  asked = [];
  outcomes = new NodeOutcomeLedger();
  unknownOutcomes = 0;
  turn = "working";
  leafMode = false;
  for (const id of [SELF, BUILD, LAB])
    machines.set(id, {
      host: startHost(id),
      connected: true,
      knowsRestart: true,
      // This conversation's own turn is running here.
      impact: idle(id === SELF ? { workingAgents: 1 } : {}),
    });
  context = {
    storage: world.storage,
    coordinators: world.coordinator,
    nativeAgents: { sessionTurnActivitySnapshot: () => turn },
    nodes: {
      selfIdentity: async () => SELF,
      selfProfile: async () => ({ displayName: NAMES[SELF] }),
      isLeaf: () => leafMode,
      listNodes: async () => ({ nodes: nodeList() }),
    },
    runtime: new BackendRuntime({ emit: () => undefined }),
  } as unknown as CommandContext;
  startCoordination();
  const commands = createCommandRegistry();
  mcp = new ControlMcpServer(
    world.root,
    async <T>(command: string, args = {}) => (await commands.get(command)!(args, context)) as T,
  );
  await world.coordinator.assignConversationAgent(world.projectId, main.conversationId!, "claude");
  const { workspace } = await world.coordinator.ensure(world.projectId);
  const conversation = workspace.conversations.find((item) => item.role === "main")!;
  scope = {
    role: "coordinator",
    projectId: world.projectId,
    coordinatorId: world.coordinatorId,
    conversationId: conversation.id,
    mailboxIncarnationId: conversation.mailboxIncarnationId!,
    capabilities: coordinatorRoleCapabilities("main"),
  };
  await turnFrom("user");
});

afterEach(async () => {
  setSystemTime();
  coordination.dispose();
  await mcp.stop();
  for (const { host } of machines.values()) host.close();
  await world.close();
});

async function turnFrom(origin: "user" | "mail") {
  await world.storage.coordinators.mutateCoordinatorWorkspace(world.projectId, (workspace) => ({
    ...workspace!,
    conversations: workspace!.conversations.map((conversation) =>
      conversation.id === scope.conversationId
        ? { ...conversation, lastTurnOrigin: origin, lastTurnStartedAt: new Date().toISOString() }
        : conversation,
    ),
  }));
}

/** The user confirms the one request that waits for it. */
async function approve(): Promise<NodeActionRequest> {
  const [pending] = await coordination.actions.list({ pendingOnly: true });
  return coordination.actions.resolve(pending!.requestId, "approve");
}

interface Answer {
  state: string;
  machines: string[];
  note: string;
  notRestarted?: Array<{ name: string; reason: string }>;
  waitingForWork?: string[];
  thisMachine?: string;
}

async function restart(
  nodeIds: string[],
  input: Record<string, unknown> = {},
  as: Partial<CoordinatorControlScope> = {},
) {
  const answer = await mcp.callCoordinatorTool({ ...scope, ...as }, "restart_nodes", {
    nodeIds,
    requestId: "ask-1",
    ...input,
  });
  return {
    error: answer.isError ? answer.text : null,
    answer: answer.structuredContent as unknown as Answer,
  };
}

/** The next look at every unfinished request, `ms` later. */
async function later(ms = 3_100) {
  setSystemTime(Date.now() + ms);
  await coordination.actions.resumeInterrupted();
}

async function mails(): Promise<string[]> {
  const { messages } = await world.storage.getAgentMailMailbox(main.environmentId, main.tabId);
  const full = await Promise.all(
    messages.map((entry) =>
      world.storage.getAgentMailMessage(main.environmentId, main.tabId, entry.id),
    ),
  );
  return full.map((message) => JSON.stringify(message));
}

test("an idle machine restarts without another question, and its new start time is reported", async () => {
  const { answer } = await restart([BUILD]);
  expect(answer.state).toBe("approved");
  expect(answer.note).toContain("one message reports each machine's outcome");
  expect(jobOn(BUILD)).toMatchObject({ state: "requested", drain: "when-idle" });
  expect(await coordination.actions.list({ pendingOnly: true })).toEqual([]);

  beginRestart(BUILD);
  await later();
  machines.get(BUILD)!.connected = false;
  await later(30_000);
  expect(await mails()).toEqual([]);

  comeBack(BUILD, "2.50.1");
  const since = new Date().toISOString();
  await later();
  const [mail, ...more] = await mails();
  expect(more).toEqual([]);
  expect(mail).toContain(`Build node: restarted, running since ${since} on version 2.50.1.`);
  expect(mail).toContain("Tell the user the outcome");
});

test("a busy machine waits for its work, and says so", async () => {
  machines.get(BUILD)!.impact = idle({ workingAgents: 2 });
  const { answer } = await restart([BUILD]);
  expect(answer).toMatchObject({ state: "approved", waitingForWork: ["Build node"] });
  expect(jobOn(BUILD)).toMatchObject({ drain: "when-idle" });
});

test("interrupting running work asks the user first, naming it", async () => {
  machines.get(BUILD)!.impact = idle({ workingAgents: 2, activePipelines: 1 });
  const { answer } = await restart([BUILD], { now: true });
  expect(answer.state).toBe("pending");
  expect(asked).toEqual([]);
  const [pending] = await coordination.actions.list({ pendingOnly: true });
  expect(pending).toMatchObject({
    kind: "restart-machines",
    targets: [{ nodeId: BUILD, nodeName: "Build node" }],
    machineRestarts: {
      machines: [{ now: true, impact: { workingAgents: 2, activePipelines: 1 } }],
    },
  });
  await coordination.actions.resolve(pending!.requestId, "approve");
  expect(asked).toEqual([BUILD]);
  expect(jobOn(BUILD)).toMatchObject({ state: "requested", drain: "now" });
});

test("a rejected confirmation restarts nothing", async () => {
  machines.get(BUILD)!.impact = idle({ workingAgents: 1 });
  await restart([BUILD], { now: true });
  const [pending] = await coordination.actions.list({ pendingOnly: true });
  await coordination.actions.resolve(pending!.requestId, "reject");
  await later();
  expect(asked).toEqual([]);
  expect((await mails())[0]).toContain("rejected");
});

test("what cannot be measured counts as running work", async () => {
  machines.get(BUILD)!.impact = null;
  expect((await restart([BUILD], { now: true })).answer.state).toBe("pending");
});

test("with nothing running, now needs no confirmation either and still never interrupts", async () => {
  expect((await restart([SELF, BUILD], { now: true })).answer.state).toBe("approved");
  expect(jobOn(BUILD)).toMatchObject({ drain: "when-idle" });
});

test("mail, a timer and a turn that has ended cannot ask", async () => {
  await turnFrom("mail");
  expect((await restart([BUILD])).error).toContain("Only the user can ask");
  await turnFrom("user");
  expect((await restart([BUILD], {}, { turnOrigin: "user" })).error).toContain(
    "Only the user can ask",
  );
  turn = "idle";
  expect((await restart([BUILD])).error).toContain("Only the user can ask");
  expect(asked).toEqual([]);
  expect(await coordination.actions.list()).toEqual([]);
});

test("several machines restart one after another, this one last", async () => {
  await restart([SELF, BUILD, LAB]);
  expect(asked).toEqual([BUILD]);
  beginRestart(BUILD);
  await later();
  expect(asked).toEqual([BUILD]);
  comeBack(BUILD);
  await later();
  expect(asked).toEqual([BUILD, LAB]);
  beginRestart(LAB);
  comeBack(LAB);
  await later();
  expect(asked).toEqual([BUILD, LAB, SELF]);
});

test("the coordinator's own machine: the request goes on in the next process", async () => {
  const { answer } = await restart([SELF]);
  expect(answer.thisMachine).toContain("restart Desk by hand");
  expect(answer.waitingForWork).toEqual([]);
  beginRestart(SELF);
  coordination.dispose();
  setSystemTime(Date.now() + 20_000);
  comeBack(SELF);
  const since = new Date().toISOString();
  startCoordination();
  await coordination.actions.resumeInterrupted();
  expect(asked).toEqual([SELF]);
  expect((await mails())[0]).toContain(`Desk: restarted, running since ${since}`);
});

test("a lost answer is asked again and restarts nothing twice", async () => {
  machines.get(BUILD)!.loseNextAnswer = "request_host_restart";
  await restart([BUILD]);
  const first = jobOn(BUILD)!.id;
  await later();
  expect(jobOn(BUILD)!.id).toBe(first);
  beginRestart(BUILD);
  comeBack(BUILD);
  await later();
  expect(await mails()).toHaveLength(1);

  // The same call again, in any turn, reads the outcome and asks nobody.
  asked = [];
  await turnFrom("mail");
  const { answer } = await restart([BUILD]);
  expect(answer).toMatchObject({ state: "executed" });
  expect(answer.note).toContain("Build node: restarted");
  await later();
  expect(asked).toEqual([]);
});

test("a machine that does not come back is reported with the way by hand, and the rest stay up", async () => {
  await restart([BUILD, LAB]);
  beginRestart(BUILD);
  await later();
  machines.get(BUILD)!.connected = false;
  await later();
  await later(HOST_RESTART_RETURN_MS - 1_000);
  expect(await mails()).toEqual([]);
  await later();
  const [mail] = await mails();
  expect(mail).toContain("has not come back in 10 minutes");
  expect(mail).toContain("restart Build node by hand");
  expect(mail).toContain("Lab node: not restarted, because an earlier machine did not come back");
  expect(asked).toEqual([BUILD]);
});

test("confirming one busy machine interrupts nothing that begins on an idle one", async () => {
  machines.get(BUILD)!.impact = idle({ workingAgents: 1 });
  await restart([BUILD, LAB], { now: true });
  await approve();
  expect(jobOn(BUILD)).toMatchObject({ drain: "now" });
  beginRestart(BUILD);
  machines.get(LAB)!.impact = idle({ workingAgents: 1 });
  comeBack(BUILD);
  await later();
  expect(asked).toEqual([BUILD, LAB]);
  expect(jobOn(LAB)).toMatchObject({ drain: "when-idle" });
});

test("interrupting work on its own machine still waits for the turn that asked", async () => {
  machines.get(SELF)!.impact = idle({ workingAgents: 2 });
  await restart([SELF], { now: true });
  expect((await approve()).state).toBe("approved");
  await later();
  expect(asked).toEqual([]);
  // A turn that began since was never part of what the dialog left out.
  await turnFrom("user");
  await later();
  expect(asked).toEqual([SELF]);
  expect(jobOn(SELF)).toMatchObject({ drain: "now" });
});

test("a machine that says it restarts but keeps running ends the batch", async () => {
  await restart([BUILD, LAB]);
  beginRestart(BUILD);
  await later();
  await later(HOST_RESTART_RETURN_MS - 1_000);
  expect(await mails()).toEqual([]);
  await later();
  const [mail] = await mails();
  expect(mail).toContain("the same Orkestrator still runs");
  expect(mail).toContain("restart Build node by hand");
  expect(mail).toContain("Lab node: not restarted");
  expect(asked).toEqual([BUILD]);
});

test("waiting for work is not taken for a machine that is stuck", async () => {
  await restart([BUILD]);
  machines.get(BUILD)!.host.report({
    type: "restart",
    jobId: jobOn(BUILD)!.id,
    state: "waiting-for-idle",
  });
  for (let hour = 0; hour < 23; hour += 1) await later(60 * 60_000);
  expect(await mails()).toEqual([]);
  expect((await coordination.actions.list())[0]!.state).toBe("approved");
});

test("a machine that never confirms the request ends the batch", async () => {
  machines.get(BUILD)!.unanswered = { command: "request_host_restart", arrives: false };
  await restart([BUILD, LAB]);
  await later();
  await later(HOST_RESTART_RETURN_MS - 10_000);
  expect(await mails()).toEqual([]);
  await later(10_000);
  const [mail] = await mails();
  expect(mail).toContain("has not confirmed in 10 minutes that it was asked to restart");
  expect(mail).toContain("restart Build node by hand");
  expect(asked).toEqual([]);
  expect(outcomes.list()).toEqual([]);
});

test("a request whose end was unknown leaves no notice once the run follows it", async () => {
  machines.get(BUILD)!.unanswered = { command: "request_host_restart", arrives: true };
  await restart([BUILD]);
  expect(unknownOutcomes).toBe(1);
  expect(outcomes.list()).toEqual([]);
  beginRestart(BUILD);
  await later();
  comeBack(BUILD);
  await later();
  expect(asked).toEqual([BUILD]);
  expect((await mails())[0]).toContain("Build node: restarted");
});

test("a run that goes on after a machine did not come back restarts no other", async () => {
  await restart([BUILD, LAB]);
  coordination.dispose();
  // The process ended between saving that and saving what follows from it.
  const stored = (await world.storage.nodes.loadNodeActionRequests()) as NodeActionRequest[];
  Object.assign(stored[0]!.machineRestarts!.machines[0]!, {
    state: "not-back",
    message: "It has not come back.",
  });
  expect(stored[0]!.machineRestarts!.machines[1]!.state).toBe("waiting");
  await world.storage.nodes.saveNodeActionRequests(stored);
  startCoordination();
  await later();
  expect(asked).toEqual([BUILD]);
  const [mail] = await mails();
  expect(mail).toContain("Build node: It has not come back.");
  expect(mail).toContain("Lab node: not restarted, because an earlier machine did not come back");
});

test("an outcome whose message could not be sent is sent by the next process, once", async () => {
  const send = spyOn(world.storage, "sendAgentMail").mockImplementationOnce(async () => {
    throw new Error("The mailbox is busy.");
  });
  await restart([BUILD]);
  beginRestart(BUILD);
  comeBack(BUILD);
  await later();
  expect(send).toHaveBeenCalledTimes(1);
  expect(await mails()).toEqual([]);
  coordination.dispose();
  startCoordination();
  for (let tries = 0; tries < 200 && (await mails()).length === 0; tries += 1) {
    await later();
    await Bun.sleep(1);
  }
  await later();
  const sent = await mails();
  expect(sent).toHaveLength(1);
  expect(sent[0]).toContain("Build node: restarted");
  expect(asked).toEqual([BUILD]);
  send.mockRestore();
});

test("a machine that gives up waiting does not hold up the next one", async () => {
  await restart([BUILD, LAB]);
  const { host } = machines.get(BUILD)!;
  host.report({ type: "restart", jobId: jobOn(BUILD)!.id, state: "failed", error: "Still busy." });
  await later();
  expect(asked).toEqual([BUILD, LAB]);
});

test("a system error and how to restart by hand are two sentences", async () => {
  await restart([BUILD]);
  const error = "EACCES: permission denied, mkdir '/data'";
  machines.get(BUILD)!.host.report({
    type: "restart",
    jobId: jobOn(BUILD)!.id,
    state: "failed",
    error,
  });
  await later();
  expect((await mails())[0]).toContain(`${error}. To restart it by hand: `);
});

test("machines that cannot be asked say why, and the others still restart", async () => {
  machines.get(BUILD)!.knowsRestart = false;
  machines.get(LAB)!.host.close();
  machines.get(LAB)!.host = startHost(LAB, "manual");
  const { answer } = await restart([BUILD, LAB]);
  expect(answer.state).toBe("refused");
  expect(answer.notRestarted).toEqual([
    { name: "Build node", reason: expect.stringContaining("cannot be asked to restart") },
    { name: "Lab node", reason: expect.stringContaining("started by hand") },
  ]);
  expect(answer.notRestarted![1]!.reason).toContain("restart Lab node by hand");
  expect(await coordination.actions.list()).toEqual([]);

  const mixed = await restart([BUILD, SELF], { requestId: "ask-2" });
  expect(mixed.answer).toMatchObject({
    state: "approved",
    notRestarted: [{ name: "Build node" }],
  });
  expect(asked).toEqual([SELF]);
});

test("a machine left out of a batch is named in the repeated answer and in the message", async () => {
  machines.get(BUILD)!.knowsRestart = false;
  await restart([BUILD, LAB]);
  beginRestart(LAB);
  comeBack(LAB);
  await later();
  const reason = expect.stringContaining("cannot be asked to restart");
  const { answer } = await restart([BUILD, LAB]);
  expect(answer).toMatchObject({
    state: "executed",
    notRestarted: [{ name: "Build node", reason }],
  });
  expect(answer.note).toContain("Lab node: restarted");
  const [mail] = await mails();
  expect(mail).toContain("Lab node: restarted");
  expect(mail).toContain("Build node: not restarted. It runs Orkestrator 2.50.0");
  expect(asked).toEqual([LAB]);
});

/** A restart that waits for work, and a request to interrupt that work instead. */
async function replacement() {
  machines.get(BUILD)!.impact = idle({ workingAgents: 1 });
  await restart([BUILD]);
  const waiting = jobOn(BUILD)!;
  await restart([BUILD], { requestId: "ask-now", now: true });
  asked = [];
  return waiting;
}

test("a restart that ran before its replacement was confirmed is enough", async () => {
  const waiting = await replacement();
  beginRestart(BUILD);
  comeBack(BUILD);
  expect(await approve()).toMatchObject({ state: "executed" });
  expect(asked).toEqual([]);
  expect(jobOn(BUILD)).toMatchObject({ id: waiting.id, state: "succeeded" });
});

test("a restart that began before its replacement was confirmed is followed", async () => {
  const waiting = await replacement();
  beginRestart(BUILD);
  expect(await approve()).toMatchObject({ state: "approved" });
  comeBack(BUILD);
  await later();
  expect((await coordination.actions.list()).map(({ state }) => state)).toEqual([
    "executed",
    "executed",
  ]);
  expect(asked).toEqual([]);
  expect(jobOn(BUILD)!.id).toBe(waiting.id);
});

test("a confirmed replacement leaves a different restart alone", async () => {
  const waiting = await replacement();
  const { host } = machines.get(BUILD)!;
  host.cancelRestart(waiting.id);
  const other = host.requestRestart({ requestId: "from-settings" });
  const request = await approve();
  expect(request.state).toBe("failed");
  expect(request.result!.message).toContain("already waiting there");
  expect(asked).toEqual([]);
  expect(jobOn(BUILD)).toMatchObject({ id: other.id, state: "requested" });
});

test("interrupting replaces a restart that still waits for the work", async () => {
  machines.get(BUILD)!.impact = idle({ workingAgents: 1 });
  await restart([BUILD]);
  const waiting = jobOn(BUILD)!;
  machines.get(BUILD)!.host.report({
    type: "restart",
    jobId: waiting.id,
    state: "waiting-for-idle",
  });
  expect((await restart([BUILD], { requestId: "ask-2" })).answer.state).toBe("refused");
  await restart([BUILD], { requestId: "ask-3", now: true });
  const [pending] = await coordination.actions.list({ pendingOnly: true });
  await coordination.actions.resolve(pending!.requestId, "approve");
  await later();
  expect(jobOn(BUILD)).toMatchObject({ state: "requested", drain: "now" });
  expect(jobOn(BUILD)!.id).not.toBe(waiting.id);
});

test("a machine another one controls restarts only itself", async () => {
  leafMode = true;
  expect((await restart([BUILD])).error).toContain("Another machine controls this one");
  expect((await restart([SELF])).answer.state).toBe("approved");
  leafMode = false;
  expect((await restart(["bk_unknown"], { requestId: "ask-4" })).error).toContain(
    "No machine has ID",
  );
});

test("without agent messaging the answer says how to read the outcome", async () => {
  const config = await world.storage.loadConfig();
  await world.storage.updateGlobalConfig({
    ...config.global,
    agentMessaging: { ...config.global.agentMessaging!, enabled: false },
  });
  const { answer } = await restart([BUILD]);
  expect(answer.note).toContain('Repeat this call with requestId "ask-1"');
});
