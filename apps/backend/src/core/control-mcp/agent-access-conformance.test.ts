/**
 * The description in `coordinator/agent-access.ts` against the code that
 * enforces it. Orkestrator is told what this description says, so each part is
 * held to the real rule: the capabilities a credential is issued with, the
 * tools an environment agent lists, the commands coordinators are denied, and
 * what the mail store does with a message between every two kinds of agent.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  HOME_CONTROL_TOOL_NAMES,
  HOME_PROJECT_TOOL_NAMES,
  ORKESTRATOR_WORKSPACE_ID,
  coordinatorConversationIdFromRuntimeId,
  coordinatorIdFromRuntimeId,
} from "@orkestrator/protocol/coordinator";
import { DEFAULT_AGENT_MESSAGING_SETTINGS } from "@orkestrator/protocol/agent-mail";
import { MailWorld, type MailActor } from "../agent-mail-world-test-support.js";
import { AgentToolsServer } from "../agent-tools.js";
import {
  addPipelineEnvironment,
  endWorkerTurn,
  pipelineSnapshot,
  pipelineWorkerPort,
  savePipeline,
  ScriptedSteerProvider,
  stageSession,
  workerAddress,
} from "../build-pipeline/pipeline-worker-mail-test-support.js";
import type { BuildPipelineContext } from "../build-pipeline/context.js";
import { createCommandRegistry } from "../commands/registry.js";
import type { CommandContext } from "../commands/context.js";
import {
  AGENT_ABILITIES,
  AGENT_KINDS,
  AGENT_MESSAGE_RULES,
  OWN_CONVERSATION_AGENT_TOOLS,
  USER_ONLY,
  agentKindCapabilities,
  agentKindHas,
  agentMessageRule,
  type AgentKind,
  type MessageScope,
} from "../coordinator/agent-access.js";
import { copyCommittedCheckout } from "../git/checkout-template-test-support.js";
import { createProject, StorageService } from "../storage/service.js";
import { COORDINATOR_DENIED_COMMANDS, homeCommandGranted } from "./server.js";
import { COORDINATOR_TOOL_CAPABILITY, coordinatorToolGranted } from "./tools.js";

const ORKESTRATOR_KINDS = ["orkestrator", "orkestrator-side"] as const;
const COORDINATOR_KINDS = AGENT_KINDS.filter((kind) => agentKindCapabilities(kind));
/** Whether the credential a coordinator kind is issued may call `tool`. */
const granted = (kind: AgentKind, tool: string) =>
  coordinatorToolGranted(
    {
      projectId: (ORKESTRATOR_KINDS as readonly string[]).includes(kind)
        ? ORKESTRATOR_WORKSPACE_ID
        : "project-1",
      capabilities: agentKindCapabilities(kind)!,
    },
    tool,
  );

describe("what each kind of agent can do", () => {
  test("every capability a coordinator is issued has a description, and none is invented", () => {
    const issued = new Set(COORDINATOR_KINDS.flatMap((kind) => agentKindCapabilities(kind)!));
    const described = new Set(AGENT_ABILITIES.flatMap(({ capability }) => capability ?? []));
    expect([...described].toSorted()).toEqual([...issued].toSorted());
  });

  test("each named tool is granted to exactly the kinds the description says", () => {
    const named = AGENT_ABILITIES.filter(({ tool }) => tool);
    expect(named.length).toBeGreaterThan(0);
    for (const ability of named)
      expect([
        ability.id,
        COORDINATOR_KINDS.filter((kind) => granted(kind, ability.tool!)),
      ]).toEqual([ability.id, COORDINATOR_KINDS.filter((kind) => agentKindHas(kind, ability))]);
  });

  test("a tool agents in environments share with coordinators is granted to the kinds described", () => {
    // A tool can be granted by a broad capability while its own ability says
    // otherwise, so each shared name is compared, not only each capability.
    const shared = AGENT_ABILITIES.flatMap((ability) =>
      (ability.agentTools ?? [])
        .filter((tool) => COORDINATOR_TOOL_CAPABILITY.has(tool))
        .map((tool) => ({ ability, tool })),
    );
    expect(shared.map(({ tool }) => tool)).toContain("ask_agents");
    for (const { ability, tool } of shared)
      expect([tool, COORDINATOR_KINDS.filter((kind) => granted(kind, tool))]).toEqual([
        tool,
        COORDINATOR_KINDS.filter((kind) => agentKindHas(kind, ability)),
      ]);
    expect(COORDINATOR_KINDS.filter((kind) => granted(kind, "ask_agents"))).toEqual([
      "project-coordinator",
      "project-side",
    ]);
  });

  test("Orkestrator's conversations are granted no tool a project coordinator uses to act", () => {
    const own = new Set<string>([...HOME_CONTROL_TOOL_NAMES, ...HOME_PROJECT_TOOL_NAMES]);
    for (const kind of ORKESTRATOR_KINDS)
      for (const tool of COORDINATOR_TOOL_CAPABILITY.keys())
        if (!own.has(tool)) expect([kind, tool, granted(kind, tool)]).toEqual([kind, tool, false]);
  });

  test("what only the user can do is refused to every coordinator", () => {
    for (const { label, commands } of USER_ONLY) {
      expect(commands.length).toBeGreaterThan(0);
      for (const command of commands) {
        expect([label, command, COORDINATOR_DENIED_COMMANDS.has(command)]).toEqual([
          label,
          command,
          true,
        ]);
        for (const kind of ORKESTRATOR_KINDS)
          expect([command, homeCommandGranted(agentKindCapabilities(kind)!, command, {})]).toEqual([
            command,
            false,
          ]);
      }
    }
  });

  test("the user-only commands exist, so a renamed one cannot leave a stale promise", () => {
    const commands = createCommandRegistry();
    for (const command of USER_ONLY.flatMap((entry) => entry.commands))
      expect([command, commands.has(command)]).toEqual([command, true]);
  });

  test("the tools an agent in an environment lists are all described", async () => {
    const dataDir = await mkdtemp(path.join(tmpdir(), "ork-agent-access-tools-"));
    const storage = new StorageService(dataDir);
    await storage.init();
    await storage.addProject({ id: "project-1", name: "Project", localPath: dataDir } as never);
    await storage.addEnvironment({
      id: "env-1",
      projectId: "project-1",
      name: "Environment",
      branch: "main",
      status: "running",
      createdAt: new Date(0).toISOString(),
      networkAccessMode: "restricted",
      order: 0,
      environmentType: "local",
      worktreePath: dataDir,
    } as never);
    const config = await storage.loadConfig();
    await storage.updateGlobalConfig({
      ...config.global,
      agentMessaging: { ...DEFAULT_AGENT_MESSAGING_SETTINGS, enabled: true },
      experimentalScheduling: true,
    });
    const server = new AgentToolsServer(storage, "127.0.0.1");
    try {
      // Every optional group on: registration reads none of these hosts.
      server.setScheduledJobs({} as never);
      server.setGoalToolHost({} as never);
      server.setTranscriptArtifactToolHost({} as never);
      server.setCredentialToolHost({} as never);
      server.setRichInteractionService({} as never);
      server.setSuborkToolHost({} as never);
      server.setMachineToolHost({} as never);
      server.setWebAnnotationToolHost({} as never);
      server.setAutoPipelineToolHost({ offered: async () => true } as never);
      server.setRemoteAccess({ offered: async () => true } as never);
      await server.start();
      const { url, token } = server.connection("env-1", "project-1", "host", "tab-1");
      const response = await fetch(url, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: "application/json, text/event-stream",
          "content-type": "application/json",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      });
      const text = await response.text();
      const line = text.startsWith("{")
        ? text
        : text
            .split("\n")
            .find((entry) => entry.startsWith("data: "))!
            .slice("data: ".length);
      const listed = (
        JSON.parse(line) as { result: { tools: Array<{ name: string }> } }
      ).result.tools.map(({ name }) => name);
      const described = [
        ...AGENT_ABILITIES.flatMap(({ agentTools }) => agentTools ?? []),
        ...OWN_CONVERSATION_AGENT_TOOLS,
      ];
      expect(listed.toSorted()).toEqual(described.toSorted());
      // And the description gives them to the agents that list them.
      for (const ability of AGENT_ABILITIES)
        if (ability.agentTools) expect(ability.environment).toBeDefined();
    } finally {
      await server.stop();
      await rm(dataDir, { recursive: true, force: true });
    }
  });
});

/**
 * Every kind of agent in two projects and beside Orkestrator, on one machine,
 * over the real mail store, coordinator command and drain.
 */
class AccessWorld {
  private constructor(
    readonly world: MailWorld,
    readonly other: MailWorld,
    readonly actors: Record<MessageScope, Partial<Record<AgentKind, MailActor>>>,
    /** A second agent of each kind that has one, for a message between two of a kind. */
    readonly peers: Partial<Record<AgentKind, MailActor>>,
    private readonly pipeline: { ctx: () => BuildPipelineContext },
  ) {}

  static async create(permissive: boolean): Promise<AccessWorld> {
    let ctx: BuildPipelineContext | null = null;
    const world = await MailWorld.create({
      coordinatorOtherEnvironments: permissive,
      pipelineWorkers: (storage) => {
        const port = pipelineWorkerPort(storage, new ScriptedSteerProvider());
        ctx = port.ctx;
        return port.workerMail;
      },
    });
    const { storage, coordinator } = world;
    const checkout = await copyCommittedCheckout(path.join(world.root, "other-checkout"));
    const project = await storage.addProject(
      createProject("https://example.invalid/other-project.git", checkout),
    );
    const otherWorkspace = (await coordinator.ensure(project.id)).workspace;
    await coordinator.assignConversationAgent(
      project.id,
      otherWorkspace.conversations[0]!.id,
      "codex",
    );
    if (permissive)
      await storage.patchRepositorySettings(project.id, { coordinatorOtherEnvironments: true });
    // The same world, seen from its second project.
    const other = Object.create(world, {
      projectId: { value: project.id },
      coordinatorId: { value: otherWorkspace.id },
    }) as MailWorld;
    const config = await storage.loadConfig();
    await storage.updateGlobalConfig({
      ...config.global,
      agentMessaging: {
        ...DEFAULT_AGENT_MESSAGING_SETTINGS,
        allowCrossProject: permissive,
        wakePeers: permissive,
      },
    });
    // Beside Orkestrator: its main conversation and a side one.
    const home = (await coordinator.ensure(ORKESTRATOR_WORKSPACE_ID)).workspace;
    await coordinator.assignConversationAgent(
      ORKESTRATOR_WORKSPACE_ID,
      home.conversations[0]!.id,
      "codex",
    );
    const homeWorld = Object.create(world, {
      projectId: { value: ORKESTRATOR_WORKSPACE_ID },
      coordinatorId: { value: home.id },
    }) as MailWorld;
    const orkestrator = {
      orkestrator: await homeWorld.main(),
      "orkestrator-side": await homeWorld.addSide(),
    };
    const members = async (from: MailWorld, id: string) => ({
      "project-coordinator": await from.main(),
      "project-side": await from.addSide(),
      "environment-agent": await from.addEnvironment(`environment-${id}`),
      "pipeline-agent": await pipelineActor(from, id),
    });
    const own = await members(world, "own");
    const foreign = await members(other, "foreign");
    await storage.synchronizeAgentMailboxes();
    return new AccessWorld(
      world,
      other,
      {
        "same-project": { ...orkestrator, ...own },
        "other-project": { ...orkestrator, ...foreign },
      },
      {
        "project-side": await world.addSide(),
        "environment-agent": await world.addEnvironment("environment-second"),
        "pipeline-agent": await pipelineActor(world, "second"),
      },
      {
        ctx: () => {
          ctx!.workerMailbox = {
            claim: (environment, tab, requestId) =>
              world.mail.claimPipelineWorkerMail(environment, tab, requestId),
            settle: (environment, tab, ids, outcome) =>
              world.mail.settlePipelineWorkerMail(environment, tab, ids, outcome),
          };
          return ctx!;
        },
      },
    );
  }

  private recipient(from: AgentKind, to: AgentKind, scope: MessageScope): MailActor {
    return from === to && scope === "same-project" ? this.peers[to]! : this.actors[scope][to]!;
  }

  /** The same with delivery turned off for the recipient's own tab. */
  async attemptWithDeliveryOff(from: AgentKind, to: AgentKind, scope: MessageScope) {
    const { environmentId, tabId } = this.recipient(from, to, scope);
    const set = (inject: "off" | "inherit") =>
      this.world.storage.updateAgentMailboxPolicy(environmentId, tabId, { inject });
    await set("off");
    try {
      return await this.attempt(from, to, scope);
    } finally {
      await set("inherit");
    }
  }

  /** One message, and whether it was taken and started a turn. */
  async attempt(from: AgentKind, to: AgentKind, scope: MessageScope) {
    const { world } = this;
    const sender = this.actors["same-project"][from]!;
    const recipient = this.recipient(from, to, scope);
    const before = world.wakes(recipient);
    const body = `${from} to ${to} in ${scope}`;
    try {
      await this.send(from, sender, recipient, body);
    } catch (error) {
      return { sent: false, wakes: false, error: String(error) };
    }
    await world.deliver();
    let woken = world.wakes(recipient) > before;
    if (to === "pipeline-agent") {
      const session = pipelineSessions.get(recipient.environmentId)!;
      const ended = await endWorkerTurn(
        world.storage,
        this.pipeline.ctx(),
        session.session,
        session.id,
      );
      woken = ended.started && ended.sent.some((prompt) => prompt.includes(body));
    } else if (woken) {
      await world.finishTurn(recipient, { deliver: false });
    }
    return { sent: true, wakes: woken, error: "" };
  }

  private async send(from: AgentKind, sender: MailActor, recipient: MailActor, body: string) {
    if (!agentKindCapabilities(from)) return this.world.send(sender, recipient, body);
    // A coordinator sends through its command, which holds the project and
    // origin checks; the mail store has the rest.
    const send = createCommandRegistry().get("send_coordinator_agent_mail")!;
    return send(
      {
        projectId: (ORKESTRATOR_KINDS as readonly string[]).includes(from)
          ? ORKESTRATOR_WORKSPACE_ID
          : this.world.projectId,
        coordinatorId: coordinatorIdFromRuntimeId(sender.environmentId)!,
        conversationId: coordinatorConversationIdFromRuntimeId(sender.environmentId)!,
        requestId: crypto.randomUUID(),
        toEnvironmentId: recipient.environmentId,
        toTabId: recipient.tabId,
        body,
      },
      {
        storage: this.world.storage,
        coordinators: this.world.coordinator,
        drainAgentMail: () => this.world.mail.drainInjects(),
        runtime: { coordinatorRequests: this.world.coordinatorRequests },
      } as CommandContext,
    );
  }

  close = () => this.world.close();
}

const pipelineSessions = new Map<
  string,
  { id: string; session: ReturnType<typeof stageSession> }
>();

async function pipelineActor(world: MailWorld, key: string): Promise<MailActor> {
  const environmentId = await addPipelineEnvironment(world);
  const id = crypto.randomUUID();
  const session = stageSession("build", { key });
  session.sessionKey = `${id}:build:0:${key}`;
  pipelineSessions.set(environmentId, { id, session });
  await savePipeline(world.storage, {
    ...pipelineSnapshot(environmentId, world.projectId, [session]),
    id,
  });
  return {
    name: key,
    environmentId,
    ...workerAddress(session),
    logicalSessionKey: session.sessionKey,
    role: "worker",
  };
}

/** Pairs whose only way through is a tool of its own, never agent mail. */
const RELAYED: ReadonlyArray<{ from: AgentKind; to: AgentKind; tools: readonly string[] }> = [
  {
    from: "orkestrator",
    to: "project-coordinator",
    tools: ["delegate_project_work", "ask_project_status", "answer_project_question"],
  },
  {
    from: "project-coordinator",
    to: "orkestrator",
    tools: ["report_project_work", "answer_status_question"],
  },
];
const relayed = (from: AgentKind, to: AgentKind) =>
  RELAYED.find((pair) => pair.from === from && pair.to === to);

/** Only one of it exists here, so there is no second one to write to. */
const alone = (from: AgentKind, to: AgentKind, scope: MessageScope) =>
  from === to &&
  ((ORKESTRATOR_KINDS as readonly string[]).includes(from) ||
    // One project's two mains, on two machines: `node-coordinator-mail.test.ts`.
    (from === "project-coordinator" && scope === "same-project"));

describe.each(AGENT_KINDS.map((kind) => [kind]))("messages from %s", (from) => {
  // Every permission off, as a new installation has it, and every one that
  // lets agents message each other on. A message both take is possible, one
  // neither takes is not, and one only the second takes depends on them.
  let strict: AccessWorld;
  let permissive: AccessWorld;

  beforeAll(async () => {
    strict = await AccessWorld.create(false);
    permissive = await AccessWorld.create(true);
  });
  afterAll(async () => {
    await strict?.close();
    await permissive?.close();
  });

  for (const scope of ["same-project", "other-project"] as const)
    for (const to of AGENT_KINDS) {
      if (alone(from, to, scope)) continue;
      test(`to ${to}, ${scope}, are what the description says`, async () => {
        const results = [
          await strict.attempt(from, to, scope),
          await permissive.attempt(from, to, scope),
        ];
        const seen = (values: boolean[]) =>
          values.every(Boolean) ? "yes" : values.some(Boolean) ? "sometimes" : "no";
        const can = seen(results.map(({ sent }) => sent));
        const rule = agentMessageRule(from, to, scope);
        if (relayed(from, to)) {
          // Their own tools' tests cover a turned-off tab.
          expect([can, rule?.startsTurn]).toEqual(["no", "unless-off"]);
          return;
        }
        expect({ can, errors: results.map(({ error }) => error) }).toMatchObject({
          can: rule?.can ?? "no",
        });
        if (!rule) return;
        // Last, because turning delivery back on releases what waited.
        const off = await permissive.attemptWithDeliveryOff(from, to, scope);
        expect(off).toMatchObject({ sent: true, wakes: false });
        const wakes = seen(results.filter(({ sent }) => sent).map(({ wakes }) => wakes));
        expect(wakes === "yes" ? "unless-off" : wakes).toBe(rule.startsTurn);
      });
    }
});

test("each tool that replaces agent mail works only for that sender's main conversation", async () => {
  const world = await MailWorld.create();
  try {
    const conversations: Partial<Record<AgentKind, MailActor>> = {
      "project-coordinator": await world.main(),
      "project-side": await world.addSide(),
    };
    /** The report tools' commands say who is asking before they look for the request. */
    const refusedAsNotMain = async (kind: AgentKind, tool: string) => {
      const workspace = (await world.storage.coordinators.getCoordinatorWorkspace(
        world.projectId,
      ))!;
      const conversation = workspace.conversations.find(
        ({ id }) => id === conversations[kind]!.conversationId,
      )!;
      const command =
        tool === "report_project_work" ? "report_home_project_work" : "answer_home_status_question";
      const error = await (
        createCommandRegistry().get(command)!(
          {
            projectId: world.projectId,
            coordinatorId: workspace.id,
            conversationId: conversation.id,
            mailboxIncarnationId: conversation.mailboxIncarnationId,
            messageId: "no-such-message",
            requestId: "report",
            status: "progress",
            body: "hello",
          },
          { storage: world.storage, nodes: {} } as CommandContext,
        ) as Promise<unknown>
      ).then(
        () => null,
        (cause: unknown) => String(cause),
      );
      expect(error).not.toBeNull();
      return error!.includes("Original main conversation unavailable");
    };
    for (const { from, tools } of RELAYED)
      for (const tool of tools) {
        const working: AgentKind[] = [];
        for (const kind of COORDINATOR_KINDS) {
          const home = (ORKESTRATOR_KINDS as readonly string[]).includes(kind);
          if (granted(kind, tool) && (home || !(await refusedAsNotMain(kind, tool))))
            working.push(kind);
        }
        expect([tool, working]).toEqual([tool, [from]]);
      }
  } finally {
    await world.close();
  }
  // Nothing skipped above as having no second one of its kind is promised.
  for (const kind of ORKESTRATOR_KINDS)
    expect(agentMessageRule(kind, kind, "same-project")).toBeNull();
  expect(AGENT_MESSAGE_RULES["orkestrator-side"]).toEqual([]);
});
