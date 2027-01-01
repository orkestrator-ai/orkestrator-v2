import { pipelineSnapshot } from "../build-pipeline/pipeline-worker-mail-test-support.js";
import path from "node:path";
import { actionHash } from "../coordinator/action-scope.js";
import { readStoredValue, seedStore, upgradedLaunchReceipt } from "../storage/test-support.js";
/**
 * A coordinator acting on a node it controls, over the real coordinator
 * store: receipts, associations and delegations are kept here with the
 * node's ID, and the work is routed to the node (simulated).
 */
import { registrarFrom } from "./registry-contracts.js";
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { incompatibility, unsupportedField } from "@orkestrator/protocol/contract/errors";

import {
  coordinatorDelegationFromMail,
  parseCoordinatorDelegatedPrompt,
} from "@orkestrator/protocol/review-evidence-frames";
import { MailWorld } from "../agent-mail-world-test-support.js";
import type { CommandContext, CommandHandler } from "./context.js";
import { registerCoordinatorNodeCommands } from "./registry-coordinator-nodes.js";
import { registerControllerWorkflowCommands } from "./registry-controller-workflows.js";
import { registerNodeCommands } from "./registry-nodes.js";
import { createCommandRegistry } from "./registry.js";
import { ControlMcpServer } from "../control-mcp/server.js";
import { coordinatorRoleCapabilities } from "../control-mcp/tools.js";
import { DISPATCH_SETTLE_MS, reconcileTicketAdmissions } from "../ticket-admission.js";
import { CoordinatorRequestFlights } from "../coordinator/request-flights.js";
import { NodeCoordination } from "../nodes/node-coordination.js";
import { NodeCoordinatorRemote } from "../nodes/node-coordinator-remote.js";
import { NodeOutcomeUnknownError, NodeUnavailableError } from "../nodes/node-link.js";

const worlds: MailWorld[] = [];
const servers: ControlMcpServer[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) await server.stop();
  for (const world of worlds.splice(0)) await world.close();
});

const BASE = "b".repeat(40);

/** A Multi Review record the node reports, valid as the protocol reads it. */
function review(id: string, phase: string) {
  const at = new Date().toISOString();
  const row = { agent: "codex", model: "gpt-5.6-codex" };
  return {
    id,
    version: 1,
    controller: "backend",
    environmentId: "leaf-env",
    projectId: "p-leaf",
    targetBranch: "main",
    reviewers: [{ ...row, id: "reviewer-0", status: "pending" }],
    addressFindingsModel: row,
    phase,
    backendRevision: 0,
    createdAt: at,
    updatedAt: at,
  };
}

async function setup(
  options: {
    available?: boolean;
    hasCopy?: boolean;
    leafProjectId?: string;
    answers?: Record<string, unknown>;
    /** The leaf's hello capabilities; the default is a leaf from before node-mail-steer. */
    capabilities?: Record<string, number>;
    /** The leaf's hello `domains` (plan item 1010); absent is a pre-contract leaf. */
    domains?: Record<string, { min: number; max: number }>;
  } = {},
) {
  const world = await MailWorld.create({ statusWakes: { coalesceMs: 0 } });
  worlds.push(world);
  await world.storage.updateProject(world.projectId, { gitUrl: "git@github.com:acme/site.git" });
  const main = await world.main();
  const routed: Array<{
    command: string;
    args: Record<string, unknown>;
    requestKey?: string;
    envelope?: unknown;
  }> = [];
  let unknownOnce: string | null = null;
  const answers: Record<string, unknown> = {
    get_environment: { id: "leaf-env", projectId: "p-leaf", name: "leaf-env", status: "running" },
    create_controller_environment: { id: "leaf-env", status: "stopped" },
    deliver_node_mail: { messageId: "m1", toTabId: "startup-agent" },
    start_controller_build_pipeline: (args: Record<string, unknown>) => ({
      id: "pipeline-leaf",
      projectId: "p-leaf",
      environmentId: "leaf-env",
      coordinatorLaunchId: args.coordinatorLaunchId,
    }),
    get_build_pipeline: { snapshot: { id: "pipeline-leaf", projectId: "p-leaf" }, revision: 1 },
    verify_project_launch_base: { contained: true },
    // Ticket admission reads the destination's projects and their builds
    // before it reserves a launch there (ticket-admission-copies.ts).
    get_projects: () =>
      options.hasCopy === false
        ? []
        : [{ id: options.leafProjectId ?? "p-leaf", gitUrl: "git@github.com:acme/site.git" }],
    list_build_pipelines: () => [],
    ...options.answers,
  };
  const context = {
    storage: world.storage,
    coordinators: world.coordinator,
    runtime: { coordinatorRequests: new CoordinatorRequestFlights() },
    nodes: {
      mode: () => "command",
      status: async () => ({ nodeId: "bk_cmd", mode: "command" }),
      link: (nodeId: string) =>
        nodeId === "bk_leaf"
          ? {
              invokeCommand: async ({ name }: { name: string }, args: Record<string, unknown>) => {
                const read = answers[name];
                return typeof read === "function" ? read(args) : null;
              },
              hello: {
                capabilities: options.capabilities ?? {
                  "node-attachment": 1,
                  "node-coordinator-build-origin": 1,
                  "node-coordinator-build-ticket": 1,
                },
                domains: options.domains ?? { "node-mail": { min: 1, max: 1 } },
              },
            }
          : null,
    },
    nodePortal: {
      summaries: async () => ({
        selfId: "bk_cmd",
        nodes: [
          {
            nodeId: "bk_leaf",
            available: options.available ?? true,
            view: { displayName: "Build box" },
            projects:
              options.hasCopy === false
                ? []
                : [
                    {
                      ref: { projectId: options.leafProjectId ?? "p-leaf" },
                      repositoryHint: "github.com/acme/site",
                    },
                  ],
          },
        ],
      }),
      invokeOnNode: async (
        input: {
          command: string;
          args: Record<string, unknown>;
          requestKey?: string;
        },
        options?: { envelope?: unknown },
      ) => {
        routed.push(options?.envelope ? { ...input, envelope: options.envelope } : input);
        if (unknownOnce === input.command) {
          unknownOnce = null;
          // The destination may already have committed before the reply was lost.
          const lost = answers[input.command];
          if (input.command === "start_controller_build_pipeline" && typeof lost === "function")
            await lost(input.args);
          return { outcome: "unknown" };
        }
        const answer = answers[input.command];
        return {
          outcome: "ok",
          result: typeof answer === "function" ? await answer(input.args) : answer,
        };
      },
    },
  } as unknown as CommandContext;
  const commands = new Map<string, CommandHandler>();
  registerCoordinatorNodeCommands(registrarFrom((name, handler) => commands.set(name, handler)));
  const scope = {
    projectId: world.projectId,
    coordinatorId: world.coordinatorId,
    conversationId: main.conversationId!,
  };
  const run = (name: string, args: Record<string, unknown>, signal?: AbortSignal) =>
    commands.get(name)!(args, context, signal ? { signal } : undefined) as Promise<
      Record<string, unknown>
    >;
  const associations = async () =>
    (await world.storage.coordinators.listCoordinatorWorkflowAssociations(world.projectId)).filter(
      (entry) => entry.nodeId === "bk_leaf",
    );
  /** The coordinator's own MCP tool, over these commands and the real registry's. */
  const tool = async (name: string, input: Record<string, unknown>) => {
    const registry = createCommandRegistry();
    const server = new ControlMcpServer(
      world.root,
      async <T>(command: string, args = {}, options?: { signal?: AbortSignal }) =>
        (await (commands.get(command) ?? registry.get(command))!(args, context, options)) as T,
    );
    servers.push(server);
    const { workspace } = await world.coordinator.ensure(world.projectId);
    const conversation = workspace.conversations.find((item) => item.id === scope.conversationId)!;
    return server.callCoordinatorTool(
      {
        role: "coordinator",
        ...scope,
        mailboxIncarnationId: conversation.mailboxIncarnationId!,
        capabilities: coordinatorRoleCapabilities("main"),
      },
      name,
      input,
    );
  };
  return {
    world,
    tool,
    main,
    scope,
    run,
    routed,
    associations,
    context,
    loseNext: (command: string) => {
      unknownOnce = command;
    },
  };
}

const launchInput = (projectId: string) => ({
  projectId,
  initialPrompt: "Fix the parser",
  environmentType: "local",
  delegationBaseBranch: "main",
  delegationBaseCommit: BASE,
});

describe("launch_coordinator_node_environment", () => {
  test("creates on the node's copy, records where reports go, starts it and opens the delegation", async () => {
    const { run, routed, scope, main, associations } = await setup();

    const result = await run("launch_coordinator_node_environment", {
      scope,
      requestId: "launch-1",
      nodeId: "bk_leaf",
      input: launchInput(scope.projectId),
    });

    expect(result).toMatchObject({ coordinatorDelegationOpened: true });
    const create = routed.find((entry) => entry.command === "create_controller_environment")!;
    expect(create.args.input).toMatchObject({ projectId: "p-leaf" });
    expect(String((create.args.input as { initialPrompt: string }).initialPrompt)).toContain(
      'send_message to toEnvironmentId "coordinator"',
    );
    expect(create.args.presentation).toMatchObject({ kind: expect.any(String) });
    expect(
      routed.find((entry) => entry.command === "record_node_environment_origin")!.args,
    ).toEqual({
      environmentId: "leaf-env",
      controllerId: "bk_cmd",
      coordinatorEnvironmentId: main.environmentId,
      coordinatorTabId: main.tabId,
    });
    expect(routed.some((entry) => entry.command === "start_environment_background")).toBe(true);
    const [association] = await associations();
    expect(association).toMatchObject({
      kind: "environment",
      resourceId: "leaf-env",
      nodeId: "bk_leaf",
      pending: false,
      baseCommit: BASE,
      delegation: {
        state: "running",
        workerTabId: "startup-agent",
        request: { summary: "Fix the parser", source: "default" },
      },
    });

    // A retry of the same request finds the first launch.
    const creates = routed.filter((entry) => entry.command === "create_controller_environment");
    const replay = await run("launch_coordinator_node_environment", {
      scope,
      requestId: "launch-1",
      nodeId: "bk_leaf",
      input: launchInput(scope.projectId),
    });
    expect(routed.filter((entry) => entry.command === "create_controller_environment")).toEqual(
      creates,
    );
    expect(replay.replayed).toBe(true);
    expect(await associations()).toHaveLength(1);
  });

  test("the frame sent to the node says when the turn arose from agent mail", async () => {
    let created = 0;
    const { run, routed, scope, world } = await setup({
      answers: {
        // A worker per launch, so each opens its own delegation.
        create_controller_environment: () => ({ id: `leaf-env-${++created}`, status: "stopped" }),
      },
    });
    const setOrigin = (origin: "user" | "mail") =>
      world.storage.coordinators.mutateCoordinatorWorkspace(world.projectId, (workspace) => ({
        ...workspace!,
        conversations: workspace!.conversations.map((item) =>
          item.id === scope.conversationId ? { ...item, lastTurnOrigin: origin } : item,
        ),
      }));
    const launched = async (requestId: string, turnOrigin?: "user" | "mail") => {
      await run("launch_coordinator_node_environment", {
        scope: { ...scope, ...(turnOrigin ? { turnOrigin } : {}) },
        requestId,
        nodeId: "bk_leaf",
        input: launchInput(scope.projectId),
      });
      const create = routed.filter((entry) => entry.command === "create_controller_environment");
      const args = create.at(-1)!.args;
      const parsed = parseCoordinatorDelegatedPrompt(
        String((args.input as { initialPrompt: string }).initialPrompt),
      );
      expect(parsed?.source).toBe("Fix the parser");
      expect((args.presentation as { frame?: string }).frame).toBe(parsed!.frame);
      return coordinatorDelegationFromMail(parsed!.frame);
    };
    await setOrigin("mail");
    expect(await launched("from-mail")).toBe(true);
    await setOrigin("user");
    expect(await launched("from-user")).toBe(false);
    expect(await launched("scheduled-from-mail", "mail")).toBe(true);
  });

  test("a lost answer leaves the receipt pending and says the outcome is unknown", async () => {
    const { run, scope, loseNext, associations } = await setup();
    loseNext("create_controller_environment");

    await expect(
      run("launch_coordinator_node_environment", {
        scope,
        requestId: "launch-2",
        nodeId: "bk_leaf",
        input: launchInput(scope.projectId),
      }),
    ).rejects.toThrow("outcome is unknown");
    const [association] = await associations();
    expect(association?.pending).toBe(true);
  });

  test("a lost start answer for a worker the node did start still opens the delegation", async () => {
    const { run, scope, loseNext, associations } = await setup();
    loseNext("start_environment_background");

    const result = await run("launch_coordinator_node_environment", {
      scope,
      requestId: "launch-lost-start",
      nodeId: "bk_leaf",
      input: launchInput(scope.projectId),
    });

    expect(result.startError).toBeUndefined();
    expect(result).toMatchObject({ coordinatorDelegationOpened: true });
    const [association] = await associations();
    expect(association?.delegation).toMatchObject({ state: "running" });
  });

  test("a lost start answer for a worker that is still stopped reports the start error", async () => {
    const { run, scope, loseNext, associations } = await setup({
      answers: {
        get_environment: {
          id: "leaf-env",
          projectId: "p-leaf",
          name: "leaf-env",
          status: "stopped",
        },
      },
    });
    loseNext("start_environment_background");

    const result = await run("launch_coordinator_node_environment", {
      scope,
      requestId: "launch-lost-start-stopped",
      nodeId: "bk_leaf",
      input: launchInput(scope.projectId),
    });

    expect(String(result.startError)).toContain("outcome is unknown");
    expect(result).toMatchObject({ coordinatorDelegationOpened: false });
    const [association] = await associations();
    expect(association?.delegation).toBeUndefined();
  });

  test("refuses a node without a copy, a disconnected node and this node", async () => {
    const noCopy = await setup({ hasCopy: false });
    await expect(
      noCopy.run("launch_coordinator_node_environment", {
        scope: noCopy.scope,
        requestId: "x",
        nodeId: "bk_leaf",
        input: launchInput(noCopy.scope.projectId),
      }),
    ).rejects.toThrow("request_project_on_node");
    const down = await setup({ available: false });
    await expect(
      down.run("launch_coordinator_node_environment", {
        scope: down.scope,
        requestId: "x",
        nodeId: "bk_leaf",
        input: launchInput(down.scope.projectId),
      }),
    ).rejects.toThrow("not connected");
    await expect(
      down.run("launch_coordinator_node_environment", {
        scope: down.scope,
        requestId: "x",
        nodeId: "bk_cmd",
        input: launchInput(down.scope.projectId),
      }),
    ).rejects.toThrow("omit nodeId");
  });
});

test("node delegation-open persists bounded request selection on the owning association", async () => {
  const { run, scope, associations } = await setup();
  const request = {
    summary: "Inspect remote parser",
    agent: "codex",
    model: "model-a",
    reasoning: "high",
    source: "requested",
  };
  await run("open_coordinator_node_delegation", {
    scope,
    nodeId: "bk_leaf",
    environmentId: "leaf-env",
    tabId: "worker-tab",
    requestId: "open-metadata",
    request,
  });
  expect((await associations())[0]).toMatchObject({
    nodeId: "bk_leaf",
    resourceId: "leaf-env",
    delegation: { workerTabId: "worker-tab", request },
  });
});

describe("send_coordinator_node_mail", () => {
  test("side agents are denied before any remote mail side effect", async () => {
    const { world, run, scope, routed, associations } = await setup();
    const side = await world.addSide();
    await expect(
      run("send_coordinator_node_mail", {
        scope: { ...scope, conversationId: side.conversationId },
        nodeId: "bk_leaf",
        requestId: "side",
        toEnvironmentId: "leaf-env",
        body: "Do work",
      }),
    ).rejects.toThrow("only message the main coordinator");
    expect(routed).toEqual([]);
    expect(await associations()).toEqual([]);
  });

  for (const placement of ["stored", "bounced", "inject-held"]) {
    test(`${placement} remote mail opens no delegation and names a stopped recipient`, async () => {
      const { run, scope, associations } = await setup({
        answers: {
          get_environment: { id: "leaf-env", projectId: "p-leaf", status: "stopped" },
          deliver_node_mail: {
            messageId: "m1",
            toTabId: "startup-agent",
            placement,
            placementReason: "hold-reason",
          },
        },
      });
      const result = await run("send_coordinator_node_mail", {
        scope,
        nodeId: "bk_leaf",
        requestId: placement,
        toEnvironmentId: "leaf-env",
        body: "hello",
      });
      expect(result.coordinatorDelegationOpened).toBe(false);
      expect(result).toMatchObject({ placement, placementReason: "hold-reason" });
      expect(result.deliveryNote).toContain('start_environment with nodeId "bk_leaf"');
      expect(await associations()).toEqual([]);
    });
  }

  test("asking a remote worker opens a delegation; a follow-up joins it", async () => {
    const { run, scope, routed, associations } = await setup();

    const first = await run("send_coordinator_node_mail", {
      scope,
      nodeId: "bk_leaf",
      requestId: "ask-1",
      toEnvironmentId: "leaf-env",
      body: "Run the tests.",
    });
    expect(first).toMatchObject({ coordinatorDelegationOpened: true, toTabId: "startup-agent" });
    expect((await associations())[0]?.delegation?.request).toMatchObject({
      summary: "Run the tests.",
    });
    expect(routed.find((entry) => entry.command === "deliver_node_mail")!.args).toMatchObject({
      controllerId: "bk_cmd",
      toEnvironmentId: "leaf-env",
      body: "Run the tests.",
    });

    await run("send_coordinator_node_mail", {
      scope,
      nodeId: "bk_leaf",
      requestId: "ask-2",
      toEnvironmentId: "leaf-env",
      body: "Also lint.",
    });
    const open = (await associations()).filter((entry) => entry.delegation?.state === "running");
    expect(open).toHaveLength(1);
  });
  test("names the recipient by what its node reports, or by the environment it read", async () => {
    const reported = await setup({
      answers: {
        deliver_node_mail: {
          messageId: "m1",
          toTabId: "startup-agent",
          toEnvironmentName: "fix-login-bug",
          toTabName: "Claude 2",
        },
      },
    });
    expect(
      await reported.run("send_coordinator_node_mail", {
        scope: reported.scope,
        nodeId: "bk_leaf",
        requestId: "named",
        toEnvironmentId: "leaf-env",
        body: "Fix it.",
      }),
    ).toMatchObject({
      node: expect.any(String),
      toEnvironmentName: "fix-login-bug",
      toTabName: "Claude 2",
    });
    // An older node reports no names: the environment it was read as stands in.
    const older = await setup();
    const result = await older.run("send_coordinator_node_mail", {
      scope: older.scope,
      nodeId: "bk_leaf",
      requestId: "older",
      toEnvironmentId: "leaf-env",
      body: "Fix it.",
    });
    expect(result.toEnvironmentName).toBe("leaf-env");
    expect(result.toTabName).toBeUndefined();
  });

  test("deliverNow asks a leaf that can steer, reports its outcome and opens the delegation", async () => {
    const { run, scope, routed, associations } = await setup({
      capabilities: { "node-attachment": 1, "node-mail-steer": 1 },
      answers: {
        deliver_node_mail: {
          messageId: "m1",
          toTabId: "startup-agent",
          placement: "injected",
          injectedVia: "steer",
          deliverNow: "steered",
          deliverNowNote: "Steered into the worker's running turn.",
        },
      },
    });
    const result = await run("send_coordinator_node_mail", {
      scope,
      nodeId: "bk_leaf",
      requestId: "correct-1",
      toEnvironmentId: "leaf-env",
      body: "Stop: the requirement changed.",
      deliverNow: true,
    });
    expect(routed.find((entry) => entry.command === "deliver_node_mail")!.args).toMatchObject({
      steer: true,
    });
    expect(result).toMatchObject({
      placement: "injected",
      injectedVia: "steer",
      deliverNow: "steered",
      deliverNowNote: "Steered into the worker's running turn.",
      // Mail already in the running turn still asked the worker something.
      coordinatorDelegationOpened: true,
    });
    expect(
      (await associations()).filter((entry) => entry.delegation?.state === "running"),
    ).toHaveLength(1);
  });

  test("a turn the user did not start is framed on the leaf", async () => {
    const answers = {
      deliver_node_mail: { messageId: "m1", toTabId: "startup-agent", placement: "pending-inject" },
    };
    const send = (context: Awaited<ReturnType<typeof setup>>, requestId: string) =>
      context.run("send_coordinator_node_mail", {
        scope: context.scope,
        nodeId: "bk_leaf",
        requestId,
        toEnvironmentId: "leaf-env",
        body: "Do this.",
      });
    const delivered = (context: Awaited<ReturnType<typeof setup>>) =>
      context.routed.find((entry) => entry.command === "deliver_node_mail")!.args;

    const contract = await setup({
      answers,
      capabilities: { "node-attachment": 1 },
      domains: { "node-mail": { min: 1, max: 1 } },
    });
    await send(contract, "from-mail");
    expect(delivered(contract).turnOrigin).toBe("mail");
  });

  test("without deliverNow a capable leaf is not asked to steer, and drops any outcome", async () => {
    const { run, scope, routed } = await setup({
      capabilities: { "node-attachment": 1, "node-mail-steer": 1 },
    });
    const result = await run("send_coordinator_node_mail", {
      scope,
      nodeId: "bk_leaf",
      requestId: "routine",
      toEnvironmentId: "leaf-env",
      body: "Routine.",
    });
    expect(routed.find((entry) => entry.command === "deliver_node_mail")!.args).not.toHaveProperty(
      "steer",
    );
    expect(result).not.toHaveProperty("deliverNow");
  });

  test("a lost deliverNow answer is outcome-unknown, with no steer claimed or delegation opened", async () => {
    const { run, scope, associations, loseNext } = await setup({
      capabilities: { "node-attachment": 1, "node-mail-steer": 1 },
    });
    loseNext("deliver_node_mail");
    await expect(
      run("send_coordinator_node_mail", {
        scope,
        nodeId: "bk_leaf",
        requestId: "lost",
        toEnvironmentId: "leaf-env",
        body: "Stop.",
        deliverNow: true,
      }),
    ).rejects.toMatchObject({ code: "outcome-unknown" });
    expect(await associations()).toEqual([]);
  });
});

describe("node-mail domain client (plan item 1010)", () => {
  const send = (context: Awaited<ReturnType<typeof setup>>, requestId: string) =>
    context.run("send_coordinator_node_mail", {
      scope: context.scope,
      nodeId: "bk_leaf",
      requestId,
      toEnvironmentId: "leaf-env",
      body: "Stop: the requirement changed.",
      deliverNow: true,
    });
  const delivery = (context: Awaited<ReturnType<typeof setup>>) =>
    context.routed.find((entry) => entry.command === "deliver_node_mail")!;

  test("current to current: a leaf with the domain is sent steer as critical, without capabilities", async () => {
    const context = await setup({
      capabilities: { "node-attachment": 1 },
      domains: { "node-mail": { min: 1, max: 1 } },
      answers: {
        deliver_node_mail: {
          messageId: "m1",
          toTabId: "startup-agent",
          placement: "injected",
          injectedVia: "steer",
          deliverNow: "steered",
          deliverNowNote: "Steered into the worker's running turn.",
        },
      },
    });
    const result = await send(context, "contract-1");
    expect(delivery(context).args).toMatchObject({ steer: true, turnOrigin: "mail" });
    expect(delivery(context).envelope).toEqual({
      domain: "node-mail",
      version: 1,
      critical: ["steer", "requestId"],
    });
    expect(delivery(context).requestKey).toBe(`mail:${context.scope.coordinatorId}:contract-1`);
    expect(result).toMatchObject({ deliverNow: "steered", coordinatorDelegationOpened: true });
  });

  test("a scheduled fire's mail carries the origin of the turn that set it", async () => {
    const context = await setup({
      capabilities: { "node-attachment": 1 },
      domains: { "node-mail": { min: 1, max: 1 } },
    });
    await context.world.storage.coordinators.mutateCoordinatorWorkspace(
      context.world.projectId,
      (workspace) => ({
        ...workspace!,
        conversations: workspace!.conversations.map((item) =>
          item.id === context.scope.conversationId ? { ...item, lastTurnOrigin: "mail" } : item,
        ),
      }),
    );
    await context.run("send_coordinator_node_mail", {
      scope: { ...context.scope, turnOrigin: "user" },
      nodeId: "bk_leaf",
      requestId: "scheduled-from-user",
      toEnvironmentId: "leaf-env",
      body: "Nightly status?",
    });
    expect(delivery(context).args).not.toHaveProperty("turnOrigin");
  });

  test("a leaf that refuses a critical field answers a typed error the coordinator sees", async () => {
    const context = await setup({
      domains: { "node-mail": { min: 1, max: 1 } },
      answers: {
        deliver_node_mail: () => {
          throw unsupportedField({
            field: "steer",
            domain: "node-mail",
            command: "deliver_node_mail",
          });
        },
      },
    });
    const error = await send(context, "refused-1").then(
      () => null,
      (caught: unknown) => caught,
    );
    expect(incompatibility(error, "deliver_node_mail")).toMatchObject({
      code: "unsupported-field",
      field: "steer",
      domain: "node-mail",
    });
    // Nothing was delivered, so no delegation is open for it.
    expect(
      (await context.associations()).filter((entry) => entry.delegation?.state === "running"),
    ).toHaveLength(0);
  });
});

describe("workflows on a node", () => {
  test("refuses context-only builds on a previous-version node before admission", async () => {
    const { world, run, scope, associations, routed } = await setup({
      capabilities: { "node-attachment": 1, "node-coordinator-build-origin": 1, "ticket-sync": 1 },
    });
    const ticket = await world.storage.kanban.addKanbanTask(
      scope.projectId,
      "Fix",
      "Use the parser",
      {
        sections: { acceptanceCriteria: [{ id: "ac-4", text: "Preserve empty input" }] },
      },
    );
    await expect(
      run("start_coordinator_node_build_pipeline", {
        scope,
        requestId: "legacy-build",
        nodeId: "bk_leaf",
        input: {
          ...launchInput(scope.projectId),
          taskId: ticket.id,
          taskTitle: ticket.title,
          taskSnapshot: {
            title: ticket.title,
            description: "See ticket",
            acceptanceCriteria: "",
            comments: [],
            images: [],
          },
        },
      }),
    ).rejects.toThrow("Build box must be upgraded");
    expect(routed).toEqual([]);
    expect(await associations()).toEqual([]);
  });

  for (const taskId of ["missing", "other-project"]) {
    test(`a ${taskId} ticket refusal releases the reservation for a corrected retry`, async () => {
      const leafCommands = new Map<string, CommandHandler>();
      registerControllerWorkflowCommands(
        registrarFrom((name, handler) => leafCommands.set(name, handler)),
        {
          commands: new Map(),
        },
      );
      let starts = 0;
      const leafContext = {
        storage: {
          getProject: async () => ({ id: "p-leaf", localPath: "/fixture" }),
          loadConfig: async () => ({ global: {}, repositories: {} }),
          kanban: {
            getKanbanTask: async (id: string) =>
              id === "missing"
                ? null
                : {
                    id,
                    projectId: id === "other-project" ? "p-other" : "p-leaf",
                    title: "Address Findings",
                    description: "",
                    acceptanceCriteria: "",
                    comments: [],
                    images: [],
                  },
          },
        },
        buildPipelines: {
          start: async (_input: unknown, coordinatorLaunchId?: string) => {
            starts++;
            return { id: "pipeline-leaf", projectId: "p-leaf", coordinatorLaunchId };
          },
        },
      } as unknown as CommandContext;
      const { run, scope, associations } = await setup({
        answers: {
          start_controller_build_pipeline: (args: Record<string, unknown>) =>
            leafCommands.get("start_controller_build_pipeline")!(args, leafContext),
        },
      });
      const args = {
        scope,
        requestId: "build-refused",
        nodeId: "bk_leaf",
        input: {
          projectId: scope.projectId,
          taskId,
          taskTitle: "Address Findings",
          environmentType: "local",
          agentType: "codex",
          taskSnapshot: {
            title: "Address Findings",
            description: "",
            acceptanceCriteria: "",
            comments: [],
            images: [],
          },
          delegationBaseBranch: "main",
          delegationBaseCommit: BASE,
        },
      };
      await expect(run("start_coordinator_node_build_pipeline", args)).rejects.toMatchObject({
        code: "coordinator-build-ticket-required",
        message: expect.stringContaining("Create the ticket with create_ticket first"),
      });
      expect(starts).toBe(0);
      expect(await associations()).toEqual([]);

      const result = await run("start_coordinator_node_build_pipeline", {
        ...args,
        input: { ...args.input, taskId: "valid-ticket" },
      });
      expect(result.id).toBe("pipeline-leaf");
      expect(starts).toBe(1);
      expect(await associations()).toEqual([
        expect.objectContaining({ resourceId: "pipeline-leaf", pending: false }),
      ]);
    });
  }

  test("an ambiguous build failure retains its reservation and blocks a changed retry", async () => {
    const { run, scope, loseNext, associations, routed } = await setup();
    const args = {
      scope,
      requestId: "build-lost",
      nodeId: "bk_leaf",
      input: { ...launchInput(scope.projectId), taskId: "t1", taskTitle: "Address Findings" },
    };
    loseNext("start_controller_build_pipeline");
    await expect(run("start_coordinator_node_build_pipeline", args)).rejects.toMatchObject({
      code: "outcome-unknown",
    });
    expect(await associations()).toEqual([expect.objectContaining({ pending: true })]);
    await expect(
      run("start_coordinator_node_build_pipeline", {
        ...args,
        input: { ...args.input, taskId: "t2" },
      }),
    ).rejects.toThrow("different payload");
    expect(
      routed.filter((entry) => entry.command === "start_controller_build_pipeline"),
    ).toHaveLength(1);
  });

  /** A build whose node holds `command` until released, with the caller's deadline in hand. */
  async function heldBuild(command: string) {
    const hold = Promise.withResolvers<void>();
    const reached = Promise.withResolvers<void>();
    const base = { contained: true };
    let launchId: unknown;
    const pipeline = () =>
      pipelineSnapshot("", "p-leaf", [], {
        id: "pipeline-leaf",
        phase: "creating-environment",
        coordinatorLaunchId: String(launchId),
      });
    const held = async () => {
      reached.resolve();
      await hold.promise;
    };
    const f = await setup({
      answers: {
        verify_project_launch_base: async () => {
          if (command === "verify_project_launch_base") await held();
          return { ...base };
        },
        list_build_pipelines: async () => {
          if (command === "list_build_pipelines") await held();
          return [];
        },
        start_controller_build_pipeline: async (args: Record<string, unknown>) => {
          launchId = args.coordinatorLaunchId;
          if (command === "start_controller_build_pipeline") await held();
          return pipeline();
        },
        get_build_pipeline: () => ({ snapshot: pipeline(), revision: 1 }),
      },
    });
    const start = (signal?: AbortSignal) =>
      f.run(
        "start_coordinator_node_build_pipeline",
        {
          scope: f.scope,
          requestId: "build-held",
          nodeId: "bk_leaf",
          input: { ...launchInput(f.scope.projectId), taskId: "t1", taskTitle: "Build" },
        },
        signal,
      );
    const starts = () =>
      f.routed.filter((entry) => entry.command === "start_controller_build_pipeline").length;
    const startTool = () =>
      f.tool("start_build_pipeline", {
        requestId: "build-held-tool",
        nodeId: "bk_leaf",
        taskId: "t1",
        taskTitle: "Build",
        taskSnapshot: { title: "Build", description: "", acceptanceCriteria: "" },
        baseBranch: "main",
        baseCommit: BASE,
      });
    return { ...f, base, hold, reached: reached.promise, start, startTool, starts };
  }

  test("a sent build with no answer in time says it may have started, and a repeat finds it", async () => {
    const { hold, reached, start, starts, associations } = await heldBuild(
      "start_controller_build_pipeline",
    );
    const deadline = new AbortController();
    const first = start(deadline.signal);
    await reached;
    deadline.abort();
    const error = await first.then(
      () => null,
      (caught: Error & { code?: string }) => caught,
    );
    expect(error?.code).toBe("outcome-unknown");
    expect(error?.message).toContain("Build box did not answer in time");
    expect(error?.message).toContain("may have started");
    expect(error?.message).toContain("same requestId");

    const repeat = start();
    hold.resolve();
    expect(await repeat).toMatchObject({ id: "pipeline-leaf" });
    expect(await start()).toMatchObject({ id: "pipeline-leaf", replayed: true });
    expect(starts()).toBe(1);
    expect(await associations()).toEqual([
      expect.objectContaining({ resourceId: "pipeline-leaf", pending: false }),
    ]);
  });

  test("a machine that never answers the reads before a build gets no build later", async () => {
    const { hold, reached, start, starts, associations } = await heldBuild("list_build_pipelines");
    const deadline = new AbortController();
    const first = start(deadline.signal);
    await reached;
    deadline.abort();
    await expect(first).rejects.toThrow(/none will be sent later.*may be slow or unreachable/);
    // The repeat joins the abandoned attempt, which must refuse rather than send.
    const joined = start();
    hold.resolve();
    await expect(joined).rejects.toThrow("This call started no build on Build box");
    expect(starts()).toBe(0);
    expect(await associations()).toEqual([]);
    // Nothing was left behind that blocks the same request.
    expect(await start()).toMatchObject({ id: "pipeline-leaf" });
    expect(starts()).toBe(1);
  });

  test("the start tool answers within its own limit while the launch base is being checked", async () => {
    const { reached, startTool, starts, associations } = await heldBuild(
      "verify_project_launch_base",
    );
    const deadline = new AbortController();
    const timeout = spyOn(AbortSignal, "timeout").mockImplementation(() => deadline.signal);
    try {
      const waiting = startTool();
      await reached;
      expect(timeout.mock.calls.map(([ms]) => ms)).toEqual([45_000]);
      deadline.abort();
      const late = await waiting;
      expect(late.isError).toBe(true);
      expect(late.text).toContain("Build box was sent no request to start work");
      expect(late.text).toContain("none will be sent later");
    } finally {
      timeout.mockRestore();
    }
    // The check never answers, so nothing runs on behind this test.
    expect(starts()).toBe(0);
    expect(await associations()).toEqual([]);
  });

  test("the start tool reports a sent build as unknown, and a repeat finds it although its branch is gone", async () => {
    const { base, hold, reached, startTool, starts, routed, associations } = await heldBuild(
      "start_controller_build_pipeline",
    );
    const deadline = new AbortController();
    const timeout = spyOn(AbortSignal, "timeout").mockImplementation(() => deadline.signal);
    try {
      const waiting = startTool();
      await reached;
      deadline.abort();
      const late = await waiting;
      expect(late.isError).toBe(true);
      expect(late.text).toContain("Build box did not answer in time");
      expect(late.text).toContain("same requestId");
    } finally {
      timeout.mockRestore();
    }
    // A new launch from this base would now be refused.
    base.contained = false;
    const joining = startTool();
    hold.resolve();
    for (const repeat of [await joining, await startTool()]) {
      expect(repeat.isError).toBe(false);
      expect(repeat.structuredContent).toMatchObject({ workflow: { id: "pipeline-leaf" } });
    }
    expect(starts()).toBe(1);
    expect(routed.filter((entry) => entry.command === "verify_project_launch_base")).toHaveLength(
      1,
    );
    expect(await associations()).toEqual([
      expect.objectContaining({ resourceId: "pipeline-leaf", pending: false }),
    ]);
  });

  test("a build whose checks need what the machine lacks starts, and the answer says so", async () => {
    const ticket = {
      title: "Build",
      description: "## Checks\n- `docker buildx build .`",
      acceptanceCriteria: "",
      comments: [],
      images: [],
    };
    for (const silent of [false, true]) {
      const { tool, routed } = await setup({
        answers: {
          start_controller_build_pipeline: (args: Record<string, unknown>) =>
            pipelineSnapshot("", "p-leaf", [], {
              id: "pipeline-leaf",
              coordinatorLaunchId: String(args.coordinatorLaunchId),
              taskSnapshot: ticket,
            }),
          get_node_diagnostics: () => {
            if (silent) throw new Error("no");
            return {
              capturedAt: "now",
              version: "9",
              buildCommit: null,
              uptimeSeconds: 1,
              freeDiskBytes: 1,
              freeMemoryBytes: 1,
              logs: [],
              truncated: false,
              failures: [],
              machine: {
                canRun: [
                  { name: "docker", state: "present" },
                  { name: "docker buildx", state: "missing" },
                ],
                disks: [],
                pauses: [],
              },
            };
          },
        },
      });
      const answer = await tool("start_build_pipeline", {
        requestId: "build-lacking",
        nodeId: "bk_leaf",
        taskId: "t1",
        taskTitle: "Build",
        taskSnapshot: { title: "Build", description: "", acceptanceCriteria: "" },
        baseBranch: "main",
        baseCommit: BASE,
      });
      expect(answer.isError).toBe(false);
      expect(answer.structuredContent).toMatchObject({
        workflow: { id: "pipeline-leaf" },
        checksNeed: {
          [silent ? "unknown" : "missing"]: expect.arrayContaining([
            { name: "docker buildx", check: "docker buildx build ." },
          ]),
          note: expect.stringContaining("The build started all the same."),
        },
      });
      const commands = routed.map(({ command }) => command);
      expect(commands.indexOf("get_node_diagnostics")).toBeGreaterThan(
        commands.indexOf("start_controller_build_pipeline"),
      );
    }
  });

  test("a build that reuses an environment is compared by that one's type", async () => {
    const ticket = {
      title: "Build",
      description: "## Checks\n- `docker buildx build .`",
      acceptanceCriteria: "",
      comments: [],
      images: [],
    };
    for (const [asked, started] of [
      [undefined, "containerized"],
      ["containerized", "local"],
    ] as const) {
      const { tool, routed } = await setup({
        answers: {
          start_controller_build_pipeline: (args: Record<string, unknown>) =>
            pipelineSnapshot("", "p-leaf", [], {
              id: "pipeline-leaf",
              environmentType: started,
              taskSnapshot: ticket,
              coordinatorLaunchId: String(args.coordinatorLaunchId),
            }),
          get_node_diagnostics: () => {
            throw new Error("no");
          },
        },
      });
      const answer = await tool("start_build_pipeline", {
        requestId: "build-reusing",
        nodeId: "bk_leaf",
        taskId: "t1",
        taskTitle: "Build",
        taskSnapshot: ticket,
        existingEnvironmentId: "leaf-env",
        ...(asked ? { environmentType: asked } : {}),
        baseBranch: "main",
        baseCommit: BASE,
      });
      expect(answer.isError).toBe(false);
      const compared = routed.some(({ command }) => command === "get_node_diagnostics");
      expect(compared).toBe(started === "local");
      expect("checksNeed" in answer.structuredContent!).toBe(started === "local");
    }
  });

  test("a repeat that has to send its build again checks the base first", async () => {
    let contained = true;
    const { run, scope, world, context, routed, loseNext, associations } = await setup({
      answers: { verify_project_launch_base: () => ({ contained }) },
    });
    const start = () =>
      run("start_coordinator_node_build_pipeline", {
        scope,
        requestId: "build-resent",
        nodeId: "bk_leaf",
        input: { ...launchInput(scope.projectId), taskId: "t1", taskTitle: "Build" },
      });
    loseNext("start_controller_build_pipeline");
    await expect(start()).rejects.toMatchObject({ code: "outcome-unknown" });
    // The node holds no such build long after the request: it never arrived.
    world.storage.publicOperations.editTicketOperations("ticket-admissions", (rows) => {
      rows.at(-1)!.dispatchedAt = Date.now() - DISPATCH_SETTLE_MS - 1;
    });
    await reconcileTicketAdmissions(context);
    expect(await associations()).toEqual([expect.objectContaining({ pending: true })]);

    contained = false;
    await expect(start()).rejects.toThrow(/is not valid.*This call started no build on Build box/);
    expect(
      routed.filter((entry) => entry.command === "start_controller_build_pipeline"),
    ).toHaveLength(1);
    expect(await associations()).toEqual([]);
    contained = true;
    expect(await start()).toMatchObject({ id: "pipeline-leaf" });
  });

  test("a link that is down when the build is sent refuses it as not started", async () => {
    const { run, scope, associations } = await setup({
      answers: {
        start_controller_build_pipeline: () => {
          throw new NodeUnavailableError("That node is not connected.");
        },
      },
    });
    await expect(
      run("start_coordinator_node_build_pipeline", {
        scope,
        requestId: "build-down",
        nodeId: "bk_leaf",
        input: { ...launchInput(scope.projectId), taskId: "t1", taskTitle: "Build" },
      }),
    ).rejects.toThrow("is not connected. This call started no build on Build box");
    expect(await associations()).toEqual([]);
  });

  test("a remote pipeline in an existing environment grants no creation authority", async () => {
    const { run, world, scope, associations } = await setup();
    await run("start_coordinator_node_build_pipeline", {
      scope,
      requestId: "existing-build",
      nodeId: "bk_leaf",
      input: {
        projectId: scope.projectId,
        taskId: "t1",
        taskTitle: "Fix",
        delegationBaseBranch: "main",
        delegationBaseCommit: BASE,
        existingEnvironmentId: "leaf-env",
      },
    });
    expect((await associations())[0]!.createdEnvironmentId).toBeUndefined();
    await world.storage.patchRepositorySettings(scope.projectId, {
      coordinatorOtherEnvironments: false,
    });
    await expect(
      run("send_coordinator_node_mail", {
        scope,
        nodeId: "bk_leaf",
        requestId: "existing-mail",
        toEnvironmentId: "leaf-env",
        body: "hello",
      }),
    ).rejects.toThrow("did not create");
  });

  test("a reclaimed remote admission repairs its creation receipt after late provisioning", async () => {
    let environmentId = "";
    let coordinatorLaunchId: unknown;
    const { run, world, scope, loseNext, associations, routed } = await setup({
      answers: {
        start_controller_build_pipeline: (args: Record<string, unknown>) => {
          coordinatorLaunchId = args.coordinatorLaunchId;
          return {
            id: "pipeline-leaf",
            projectId: "p-leaf",
            environmentId: "",
            coordinatorLaunchId,
          };
        },
        get_ticket_build_outcome: () =>
          pipelineSnapshot(environmentId, "p-leaf", [], {
            id: "pipeline-leaf",
            phase: "creating-environment",
            coordinatorLaunchId: String(coordinatorLaunchId),
          }),
        get_build_pipeline: () => ({
          snapshot: {
            id: "pipeline-leaf",
            projectId: "p-leaf",
            environmentId,
            coordinatorLaunchId,
          },
        }),
      },
    });
    await world.storage.patchRepositorySettings(scope.projectId, {
      coordinatorOtherEnvironments: false,
    });
    const args = {
      scope,
      requestId: "reclaim",
      nodeId: "bk_leaf",
      input: {
        projectId: scope.projectId,
        taskId: "t1",
        taskTitle: "Build",
        delegationBaseBranch: "main",
        delegationBaseCommit: BASE,
      },
    };
    loseNext("start_controller_build_pipeline");
    await expect(run("start_coordinator_node_build_pipeline", args)).rejects.toMatchObject({
      code: "outcome-unknown",
    });
    expect(await run("start_coordinator_node_build_pipeline", args)).toMatchObject({
      environmentId: "",
    });
    expect(
      routed.filter((item) => item.command === "start_controller_build_pipeline"),
    ).toHaveLength(1);
    expect((await associations())[0]).toMatchObject({ pending: false, createsEnvironment: true });
    await expect(
      run("send_coordinator_node_mail", {
        scope,
        nodeId: "bk_leaf",
        requestId: "mail-before-provisioning",
        toEnvironmentId: "leaf-env",
        body: "hello",
      }),
    ).rejects.toThrow("did not create");
    environmentId = "leaf-env";
    const originalNow = Date.now;
    Date.now = () => originalNow() + 60_001;
    let result: Record<string, unknown>;
    try {
      result = await run("send_coordinator_node_mail", {
        scope,
        nodeId: "bk_leaf",
        requestId: "mail-after-provisioning",
        toEnvironmentId: "leaf-env",
        body: "hello",
      });
    } finally {
      Date.now = originalNow;
    }
    expect(result.messageId).toBe("m1");
    expect((await associations()).find((entry) => entry.kind === "build-pipeline")).toMatchObject({
      createdEnvironmentId: "leaf-env",
    });
  });

  test("a build pipeline is reserved here and started on the node's copy", async () => {
    const { run, scope, routed, associations, world } = await setup();
    await world.storage.patchRepositoryConfig(scope.projectId, {
      reviewTestCoverage: "lenient",
      pipelineTestOrder: "before-review",
    });
    const workflow = await run("start_coordinator_node_build_pipeline", {
      scope,
      requestId: "build-1",
      nodeId: "bk_leaf",
      input: {
        projectId: scope.projectId,
        taskId: "t1",
        taskTitle: "Address Findings",
        delegationBaseBranch: "main",
        delegationBaseCommit: BASE,
      },
    });
    expect(workflow).toMatchObject({ id: "pipeline-leaf" });
    // The build reviews and tests as the project it was started for says.
    expect(
      routed.find((entry) => entry.command === "start_controller_build_pipeline")!.args,
    ).toMatchObject({ reviewTestCoverage: "lenient", pipelineTestOrder: "before-review" });
    const replay = await run("start_coordinator_node_build_pipeline", {
      scope,
      requestId: "build-1",
      nodeId: "bk_leaf",
      input: {
        projectId: scope.projectId,
        taskId: "t1",
        taskTitle: "Address Findings",
        delegationBaseBranch: "main",
        delegationBaseCommit: BASE,
      },
    });
    expect(replay.replayed).toBe(true);
    expect(
      routed.filter((item) => item.command === "start_controller_build_pipeline"),
    ).toHaveLength(1);
    expect(
      routed.find((entry) => entry.command === "start_controller_build_pipeline")!.args.input,
    ).toMatchObject({
      projectId: "p-leaf",
      taskId: "t1",
      // Linked to the ticket, which the node itself checks is one of its own.
      source: { type: "kanban", taskId: "t1" },
    });
    expect(await associations()).toEqual([
      expect.objectContaining({ kind: "build-pipeline", resourceId: "pipeline-leaf" }),
    ]);
    expect((await associations())[0]).toMatchObject({ createdEnvironmentId: "leaf-env" });
  });

  for (const [label, answers] of [
    ["does not list its projects", { get_projects: () => null }],
    [
      "loses the connection listing its builds",
      {
        list_build_pipelines: () => {
          throw new NodeOutcomeUnknownError("Build box did not finish answering in time.");
        },
      },
    ],
  ] as const)
    test(`a destination that ${label} refuses the build before it is sent`, async () => {
      const { run, scope, routed, associations } = await setup({ answers });
      const input = {
        projectId: scope.projectId,
        taskId: "t1",
        taskTitle: "Address Findings",
        delegationBaseBranch: "main",
        delegationBaseCommit: BASE,
      };
      await expect(
        run("start_coordinator_node_build_pipeline", {
          scope,
          requestId: "build-unread",
          nodeId: "bk_leaf",
          input,
        }),
      ).rejects.toThrow(label.startsWith("does") ? "unavailable" : "did not finish answering");
      expect(routed.filter((item) => item.command === "start_controller_build_pipeline")).toEqual(
        [],
      );
      expect(await associations()).toEqual([]);
    });

  test("a Multi Review launch reattaches its receipt to the review the node ran", async () => {
    const { run, scope, routed, associations } = await setup({
      answers: {
        get_multi_review_workflow: { snapshot: review("active-review", "preparing"), revision: 1 },
        // A Test step travels beside the workflow, for command nodes that predate it.
        launch_controller_multi_review: () => ({
          workflow: review("active-review", "preparing"),
          testing: { order: "after-fixes" },
          reused: true,
          outcome: "opened",
          ui: { status: "opened" },
        }),
      },
    });
    const result = await run("launch_coordinator_node_multi_review", {
      scope,
      nodeId: "bk_leaf",
      input: { requestId: "review-1", environmentId: "leaf-env" },
    });
    expect(result).toMatchObject({ reused: true, outcome: "opened" });
    const replay = await run("launch_coordinator_node_multi_review", {
      scope,
      nodeId: "bk_leaf",
      input: { requestId: "review-1", environmentId: "leaf-env" },
    });
    expect(replay.replayed).toBe(true);
    expect(
      routed
        .filter((item) => item.command === "launch_controller_multi_review")
        .map((item) => item.requestKey),
    ).toEqual([
      "review:" + scope.coordinatorId + ":review-1",
      "review:" + scope.coordinatorId + ":review-1",
    ]);
    const launch = routed.find((entry) => entry.command === "launch_controller_multi_review")!;
    expect(String(launch.args.reservedId)).toMatch(/^action-[0-9a-f]{32}$/);
    expect(launch.args.reviewTestCoverage).toBe("strict");
    expect(launch.args.pipelineTestOrder).toBe("after-fixes");
    expect(result.workflow).toMatchObject({ testing: { order: "after-fixes" } });
    expect(await associations()).toEqual([
      expect.objectContaining({
        kind: "multi-review",
        resourceId: "active-review",
        pending: false,
      }),
    ]);
  });

  test("distinct concurrent launch requests share one actual review owner and status wake", async () => {
    let active: ReturnType<typeof review> | undefined;
    const { run, scope, associations, world, main } = await setup({
      answers: {
        // The leaf may reuse a workflow that was absent from an earlier inventory.
        list_multi_review_workflows: () => [],
        launch_controller_multi_review: async () => {
          await new Promise((resolve) => setTimeout(resolve, 10));
          active ??= review("one-review", "preparing");
          return { workflow: active, outcome: "opened", reused: true, ui: { status: "opened" } };
        },
      },
    });
    await Promise.all(
      ["one", "two"].map((requestId) =>
        run("launch_coordinator_node_multi_review", {
          scope,
          nodeId: "bk_leaf",
          input: { requestId, environmentId: "leaf-env" },
        }),
      ),
    );
    const owners = await associations();
    expect(owners).toHaveLength(1);
    expect(owners[0]).toMatchObject({
      resourceId: "one-review",
      pending: false,
      requestId: "one",
      requestAliases: [{ requestId: "two", payloadHash: expect.any(String) }],
    });
    world.coordinator.setRemoteAccess({
      workerState: async () => "unavailable",
      collectMail: async () => true,
      nodeName: async () => "Build box",
      lastAssistantExcerpt: async () => undefined,
      workflow: async () => ({ snapshot: review("one-review", "cancelled"), revision: 2 }),
      environmentPr: async () => ({}),
    });
    await world.coordinator.reconcileWorkflowNotifications();
    await world.deliver();
    await world.coordinator.reconcileWorkflowNotifications();
    await world.deliver();
    expect(world.wakes(main)).toBe(1);
  });

  test("addressing a review on a node adopts it unless another conversation owns it", async () => {
    const { run, scope, world, associations } = await setup({
      answers: {
        get_multi_review_workflow: { snapshot: review("w1", "preparing"), revision: 1 },
        // The node answers a MultiReviewActionResult, which always names its workflow.
        controller_multi_review_surface: {
          outcome: "pending",
          workflow: review("w1", "preparing"),
        },
      },
    });
    await run("coordinator_node_multi_review_surface", {
      scope,
      nodeId: "bk_leaf",
      workflowId: "w1",
      surface: "address",
    });
    expect(await associations()).toEqual([
      expect.objectContaining({
        kind: "multi-review",
        resourceId: "w1",
        nodeId: "bk_leaf",
        // At work again, whatever this node was last told about it.
        addressingStartedAt: expect.any(String),
      }),
    ]);

    const side = await world.addSide();
    await expect(
      run("coordinator_node_multi_review_surface", {
        scope: { ...scope, conversationId: side.conversationId! },
        nodeId: "bk_leaf",
        workflowId: "w1",
        surface: "root",
      }),
    ).rejects.toThrow("Adopt this workflow");
  });
});

test("only a started Address Findings marks a review on a node as at work again", async () => {
  let answer: Record<string, unknown> = {};
  const { run, scope, associations } = await setup({
    answers: {
      get_multi_review_workflow: { snapshot: review("w1", "preparing"), revision: 1 },
      controller_multi_review_surface: () => answer,
    },
  });
  const open = async (surface: string, outcome: string, phase: string) => {
    answer = { outcome, workflow: review("w1", phase) };
    await run("coordinator_node_multi_review_surface", {
      scope,
      nodeId: "bk_leaf",
      workflowId: "w1",
      surface,
    });
    return (await associations())[0]?.addressingStartedAt;
  };
  expect(await open("address", "partial", "preparing")).toBeUndefined();
  // A replay that finds the review settled started nothing.
  expect(await open("address", "opened", "cancelled")).toBeUndefined();
  expect(await open("root", "opened", "preparing")).toBeUndefined();
  expect(await open("address", "pending", "preparing")).toEqual(expect.any(String));
});

describe("deliverNow through a linked command and leaf handler", () => {
  for (const joining of [false, true]) {
    test(`steering ${joining ? "joins" : "opens"} a remote delegation and replays once`, async () => {
      const leaf = await MailWorld.create();
      worlds.push(leaf);
      const worker = await leaf.addEnvironment("linked-worker", { launched: true });
      let phase = "working";
      const nodeCoordination = new NodeCoordination({
        storage: leaf.storage,
        nodes: {
          listControllers: () => [{ controllerId: "bk_cmd", displayName: "Office desktop" }],
          subscribe: () => () => {},
        } as never,
        portal: { readModel: { onNodeEvent: () => () => {} } } as never,
        invoke: async () => undefined as never,
        emit: () => {},
      });
      const commands = new Map<string, CommandHandler>();
      registerNodeCommands(registrarFrom((name, handler) => commands.set(name, handler)));
      const leafContext = {
        storage: leaf.storage,
        nodeCoordination,
        drainAgentMail: () => leaf.mail.drainInjects(),
      } as unknown as CommandContext;
      const leafCall = (name: string, args: Record<string, unknown>) =>
        commands.get(name)!(args, leafContext);
      const { world, run, scope, routed, associations, context } = await setup({
        leafProjectId: leaf.projectId,
        capabilities: { "node-attachment": 1, "node-mail-steer": 1 },
        answers: {
          get_environment: () => leaf.storage.getEnvironment(worker.environmentId),
          deliver_node_mail: (args: Record<string, unknown>) => leafCall("deliver_node_mail", args),
          get_worker_request_state: (args: Record<string, unknown>) =>
            leafCall("get_worker_request_state", args),
          get_agent_registry: () => ({
            entries: [{ environmentId: worker.environmentId, tabId: worker.tabId, state: phase }],
          }),
        },
      });
      const remote = new NodeCoordinatorRemote({
        invokeOnNode: (input) => context.nodePortal!.invokeOnNode(input),
        summaries: async () => ({ nodes: [] }) as never,
        collectMail: async () => true,
      });
      world.coordinator.setRemoteAccess(remote);
      const input = {
        scope,
        nodeId: "bk_leaf",
        toEnvironmentId: worker.environmentId,
        toTabId: worker.tabId,
      };
      if (joining) {
        await run("send_coordinator_node_mail", {
          ...input,
          requestId: "initial",
          body: "Initial request.",
        });
        expect(
          await remote.workerState("bk_leaf", worker.environmentId, worker.tabId),
        ).toMatchObject({ requestPending: true });
        await world.coordinator.settleRemoteWorker("bk_leaf", worker.environmentId);
        phase = "idle";
        await world.coordinator.settleRemoteWorker("bk_leaf", worker.environmentId);
        expect((await associations())[0]!.delegation?.state).toBe("running");
        phase = "working";
      }
      const correction = {
        ...input,
        requestId: "correction",
        body: "Use the corrected requirement.",
        deliverNow: true,
      };
      const result = await run("send_coordinator_node_mail", correction);
      expect(result).toMatchObject({
        placement: "injected",
        injectedVia: "steer",
        deliverNow: "steered",
        coordinatorDelegationOpened: true,
      });
      expect(result).not.toHaveProperty("placementReason");
      expect(routed.findLast((entry) => entry.command === "deliver_node_mail")!.args).toMatchObject(
        { steer: true, requestId: "correction" },
      );
      const steered = leaf.steered(worker);
      expect(steered.filter((text) => text.includes(correction.body))).toHaveLength(1);
      expect(await run("send_coordinator_node_mail", correction)).toEqual(result);
      expect(leaf.steered(worker)).toEqual(steered);
      expect(await remote.workerState("bk_leaf", worker.environmentId, worker.tabId)).toMatchObject(
        { requestPending: false },
      );
      expect(await associations()).toHaveLength(1);
      await world.coordinator.settleRemoteWorker("bk_leaf", worker.environmentId);
      await leaf.finishTurn(worker, { deliver: false });
      phase = "idle";
      await world.coordinator.settleRemoteWorker("bk_leaf", worker.environmentId);
      expect((await associations())[0]!.delegation?.state).toBe("completed");
    });
  }
});

describe("node mail request collisions", () => {
  test("refuses a different worker before delivering mail", async () => {
    const { run, scope, routed } = await setup();
    await run("send_coordinator_node_mail", {
      scope,
      requestId: "same-mail",
      nodeId: "bk_leaf",
      toEnvironmentId: "leaf-env",
      body: "Go",
    });
    const delivered = routed.filter((item) => item.command === "deliver_node_mail").length;
    await expect(
      run("send_coordinator_node_mail", {
        scope,
        requestId: "same-mail",
        nodeId: "bk_leaf",
        toEnvironmentId: "other-env",
        body: "Go",
      }),
    ).rejects.toThrow("requestId");
    expect(routed.filter((item) => item.command === "deliver_node_mail")).toHaveLength(delivered);
  });
});

for (const alias of [false, true]) {
  // The former public names (`fixModel`, `autoFix`) retired with 4740 task 3: a
  // receipt hashed with them is a different payload, refused rather than replayed.
  test(`node former-name launch ${alias ? "alias" : "pending receipt"} is refused`, async () => {
    const { run, scope, world, associations } = await setup({
      answers: {
        get_multi_review_workflow: { snapshot: review("active-review", "preparing"), revision: 1 },
        launch_controller_multi_review: {
          workflow: review("active-review", "preparing"),
          reused: true,
          outcome: "opened",
          ui: { status: "opened" },
        },
      },
    });
    const selection = { agent: "codex", model: "gpt-5.6-codex" };
    const input = {
      environmentId: "leaf-env",
      requestId: "review-1",
      addressFindingsModel: selection,
      autoAddressFindings: false,
    };
    await run("launch_coordinator_node_multi_review", { scope, nodeId: "bk_leaf", input });
    const requestId = alias ? "old-alias" : input.requestId;
    const payloadHash = actionHash({
      action: "launch-multi-review",
      nodeId: "bk_leaf",
      input: { environmentId: "leaf-env", requestId, fixModel: selection, autoFix: false },
    });
    const old = {
      ...(await associations())[0]!,
      pending: !alias,
      ...(alias ? { requestAliases: [{ requestId, payloadHash }] } : { payloadHash }),
    };
    const upgraded = upgradedLaunchReceipt(path.join(world.storage.getDataDir(), "upgrade"), old);
    expect(upgraded).toEqual(old);
    const store = readStoredValue<Record<string, unknown>>(
      world.storage.getDataDir(),
      "coordinators.json",
    )!;
    seedStore(world.storage.getDataDir(), "coordinators.json", { ...store, workflows: [upgraded] });
    await expect(
      run("launch_coordinator_node_multi_review", {
        scope,
        nodeId: "bk_leaf",
        input: { ...input, requestId },
      }),
    ).rejects.toThrow("different payload");
  });
}
