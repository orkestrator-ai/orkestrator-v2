import {
  ORKESTRATOR_WORKSPACE_ID,
  coordinatorMainConversation,
  coordinatorRuntimeId,
} from "@orkestrator/protocol/coordinator";
import type { CoordinatorActionReceipt } from "@orkestrator/protocol/coordinator-surfaces";
import type { BackendId } from "@orkestrator/protocol/federation";
import { fakePid } from "@orkestrator/protocol/testing/fake-pids";
import { toNodeProjectSummary } from "@orkestrator/protocol/node-summaries";
import { unknownBackendCommandMessage } from "@orkestrator/protocol/unknown-command";
import { LeafNodeMail, emptyNodeMailState, type NodeMailState } from "../nodes/node-mail.js";
import { NodeMailCollector } from "../nodes/node-mail-collector.js";
import { NodeUnavailableError, receiveCollectedHomeReport } from "../nodes/index.js";
import { MailWorld } from "../agent-mail-world-test-support.js";
import type { CommandContext, CommandHandler } from "./context.js";
import { registrarFrom } from "./registry-contracts.js";
import { registerNodeCommands } from "./registry-nodes.js";

const collectors: NodeMailCollector[] = [];
const worlds: MailWorld[] = [];
/** Call from each test file's `afterEach`. */
export async function disposeHomeDelegationWorlds() {
  for (const collector of collectors.splice(0)) collector.dispose();
  for (const world of worlds.splice(0)) await world.close();
}
export const localKey = "github.com/example/client";
export const remoteKey = "github.com/example/server";

/**
 * A command node with Orkestrator's home and a local project, plus a leaf
 * with a remote project, wired through the real node-mail commands.
 */
export async function setupHomeDelegation() {
  const command = await MailWorld.create();
  worlds.push(command);
  const leaf = await MailWorld.create();
  worlds.push(leaf);
  await command.storage.updateProject(command.projectId, {
    gitUrl: "https://" + localKey + ".git",
  });
  const remote = await leaf.storage.updateProject(leaf.projectId, {
    gitUrl: "https://" + remoteKey + ".git",
  });
  const home = (await command.coordinator.ensure(ORKESTRATOR_WORKSPACE_ID)).workspace;
  const conversation = coordinatorMainConversation(home)!;
  await command.coordinator.assignConversationAgent(home.projectId, conversation.id, "codex");
  async function turn(origin: "mail" | "user", filter: string[] = []) {
    await command.storage.coordinators.mutateCoordinatorWorkspace(home.projectId, (ws) => ({
      ...ws!,
      conversations: ws!.conversations.map((c) => ({
        ...c,
        lastTurnOrigin: origin,
        homeMachineFilter: filter,
      })),
    }));
  }
  await turn("user");
  const commands = new Map<string, CommandHandler>();
  registerNodeCommands(registrarFrom((name, handler) => commands.set(name, handler)));
  const remoteNode = {
    nodeId: "bk_leaf",
    view: { displayName: "Build" },
    available: true,
    freshness: "current",
    loadedAt: 1,
    projects: [toNodeProjectSummary("bk_leaf" as BackendId, { ...remote }, 0)!],
  };
  const link = {
    attached: true,
    dropReply: false,
    wrongReceipt: false,
    olderNode: false,
    /** The connection is gone, so nothing sent over it is even written. */
    offline: false,
    /** An older leaf's muted inbox: it keeps the bounce under the request ID. */
    bounced: false,
    /** What the leaf's connection says it supports. */
    capabilities: {} as Record<string, number>,
    /** Runs once the command node has decided to contact the leaf. */
    beforeRoute: undefined as (() => Promise<void>) | undefined,
  };
  // The home main's live turn, as the native activity observer reports it.
  const homeTurn = { state: "working" as "working" | "waiting" | "idle" | "unknown" };
  const routed: Record<string, unknown>[] = [];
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
  const context = (world: MailWorld) =>
    ({
      storage: world.storage,
      coordinators: world.coordinator,
      runtime: { coordinatorRequests: world.coordinatorRequests },
      drainAgentMail: () => world.mail.drainInjects(),
      nativeAgents: { sessionTurnActivitySnapshot: () => homeTurn.state },
      controlMcp: { getSettings: () => ({ running: true }) },
      nodeCoordination: { leafMail },
      nodes: {
        selfIdentity: async () => (world === command ? "bk_command" : "bk_leaf"),
        status: async () => ({ nodeId: "bk_command", mode: "command" }),
        listControllers: () => (link.attached ? [{ controllerId: "bk_command" }] : []),
        link: () =>
          link.offline
            ? null
            : {
                hello: {
                  domains: { "node-mail": { min: 1, max: 1 } },
                  capabilities: link.capabilities,
                },
              },
      },
      nodePortal: {
        summaries: async () => ({ selfId: "bk_command", nodes: [remoteNode] }),
        invokeOnNode: async (input: { command: string; args: Record<string, unknown> }) => {
          if (link.offline) throw new NodeUnavailableError("bk_leaf");
          routed.push(input.args);
          await link.beforeRoute?.();
          // An older leaf advertises node-mail v1 without this command.
          if (link.olderNode) throw new Error(unknownBackendCommandMessage(input.command));
          if (link.bounced)
            return {
              outcome: "ok",
              result: {
                projectId: input.args.projectId,
                delegationId: input.args.delegationId,
                outcome: "rejected",
                messageId: "bounced-message",
              },
            };
          const result = await commands.get(input.command)!(input.args, context(leaf));
          if (link.wrongReceipt)
            return {
              outcome: "ok",
              result: {
                ...input.args,
                projectId: "different",
                outcome: "delivered",
                messageId: "other",
              },
            };
          return link.dropReply ? { outcome: "unknown" } : { outcome: "ok", result };
        },
      },
    }) as unknown as CommandContext;
  const send = (key: string, instructions: string, requestId = "build-1") =>
    commands.get("delegate_home_project_work")!(
      {
        coordinatorId: home.id,
        conversationId: conversation.id,
        mailboxIncarnationId: conversation.mailboxIncarnationId,
        key,
        requestId,
        instructions,
      },
      context(command),
    ) as Promise<Record<string, unknown>>;
  const replayLeaf = () => commands.get("deliver_home_project_work")!(routed[0]!, context(leaf));
  const collector = new NodeMailCollector({
    selfId: async () => "bk_command" as BackendId,
    nodeName: async () => "Build",
    link: () => ({
      connected: true,
      invoke: async <T>(name: string, args: Record<string, unknown> = {}) =>
        (await commands.get(name)!(args, context(leaf))) as T,
    }),
    deliver: async () => {
      throw new Error("Unexpected ordinary project mail");
    },
    deliverHomeReport: (nodeId, report, body, seq) =>
      receiveCollectedHomeReport(command.storage, nodeId, report, body, seq),
  });
  collectors.push(collector);
  const origin = {
    name: "Orkestrator",
    role: "coordinator" as const,
    environmentId: coordinatorRuntimeId(home.id, conversation.id),
    tabId: conversation.tabId,
    logicalSessionKey: conversation.logicalSessionKey,
  };
  const homeCall = (name: string, args: Record<string, unknown>) =>
    commands.get(name)!(
      {
        coordinatorId: home.id,
        conversationId: conversation.id,
        mailboxIncarnationId: conversation.mailboxIncarnationId,
        ...args,
      },
      context(command),
    );
  const tasks = async () =>
    (
      (await homeCall("list_home_project_work", { offset: 0 })) as {
        tasks: Record<string, unknown>[];
      }
    ).tasks;
  const report = async (
    world: MailWorld,
    messageId: unknown,
    status: string,
    body: string,
    requestId = status,
  ) => {
    const ws = (await world.storage.coordinators.getCoordinatorWorkspace(world.projectId))!;
    const main = coordinatorMainConversation(ws)!;
    return commands.get("report_home_project_work")!(
      {
        projectId: ws.projectId,
        coordinatorId: ws.id,
        conversationId: main.id,
        mailboxIncarnationId: main.mailboxIncarnationId,
        messageId,
        requestId,
        status,
        body,
      },
      context(world),
    );
  };
  const collect = () => collector.collect("bk_leaf" as BackendId);
  /**
   * The command node's backend exited after contacting the machine and before
   * it saved the answer: the handoff's receipt is pending, under a dead owner.
   */
  const exitBeforeSaving = async (delegationId: unknown) => {
    const store = command.storage.coordinators as unknown as {
      loadCoordinatorStore(): Promise<{ actionReceipts: CoordinatorActionReceipt[] }>;
      saveCoordinatorChange(
        store: unknown,
        change: { receipts: CoordinatorActionReceipt[] },
      ): Promise<void>;
    };
    const loaded = await store.loadCoordinatorStore();
    const receipt = loaded.actionReceipts.find((item) => item.requestId === delegationId)!;
    receipt.state = "pending";
    receipt.claimPid = fakePid(1);
    receipt.createdAt = new Date(0).toISOString();
    delete receipt.result;
    await store.saveCoordinatorChange(loaded, { receipts: [receipt] });
  };
  return {
    exitBeforeSaving,
    commands,
    context,
    home,
    conversation,
    command,
    leaf,
    turn,
    homeTurn,
    send,
    remoteNode,
    link,
    routed,
    replayLeaf,
    homeCall,
    tasks,
    report,
    collect,
    origin,
    leafMail,
  };
}
