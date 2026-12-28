import {
  ORKESTRATOR_WORKSPACE_ID,
  coordinatorMainConversation,
  coordinatorRuntimeId,
} from "@orkestrator/protocol/coordinator";
import type { BackendId } from "@orkestrator/protocol/federation";
import { toNodeProjectSummary } from "@orkestrator/protocol/node-summaries";
import { unknownBackendCommandMessage } from "@orkestrator/protocol/unknown-command";
import { MailWorld, type MailActor } from "../agent-mail-world-test-support.js";
import { NodeUnavailableError, receiveCollectedHomeReport } from "../nodes/index.js";
import { LeafNodeMail, emptyNodeMailState, type NodeMailState } from "../nodes/node-mail.js";
import { NodeMailCollector } from "../nodes/node-mail-collector.js";
import { createProject } from "../storage/service.js";
import type { CommandContext, CommandHandler } from "./context.js";
import { HomeStatusSender } from "./home-status-sender.js";
import { registrarFrom } from "./registry-contracts.js";
import { registerNodeCommands } from "./registry-nodes.js";

export const DAY_MS = 24 * 60 * 60_000;

const cleanup: (() => unknown)[] = [];
/** Call from each test file's `afterEach`. */
export async function disposeStatusFleets() {
  for (const step of cleanup.splice(0).reverse()) await step();
}

type FleetProject = { id: string; key: string; world: MailWorld | null };

/**
 * Two isolated machines with real storage, mail and coordinators (a command
 * node and a leaf), plus two that only answer as a machine would: one on an
 * older version and one that is away. Only the agents are simulated.
 */
export async function setupStatusFleet() {
  const command = await MailWorld.create();
  cleanup.push(() => command.close());
  const leaf = await MailWorld.create();
  cleanup.push(() => leaf.close());
  await command.storage.previewServices.updateBackendProfile({
    displayName: "Command",
    expectedRevision: (await command.storage.previewServices.getBackendProfile()).revision,
  });
  const home = (await command.coordinator.ensure(ORKESTRATOR_WORKSPACE_ID)).workspace;
  const conversation = coordinatorMainConversation(home)!;
  await command.coordinator.assignConversationAgent(home.projectId, conversation.id, "codex");
  const setHome = (change: Record<string, unknown>) =>
    command.storage.coordinators.mutateCoordinatorWorkspace(home.projectId, (ws) => ({
      ...ws!,
      conversations: ws!.conversations.map((c) => ({ ...c, ...change })),
    }));
  await setHome({ lastTurnOrigin: "user" });

  const commands = new Map<string, CommandHandler>();
  registerNodeCommands(registrarFrom((name, handler) => commands.set(name, handler)));

  const node = (nodeId: string, displayName: string) => ({
    nodeId,
    view: { displayName },
    available: true,
    freshness: "current",
    loadedAt: 1 as number | null,
    projects: [] as NonNullable<ReturnType<typeof toNodeProjectSummary>>[],
  });
  const nodes = {
    leaf: node("bk_leaf", "Build"),
    old: node("bk_old", "Older"),
    away: { ...node("bk_away", "Laptop"), available: false, freshness: "stale" },
  };
  const link = {
    /** The leaf's link is down although its summaries still say it is there. */
    leafDown: false,
    /** The leaf takes a question, but its answer never arrives. */
    dropReply: false,
  };
  const homeTurn = { state: "working" as "working" | "waiting" | "idle" | "unknown" };
  /** Every command sent to another machine. */
  const routed: { nodeId: string; command: string; args: Record<string, unknown> }[] = [];
  /** How many deliveries were running at once, at most. */
  const load = { now: 0, max: 0 };
  const clock = { offset: 0 };

  const leafMail = new LeafNodeMail(
    {
      load: async () =>
        ((await leaf.storage.nodes.loadNodeMail()) as NodeMailState | null) ?? emptyNodeMailState(),
      mutate: (mutate) =>
        leaf.storage.nodes.mutateNodeMail((value) =>
          mutate((value as NodeMailState | null) ?? emptyNodeMailState()),
        ),
    },
    { attachedControllers: () => [], mostRecentControllerId: () => undefined },
    () => {},
  );

  const createContext = (world: MailWorld): CommandContext => {
    const context = {
      get storage() {
        return world.storage;
      },
      get coordinators() {
        return world.coordinator;
      },
      runtime: { coordinatorRequests: world.coordinatorRequests },
      drainAgentMail: async () => {
        load.now += 1;
        load.max = Math.max(load.max, load.now);
        await new Promise((resolve) => setTimeout(resolve, 5));
        await world.mail.drainInjects();
        load.now -= 1;
      },
      nativeAgents: {
        sessionTurnActivitySnapshot: () => homeTurn.state,
        sessionActivitySnapshot: () => "idle",
      },
      nodeCoordination: { leafMail },
      nodes: {
        selfIdentity: async () => (world === command ? "bk_command" : "bk_leaf"),
        status: async () => ({ nodeId: "bk_command", mode: "command" }),
        listControllers: () => [{ controllerId: "bk_command" }],
        link: () => ({ hello: { domains: { "node-mail": { min: 1, max: 1 } } } }),
      },
      nodePortal: {
        summaries: async () => ({ selfId: "bk_command", nodes: Object.values(nodes) }),
        invokeOnNode: async (input: {
          nodeId: string;
          command: string;
          args: Record<string, unknown>;
        }) => {
          routed.push({ nodeId: input.nodeId, command: input.command, args: input.args });
          if (input.nodeId === "bk_old")
            throw new Error(unknownBackendCommandMessage(input.command));
          if (input.nodeId !== "bk_leaf" || link.leafDown)
            throw new NodeUnavailableError("That node is not connected.");
          const result = await commands.get(input.command)!(input.args, contexts.leaf);
          return link.dropReply && input.command === "deliver_home_status_question"
            ? { outcome: "unknown" }
            : { outcome: "ok", result };
        },
      },
    } as unknown as CommandContext;
    return context;
  };
  const contexts = { command: createContext(command), leaf: createContext(leaf) };
  /** A backend start: a new sender over the same store. */
  const startSender = () => {
    contexts.command.homeStatus?.stop();
    const sender = new HomeStatusSender(contexts.command, () => Date.now() + clock.offset);
    contexts.command.homeStatus = sender;
    return sender;
  };
  startSender();
  cleanup.push(async () => {
    contexts.command.homeStatus!.stop();
    await contexts.command.homeStatus!.idle();
  });

  // The project each world starts with stays out of the list; its checkout is reused.
  const checkouts = new Map<MailWorld, string>();
  for (const world of [command, leaf]) {
    checkouts.set(world, (await world.storage.getProject(world.projectId))!.localPath!);
    await world.storage.removeProject(world.projectId);
  }

  const projects = new Map<string, FleetProject>();
  /** A project whose main coordinator last worked `daysAgo` days ago; null: never. */
  async function addProject(
    where: "command" | "leaf" | "old" | "away",
    name: string,
    daysAgo: number | null = 0,
  ): Promise<FleetProject> {
    const key = `github.com/example/${name}`;
    const gitUrl = `https://${key}.git`;
    const world = where === "command" ? command : where === "leaf" ? leaf : null;
    let id = `${where}-${name}`;
    if (world) {
      const project = await world.storage.addProject(createProject(gitUrl, checkouts.get(world)!));
      id = project.id;
      const { workspace } = await world.coordinator.ensure(id);
      await world.coordinator.assignConversationAgent(
        id,
        coordinatorMainConversation(workspace)!.id,
        "codex",
      );
      if (daysAgo !== null)
        await world.storage.coordinators.mutateCoordinatorWorkspace(id, (ws) => ({
          ...ws!,
          conversations: ws!.conversations.map((c) => ({
            ...c,
            lastTurnStartedAt: new Date(Date.now() - daysAgo * DAY_MS).toISOString(),
          })),
        }));
    }
    if (where !== "command") {
      const list = nodes[where].projects;
      list.push(
        toNodeProjectSummary(nodes[where].nodeId as BackendId, { id, name, gitUrl }, list.length)!,
      );
    }
    const added = { id, key, world };
    projects.set(name, added);
    return added;
  }
  const project = (name: string) => projects.get(name)!;
  /** The project's main coordinator, as the mail world addresses it. */
  async function actor(name: string): Promise<MailActor> {
    const { id, world } = project(name);
    const ws = (await world!.storage.coordinators.getCoordinatorWorkspace(id))!;
    const main = coordinatorMainConversation(ws)!;
    return {
      name,
      environmentId: coordinatorRuntimeId(ws.id, main.id),
      tabId: main.tabId,
      logicalSessionKey: main.logicalSessionKey,
      role: "coordinator",
      conversationId: main.id,
    };
  }
  /** Carriers of the status questions this project's coordinator received. */
  const questions = async (name: string) => {
    const { world } = project(name);
    if (!world) return [];
    return world
      .carriers(await actor(name))
      .flat()
      .filter((carrier) => (carrier.from as { source?: string }).source === "home-status-question");
  };
  async function reply(name: string, body: string, messageId?: string) {
    const { id, world } = project(name);
    const ws = (await world!.storage.coordinators.getCoordinatorWorkspace(id))!;
    const main = coordinatorMainConversation(ws)!;
    return commands.get("answer_home_status_question")!(
      {
        projectId: id,
        coordinatorId: ws.id,
        conversationId: main.id,
        mailboxIncarnationId: main.mailboxIncarnationId,
        messageId: messageId ?? (await questions(name)).at(-1)!.messageId,
        body,
      },
      world === command ? contexts.command : contexts.leaf,
    );
  }

  const collector = new NodeMailCollector({
    selfId: async () => "bk_command" as BackendId,
    nodeName: async () => "Build",
    link: () => ({
      connected: true,
      invoke: async <T>(name: string, args: Record<string, unknown> = {}) =>
        (await commands.get(name)!(args, contexts.leaf)) as T,
    }),
    deliver: async () => {
      throw new Error("Unexpected ordinary project mail");
    },
    deliverHomeReport: (nodeId, report, body, seq) =>
      receiveCollectedHomeReport(command.storage, nodeId, report, body, seq),
  });
  cleanup.push(() => collector.dispose());

  const homeCall = (name: string, args: Record<string, unknown>) =>
    commands.get(name)!(
      {
        coordinatorId: home.id,
        conversationId: conversation.id,
        mailboxIncarnationId: conversation.mailboxIncarnationId,
        ...args,
      },
      contexts.command,
    ) as Promise<Record<string, any>>;
  /** One status question, with every delivery attempt it started finished. */
  async function ask(args: Record<string, unknown> = {}) {
    const answer = await homeCall("ask_home_project_status", {
      requestId: "status-1",
      question: "What is the status?",
      scope: "active",
      ...args,
    });
    await contexts.command.homeStatus!.idle();
    return answer;
  }
  const update = (args: Record<string, unknown> = {}) =>
    homeCall("get_home_status_update", { offset: 0, ...args });
  /** Each project's state in the newest (or named) round. */
  const states = async (args: Record<string, unknown> = {}) =>
    Object.fromEntries(
      ((await update(args)).projects as { project: string; state: string }[]).map((row) => [
        row.project.split("/").at(-1)!,
        row.state,
      ]),
    );
  /** The due job, `ms` after now. */
  async function later(ms: number) {
    clock.offset += ms;
    await contexts.command.homeStatus!.advance();
    await contexts.command.homeStatus!.idle();
  }
  const origin: MailActor = {
    name: "Orkestrator",
    role: "coordinator",
    environmentId: coordinatorRuntimeId(home.id, conversation.id),
    tabId: conversation.tabId,
    logicalSessionKey: conversation.logicalSessionKey,
  };

  return {
    command,
    leaf,
    commands,
    contexts,
    home,
    conversation,
    setHome,
    homeTurn,
    nodes,
    link,
    routed,
    load,
    addProject,
    project,
    actor,
    questions,
    reply,
    ask,
    update,
    states,
    later,
    homeCall,
    startSender,
    collect: () => collector.collect("bk_leaf" as BackendId),
    origin,
  };
}
