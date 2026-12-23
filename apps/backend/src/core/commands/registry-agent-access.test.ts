import { afterEach, describe, expect, test } from "bun:test";
import { BACKEND_CAPABILITIES } from "@orkestrator/protocol/backend-profile";
import { coordinatorMainConversation } from "@orkestrator/protocol/coordinator";
import type { MailWorld } from "../agent-mail-world-test-support.js";
import { isNodeReadCommand } from "@orkestrator/protocol/command-nodes";
import {
  disposeHomeDelegationWorlds,
  localKey,
  remoteKey,
  setupHomeDelegation as setup,
} from "./registry-home-delegation-test-support.js";

afterEach(disposeHomeDelegationWorlds);

type Access = {
  you: { canDelegateAskOrAnswerNow: boolean; reason?: string };
  machines: Array<Record<string, unknown> & { nodeId: string }>;
  projects: Array<Record<string, unknown> & { key: string }>;
  notVisible?: string[];
  nextOffset: number | null;
};

async function reader(world: Awaited<ReturnType<typeof setup>>) {
  return async (args: Record<string, unknown> = {}) => {
    const access = (await world.homeCall("get_home_agent_access", {
      offset: 0,
      ...args,
    })) as Access;
    return {
      ...access,
      here: access.machines.find(({ nodeId }) => nodeId === "bk_command")!,
      there: access.machines.find(({ nodeId }) => nodeId === "bk_leaf")!,
      local: access.projects.find(({ key }) => key === localKey)!,
      remote: access.projects.find(({ key }) => key === remoteKey)!,
    };
  };
}

const messaging = async (world: MailWorld, patch: Record<string, boolean>) => {
  const config = await world.storage.loadConfig();
  await world.storage.updateGlobalConfig({
    ...config.global,
    agentMessaging: { ...config.global.agentMessaging!, ...patch },
  });
};

describe("get_home_agent_access", () => {
  test("reports every machine and project, and contacts and starts nobody", async () => {
    const world = await setup();
    const { command, leaf, link } = world;
    link.capabilities = { [BACKEND_CAPABILITIES.coordinatorWorkerPlans]: 1 };
    await leaf.closeMain();
    const read = await reader(world);
    const access = await read();
    expect(access.you).toEqual({ canDelegateAskOrAnswerNow: true });
    expect(access.here).toMatchObject({
      thisMachine: true,
      connected: true,
      acceptsPlans: true,
      messaging: "on",
      crossProjectMessaging: false,
    });
    expect(access.there).toMatchObject({
      machine: "Build",
      connected: true,
      acceptsPlans: true,
      messaging: "on",
    });
    expect(access.local).toMatchObject({ coordinator: "ready", canReceiveWork: true });
    // Closed is no obstacle: the request opens it. Reading does not.
    expect(access.remote).toMatchObject({
      machine: "Build",
      coordinator: "closed",
      canReceiveWork: true,
      mayUseEnvironmentsItDidNotCreate: true,
      mergesPullRequests: "off",
    });
    expect(access.nextOffset).toBeNull();
    expect(
      coordinatorMainConversation(
        (await leaf.storage.coordinators.getCoordinatorWorkspace(leaf.projectId))!,
      ),
    ).toBeUndefined();
    expect(command.wakes(await command.main())).toBe(0);
    await command.deliver();
    expect(command.received(await command.main())).toEqual([]);
  });

  test("a machine that is off, too old or unreadable says so, and nothing about it is guessed", async () => {
    const world = await setup();
    const { link } = world;
    const read = await reader(world);
    link.offline = true;
    let access = await read();
    expect(access.there).toMatchObject({
      connected: false,
      acceptsPlans: "unknown",
      messaging: "unknown",
      crossProjectMessaging: "unknown",
      reason: "It is not connected.",
    });
    expect(access.remote).toMatchObject({
      coordinator: "unknown",
      canReceiveWork: "unknown",
      reason: "It is not connected.",
    });
    // The other machine is still answered for.
    expect(access.local).toMatchObject({ canReceiveWork: true });

    link.offline = false;
    link.olderNode = true;
    access = await read();
    expect(access.there).toMatchObject({
      connected: true,
      // Its connection does not list the ability, so this is known.
      acceptsPlans: false,
      messaging: "unknown",
      reason: expect.stringContaining("older Orkestrator"),
    });
    expect(access.remote).toMatchObject({ canReceiveWork: "unknown" });

    link.olderNode = false;
    link.beforeRoute = async () => {
      throw new Error("secret detail from the machine");
    };
    access = await read();
    expect(access.there).toMatchObject({ messaging: "unknown", reason: "It could not be read." });
    expect(JSON.stringify(access)).not.toContain("secret detail");
  });

  test("messaging off, paused and muted are each named as what stops work now", async () => {
    const world = await setup();
    const { command, leaf } = world;
    const read = await reader(world);
    const main = await leaf.main();
    await leaf.storage.updateAgentMailboxPolicy(main.environmentId, main.tabId, {
      mutedInbound: true,
    });
    expect((await read()).remote).toMatchObject({
      canReceiveWork: false,
      reason: "Its coordinator's inbox is muted.",
    });
    await leaf.coordinator.setPaused(leaf.projectId, true);
    expect((await read()).remote).toMatchObject({ coordinator: "paused", canReceiveWork: false });
    await messaging(leaf, { paused: true });
    expect(await read()).toMatchObject({
      there: { messaging: "paused" },
      remote: { canReceiveWork: false, reason: "Agent messaging is paused on its machine." },
    });
    await messaging(leaf, { enabled: false, paused: false });
    expect((await read()).there).toMatchObject({ messaging: "off" });

    // Its own machine's setting stops Orkestrator itself.
    await messaging(command, { enabled: false });
    expect((await read()).you).toEqual({
      canDelegateAskOrAnswerNow: false,
      reason: "Agent messaging is off on this machine.",
    });
  });

  test("what it says about a project is what a delegation then does", async () => {
    const world = await setup();
    const read = await reader(world);
    const agree = async (requestId: string) => {
      const { remote } = await read();
      const sent = await world.send(remoteKey, "Build", requestId);
      expect([requestId, sent.status]).toEqual([
        requestId,
        remote.canReceiveWork === true ? "delivered" : "refused",
      ]);
      await world.leaf.finishTurn(await world.leaf.main());
    };
    await agree("open");
    await world.leaf.coordinator.setPaused(world.leaf.projectId, true);
    await agree("paused");
    await world.leaf.coordinator.setPaused(world.leaf.projectId, false);
    await messaging(world.leaf, { enabled: false });
    await agree("messaging-off");
    await messaging(world.leaf, { enabled: true });
    const main = await world.leaf.main();
    await world.leaf.storage.updateAgentMailboxPolicy(main.environmentId, main.tabId, {
      mutedInbound: true,
    });
    await agree("muted");
  });

  test("answers while a project's report is being handled, and says nothing can be sent", async () => {
    const world = await setup();
    const read = await reader(world);
    await world.turn("mail");
    const access = await read();
    expect(access.you).toEqual({
      canDelegateAskOrAnswerNow: false,
      reason: "This turn was not started by the user.",
    });
    expect(access.remote).toMatchObject({ canReceiveWork: true });
    expect(await world.send(remoteKey, "Build")).toMatchObject({ status: "refused" });
  });

  test("limits itself to the keys asked about and to the machines the user shows", async () => {
    const world = await setup();
    const read = await reader(world);
    const one = await read({ keys: [remoteKey, "github.com/example/unknown"] });
    expect(one.projects.map(({ key }) => key)).toEqual([remoteKey]);
    expect(one.notVisible).toEqual(["github.com/example/unknown"]);
    await world.turn("user", ["bk_command"]);
    const filtered = await read();
    expect(filtered.machines.map(({ nodeId }) => nodeId)).toEqual(["bk_command"]);
    expect(filtered.projects.map(({ key }) => key)).toEqual([localKey]);
    expect((await read({ offset: 1 })).projects).toEqual([]);
  });

  test("only Orkestrator's current main conversation can read it", async () => {
    const world = await setup();
    await expect(
      Promise.resolve(
        world.homeCall("get_home_agent_access", { offset: 0, mailboxIncarnationId: "replaced" }),
      ),
    ).rejects.toThrow("main conversation unavailable");
  });
});

test("the machine's own answer is a read, so asking for it never counts as a change", () => {
  expect(isNodeReadCommand("read_agent_access")).toBe(true);
});
