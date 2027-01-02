import { afterEach, describe, expect, test } from "bun:test";
import type { AttachControllerResult } from "@orkestrator/protocol/command-nodes";
import { BACKEND_CAPABILITIES } from "@orkestrator/protocol/backend-profile";
import { CONTROLLER_HEADER, SHELL_KEY_HEADER } from "@orkestrator/protocol/command-nodes";
import type { NodeLinkRepairLoss } from "@orkestrator/protocol/contract/domains/nodes";
import { unknownCommand, unsupportedVersion } from "@orkestrator/protocol/contract/errors";
import {
  BRIDGE_AUTHORITY_HEADER,
  mintBridgeAuthorityKeyPair,
  signBridgeRequest,
} from "@orkestrator/protocol/node/bridge-authority";
import { LINK_HEADER, LINK_STABLE_HEADER, linkProofDigest } from "./diagnostics-link.js";
import { NodeLinkRepair, type NodeLinkRepairDeps } from "./node-link-repair.js";
import { waitUntil } from "./node-network-test-support.js";
import { pair, stopPairs, trust } from "./remote-access-test-support.js";
import { SHELL_TARGET } from "./remote-access-authority.js";

// A command node and a leaf over a real gateway: what the leaf accepts is its own rule.
afterEach(stopPairs);

type World = Awaited<ReturnType<typeof pair>>;
const SELF = "bk_desk";
const LOST_PROOF = "orklink_" + "L".repeat(43);

/** One request with the leaf's gateway token, as any holder of it can send. */
async function bearer(world: World, command: string, args: object, headers = {}) {
  const response = await fetch(world.gatewayUrl, {
    method: "POST",
    headers: {
      authorization: `Bearer ${world.destinationGateway.token}`,
      "content-type": "application/json",
      ...headers,
    },
    body: JSON.stringify({ command, args }),
  });
  return (await response.json()) as { result?: unknown; error?: string; code?: string };
}

const proofOf = (id: string, proof: string) => ({
  [CONTROLLER_HEADER]: id,
  [LINK_HEADER]: proof,
});
const reads = async (world: World, id: string, proof: string) =>
  (await bearer(world, "get_node_diagnostics", {}, proofOf(id, proof))).result !== undefined;

/**
 * The leaf bound to a proof this command node no longer has, as one from
 * before stable proofs left it. With `key`, its user also trusted that key.
 */
async function bindToLostProof(world: World, key?: ReturnType<typeof mintBridgeAuthorityKeyPair>) {
  await bearer(world, "detach_controller", { controllerId: SELF });
  const args = {
    controllerId: SELF,
    displayName: "Desk",
    ...(key ? { linkDigest: linkProofDigest(LOST_PROOF) } : {}),
  };
  await bearer(world, "attach_controller", args, {
    ...proofOf(SELF, LOST_PROOF),
    ...(key
      ? {
          [SHELL_KEY_HEADER]: key.publicKey,
          [BRIDGE_AUTHORITY_HEADER]: signBridgeRequest(key.privateKey, {
            method: "POST",
            url: SHELL_TARGET,
            body: JSON.stringify({ command: "attach_controller", args }),
          }),
        }
      : {}),
  });
  if (key) await trust(world.leaf);
  await world.link.reattach();
}

function repairOf(world: World, overrides: Partial<NodeLinkRepairDeps> = {}) {
  const calls: string[] = [];
  const repair = new NodeLinkRepair({
    selfId: async () => SELF as never,
    link: async () => world.link,
    ticketChangesWaiting: async () => false,
    ticketChangesQueued: async () => false,
    holdTicketSync: async () => {
      calls.push("hold");
      return () => void calls.push("resume");
    },
    collectMail: async () => void calls.push("mail"),
    repairedByItself: async (nodeId) => void calls.push("tell " + nodeId),
    ...overrides,
  });
  return {
    calls,
    run: (accepted?: unknown) => repair.repair("bk_leaf", accepted),
    byItself: () => repair.repairByItself(world.link),
  };
}

/** A leaf from before `node-link-release`: a repair has to detach there. */
function older(world: World) {
  world.network.nodes.get("leaf")!.linkRelease = false;
  delete world.link.hello!.capabilities[BACKEND_CAPABILITIES.nodeLinkRelease];
}
const IN_TRANSIT: NodeLinkRepairLoss[] = ["work-in-transit"];

const refused = (world: World) => world.link.view.linkRefused === true;
const keyState = async (world: World) =>
  (await world.target.view()).machines.find((machine) => machine.id === SELF)?.key?.state;
/** Commands the leaf ran from now on. */
function watch(world: World) {
  const seen: string[] = [];
  for (const [name, handler] of world.commands)
    world.commands.set(name, (...args) => {
      seen.push(name);
      return handler(...args);
    });
  return seen;
}

describe("repairing a refused link", () => {
  test("the logs can be read again, and the record and the connection stay", async () => {
    const world = await pair(undefined, false);
    await bindToLostProof(world);
    expect(refused(world)).toBe(true);
    await expect(world.link.invoke("get_node_diagnostics", {})).rejects.toThrow();
    const { storage } = world.network.nodes.get("desk")!;
    const before = structuredClone(storage.registry);
    // What routes a worker's mail and keeps its queued changes: never without this command node.
    const attached: boolean[] = [];
    const attach = world.commands.get("attach_controller")!;
    world.commands.set("attach_controller", (...args) => {
      attached.push(world.leaf.listControllers().some((entry) => entry.controllerId === SELF));
      return attach(...args);
    });
    const { calls, run } = repairOf(world);
    expect(await run()).toEqual({ outcome: "repaired", ends: [] });
    expect(attached).toEqual([true]);
    expect(refused(world)).toBe(false);
    expect(await world.link.invoke("get_node_diagnostics", {})).toBeDefined();
    expect(world.link.connected).toBe(true);
    expect(await reads(world, SELF, LOST_PROOF)).toBe(false);
    expect(storage.registry.nodes).toEqual(before.nodes);
    // Nothing there was interrupted, so nothing is collected or held.
    expect(calls).toEqual([]);
  }, 15_000);

  test("an older leaf is detached only once the user agrees to the gap, with tickets held across it", async () => {
    const world = await pair(undefined, false);
    await bindToLostProof(world);
    older(world);
    const seen = watch(world);
    const { calls, run } = repairOf(world);
    expect(await run()).toEqual({ outcome: "confirm", ends: IN_TRANSIT });
    expect(seen).not.toContain("detach_controller");
    expect(calls).toEqual([]);
    expect(await run(IN_TRANSIT)).toEqual({ outcome: "repaired", ends: IN_TRANSIT });
    expect(seen.filter((command) => command === "detach_controller")).toHaveLength(1);
    expect(refused(world)).toBe(false);
    expect(calls).toEqual(["mail", "hold", "mail", "resume"]);
  }, 15_000);

  test("another command node's binding there is not touched", async () => {
    const world = await pair(undefined, false);
    const other = { id: "bk_other", proof: "orklink_" + "O".repeat(43) };
    await bearer(
      world,
      "attach_controller",
      { controllerId: other.id, displayName: "Other" },
      { ...proofOf(other.id, other.proof), [LINK_STABLE_HEADER]: "1" },
    );
    await bindToLostProof(world);
    const attachment = () =>
      world.network.nodes
        .get("leaf")!
        .storage.attachments.controllers.find((entry) => entry.controllerId === other.id);
    const before = structuredClone(attachment());
    expect((await repairOf(world).run()).outcome).toBe("repaired");
    expect({ ...attachment(), lastContactAt: undefined }).toEqual({
      ...before!,
      lastContactAt: undefined,
    });
    expect(await reads(world, other.id, other.proof)).toBe(true);
  }, 15_000);

  test("a trusted key is named first, kept when the user cancels, and ended when they agree", async () => {
    const world = await pair(undefined, false);
    await bindToLostProof(world, mintBridgeAuthorityKeyPair());
    expect(await keyState(world)).toBe("trusted");
    const seen = watch(world);
    const { calls, run } = repairOf(world);
    for (const accepted of [undefined, [], ["ticket-changes"], "remote-access-key"])
      expect(await run(accepted)).toEqual({ outcome: "confirm", ends: ["remote-access-key"] });
    expect(seen).not.toContain("detach_controller");
    expect(calls).toEqual([]);
    expect(await keyState(world)).toBe("trusted");
    expect(refused(world)).toBe(true);

    expect(await run(["remote-access-key"])).toEqual({
      outcome: "repaired",
      ends: ["remote-access-key"],
    });
    // Offered again, and not trusted until the leaf's user says so.
    expect(await keyState(world)).toBe("new");
  }, 15_000);

  test("ticket changes that could not be collected, or read, are the user's to give up", async () => {
    const world = await pair(undefined, false);
    await bindToLostProof(world);
    older(world);
    const unread = async () => {
      throw new Error("unreadable");
    };
    for (const ticketChangesWaiting of [async () => true, unread]) {
      const { run } = repairOf(world, { ticketChangesWaiting });
      expect(await run(IN_TRANSIT)).toEqual({
        outcome: "confirm",
        ends: ["ticket-changes", "work-in-transit"],
      });
    }
    expect(refused(world)).toBe(true);
  }, 15_000);

  test("what appears on an older leaf while its mail is collected is asked about, not dropped", async () => {
    for (const late of ["ticket-changes", "remote-access-key"]) {
      const world = await pair(undefined, false);
      await bindToLostProof(world);
      older(world);
      const seen = watch(world);
      let queued = false;
      const { calls, run } = repairOf(world, {
        ticketChangesQueued: async () => queued,
        collectMail: async () => {
          if (late === "ticket-changes") queued = true;
          else
            world.commands.set("get_remote_access", async () => ({
              machines: [{ id: SELF, key: { state: "trusted" } }],
            }));
        },
      });
      const result = await run(IN_TRANSIT);
      expect(result.outcome).toBe("confirm");
      expect(result.ends.map(String).sort()).toEqual([late, "work-in-transit"].sort());
      expect(seen).not.toContain("detach_controller");
      expect(calls).toEqual(["hold", "resume"]);
    }
  }, 30_000);

  test("a key trusted after the check is kept by the leaf itself, until the user agrees", async () => {
    const world = await pair(undefined, false);
    await bindToLostProof(world, mintBridgeAuthorityKeyPair());
    const real = world.commands.get("get_remote_access")!;
    // What the check read a moment before the leaf's user trusted the key.
    world.commands.set("get_remote_access", async () => ({
      machines: [{ id: SELF, key: { state: "new" } }],
    }));
    const { run } = repairOf(world);
    expect(await run()).toEqual({ outcome: "confirm", ends: ["remote-access-key"] });
    expect(await keyState(world)).toBe("trusted");
    expect(world.link.connected).toBe(true);
    world.commands.set("get_remote_access", real);
    expect((await run(["remote-access-key"])).outcome).toBe("repaired");
  }, 15_000);
});

describe("nothing is detached", () => {
  test("when the link works", async () => {
    const world = await pair();
    const seen = watch(world);
    expect(await repairOf(world).run(["remote-access-key"])).toEqual({
      outcome: "not-needed",
      ends: [],
    });
    expect(seen).not.toContain("detach_controller");
    expect(await keyState(world)).toBe("trusted");
  }, 15_000);

  for (const [name, command, error, message] of [
    [
      "a leaf without this read",
      "get_node_diagnostics",
      unknownCommand("get_node_diagnostics"),
      "Update Orkestrator",
    ],
    [
      "a read that failed for another reason",
      "get_node_diagnostics",
      new Error("ENOENT /home/someone"),
      "Nothing was changed",
    ],
    [
      "a trusted key that cannot be checked",
      "get_remote_access",
      new Error("ENOENT /home/someone"),
      "Nothing was changed",
    ],
  ] as const)
    test(`for ${name}`, async () => {
      const world = await pair(undefined, false);
      await bindToLostProof(world);
      const seen = watch(world);
      world.commands.set(command, async () => {
        throw error;
      });
      const failure = await repairOf(world)
        .run()
        .catch((thrown: Error) => thrown);
      expect((failure as Error).message).toContain(message);
      expect((failure as Error).message).not.toContain("someone");
      expect(seen).not.toContain("detach_controller");
    }, 15_000);

  for (const [name, answer] of [
    ["is empty", () => undefined],
    ["names no machine", () => ({ machines: [] })],
    [
      "has a state this version does not know",
      () => ({ machines: [{ id: SELF, key: { state: "revoked" } }] }),
    ],
    [
      "refuses the version",
      () => {
        throw unsupportedVersion({
          domain: "nodes",
          range: { min: 2, max: 2 },
          command: "get_remote_access",
        });
      },
    ],
  ] as const)
    test(`when the answer about trusted keys ${name}`, async () => {
      const world = await pair(undefined, false);
      await bindToLostProof(world, mintBridgeAuthorityKeyPair());
      const seen = watch(world);
      world.commands.set("get_remote_access", async () => answer());
      await expect(repairOf(world).run()).rejects.toThrow(
        /Nothing was changed.*Update Orkestrator/,
      );
      expect(seen).not.toContain("detach_controller");
      expect(await keyState(world)).toBe("trusted");
    }, 15_000);

  test("when its logs cannot be read, and the refusal still shows", async () => {
    const world = await pair(undefined, false);
    await bindToLostProof(world);
    const seen = watch(world);
    world.commands.set("get_node_diagnostics", async () => ({ version: "2.50.0" }));
    await expect(repairOf(world).run()).rejects.toThrow(/cannot read. Nothing was changed/);
    expect(seen).not.toContain("detach_controller");
    expect(refused(world)).toBe(true);
  }, 15_000);

  test("when the link reconnected with a working binding while mail was collected", async () => {
    const world = await pair(undefined, false);
    await bindToLostProof(world);
    older(world);
    let seen: string[] = [];
    const { run } = repairOf(world, {
      collectMail: async () => {
        world.link.stop("connecting");
        await bearer(world, "detach_controller", { controllerId: SELF });
        await world.link.start();
        seen = watch(world);
      },
    });
    expect(await run(IN_TRANSIT)).toEqual({ outcome: "not-needed", ends: [] });
    expect(seen).not.toContain("detach_controller");
  }, 15_000);

  test("when a ticket sync with the machine does not end in time", async () => {
    const world = await pair(undefined, false);
    await bindToLostProof(world);
    older(world);
    const seen = watch(world);
    const { run } = repairOf(world, {
      holdTicketSync: async () => {
        throw new Error("timed out");
      },
    });
    await expect(run(IN_TRANSIT)).rejects.toThrow("Tickets are still being synced");
    expect(seen).not.toContain("detach_controller");
  }, 15_000);

  test("by a second repair of the same machine while one runs", async () => {
    const world = await pair(undefined, false);
    await bindToLostProof(world);
    older(world);
    const held = Promise.withResolvers<boolean>();
    const { run } = repairOf(world, { ticketChangesWaiting: () => held.promise });
    const first = run(IN_TRANSIT);
    await expect(run()).rejects.toThrow("already being repaired");
    held.resolve(false);
    expect((await first).outcome).toBe("repaired");
  }, 15_000);
});

test("a leaf from before the refusal code, remote access and the attach answer is repaired too", async () => {
  const world = await pair(undefined, false);
  await bindToLostProof(world);
  older(world);
  const real = new Map(world.commands);
  world.commands.set("get_remote_access", async () => {
    throw unknownCommand("get_remote_access");
  });
  world.commands.set("get_node_diagnostics", async (...args) => {
    try {
      return await real.get("get_node_diagnostics")!(...args);
    } catch {
      throw new Error("Diagnostics require an attached command node.");
    }
  });
  world.commands.set("attach_controller", async (...args) => {
    const { linkAccepted: _, ...answer } = (await real.get("attach_controller")!(
      ...args,
    )) as AttachControllerResult;
    return answer;
  });
  expect((await repairOf(world).run(IN_TRANSIT)).outcome).toBe("repaired");
  expect(refused(world)).toBe(false);
}, 15_000);

for (const [step, leaf] of [
  ["detach_controller", "current"],
  ["attach_controller", "current"],
  ["detach_controller", "older"],
  ["attach_controller", "older"],
] as const)
  test(`when a ${leaf} leaf's answer to ${step} is lost, the next connection attaches by itself`, async () => {
    const world = await pair(undefined, false);
    await bindToLostProof(world);
    if (leaf === "older") older(world);
    const real = world.commands.get(step)!;
    world.commands.set(step, async (...args) => {
      world.commands.set(step, real);
      if (step === "detach_controller") await real(...args);
      throw new Error("lost");
    });
    await expect(repairOf(world).run(IN_TRANSIT)).rejects.toThrow("stopped halfway");
    await waitUntil(() => world.link.connected, "the link to attach again");
    expect(await world.link.invoke("get_node_diagnostics", {})).toBeDefined();
    expect(refused(world)).toBe(false);
    expect(await repairOf(world).run()).toEqual({ outcome: "not-needed", ends: [] });
  }, 15_000);

for (const leaf of ["current", "older"])
  test(`a machine forgotten during its repair stays detached (${leaf} leaf)`, async () => {
    const world = await pair(undefined, false);
    await bindToLostProof(world);
    if (leaf === "older") older(world);
    const seen = watch(world);
    const reached = Promise.withResolvers<void>();
    const answer = Promise.withResolvers<void>();
    const real = world.commands.get("detach_controller")!;
    world.commands.set("detach_controller", async (...args) => {
      world.commands.set("detach_controller", real);
      const result = await real(...args);
      reached.resolve();
      await answer.promise;
      return result;
    });
    const repair = repairOf(world)
      .run(IN_TRANSIT)
      .catch((error: Error) => error.message);
    await reached.promise;
    const forgotten = world.network.nodes.get("desk")!.service.forgetNode({ nodeId: "bk_leaf" });
    await waitUntil(() => !world.link.connected, "the link to stop");
    answer.resolve();
    expect(await forgotten).toEqual({ forgotten: true, detached: true });
    expect(await repair).toContain("disconnected from it");
    expect(seen).not.toContain("attach_controller");
    expect(world.leaf.listControllers()).toEqual([]);
  }, 15_000);

test("logs that cannot be read after the repair are an error, not a success", async () => {
  for (const unusable of [null, {}, { capturedAt: "2027-01-01T00:00:00Z", logs: [] }]) {
    const world = await pair(undefined, false);
    await bindToLostProof(world);
    const attach = world.commands.get("attach_controller")!;
    world.commands.set("attach_controller", (...args) => {
      world.commands.set("get_node_diagnostics", async () => unusable);
      return attach(...args);
    });
    await expect(repairOf(world).run()).rejects.toThrow(/cannot read. Its link was attached again/);
  }
}, 30_000);

test("a client that takes the binding during the repair is reported, not accepted", async () => {
  const world = await pair(undefined, false);
  await bindToLostProof(world);
  const real = world.commands.get("attach_controller")!;
  // Another holder of the token is quicker: its proof is bound in the gap.
  world.commands.set("attach_controller", async (...args) => {
    world.commands.set("attach_controller", real);
    await bearer(
      world,
      "attach_controller",
      { controllerId: SELF, displayName: "Desk" },
      proofOf(SELF, LOST_PROOF),
    );
    return real(...args);
  });
  await expect(repairOf(world).run()).rejects.toThrow("still refuses its logs");
  expect(refused(world)).toBe(true);
}, 15_000);

describe("a repair without the user", () => {
  const FOREIGN = "orklink_" + "F".repeat(43);
  const binding = (world: World) =>
    world.network.nodes
      .get("leaf")!
      .storage.attachments.controllers.find((entry) => entry.controllerId === SELF);
  /** Bound to another client's proof, marked as lasting. */
  async function bindToLastingProof(world: World) {
    await bearer(world, "detach_controller", { controllerId: SELF });
    await bearer(
      world,
      "attach_controller",
      { controllerId: SELF, displayName: "Desk" },
      { ...proofOf(SELF, FOREIGN), [LINK_STABLE_HEADER]: "1" },
    );
  }
  async function reconnect(world: World) {
    world.link.stop("connecting");
    await world.link.start();
    expect(world.link.connected).toBe(true);
  }

  test("makes the logs readable, says so once and leaves a lasting proof", async () => {
    const world = await pair(undefined, false);
    await bindToLostProof(world);
    expect(world.link.boundToUnmarkedProof).toBe(true);
    const seen = watch(world);
    const { calls, byItself } = repairOf(world);
    await Promise.all([byItself(), byItself()]);
    await byItself();
    expect(refused(world)).toBe(false);
    expect(await world.link.invoke("get_node_diagnostics", {})).toBeDefined();
    expect(binding(world)).toMatchObject({ linkStable: true });
    expect(calls).toEqual(["tell bk_leaf"]);
    expect(seen.filter((command) => command === "detach_controller")).toHaveLength(1);
  }, 15_000);

  test("does nothing when it would end a trusted key, and the user can still repair", async () => {
    const world = await pair(undefined, false);
    await bindToLostProof(world, mintBridgeAuthorityKeyPair());
    const seen = watch(world);
    const { calls, run, byItself } = repairOf(world);
    await byItself();
    expect(seen).not.toContain("detach_controller");
    expect(calls).toEqual([]);
    expect(await keyState(world)).toBe("trusted");
    expect(refused(world)).toBe(true);
    expect(await run()).toEqual({ outcome: "confirm", ends: ["remote-access-key"] });
  }, 15_000);

  test("keeps a key that was trusted after the check", async () => {
    const world = await pair(undefined, false);
    await bindToLostProof(world, mintBridgeAuthorityKeyPair());
    world.commands.set("get_remote_access", async () => ({
      machines: [{ id: SELF, key: { state: "new" } }],
    }));
    const { calls, byItself } = repairOf(world);
    await byItself();
    expect(calls).toEqual([]);
    expect(await keyState(world)).toBe("trusted");
    expect(await reads(world, SELF, LOST_PROOF)).toBe(true);
  }, 15_000);

  test("does nothing for a leaf that would have to detach, or does not say what it holds", async () => {
    for (const change of [
      older,
      (world: World) => {
        const real = world.commands.get("attach_controller")!;
        world.commands.set("attach_controller", async (...args) => {
          const { boundLinkStable: _, ...answer } = (await real(...args)) as AttachControllerResult;
          return answer;
        });
      },
    ]) {
      const world = await pair(undefined, false);
      change(world);
      await bindToLostProof(world);
      if (change === older) older(world);
      else await reconnect(world);
      const seen = watch(world);
      const { calls, byItself } = repairOf(world);
      await byItself();
      expect(seen).toEqual([]);
      expect(calls).toEqual([]);
      expect(refused(world)).toBe(true);
    }
  }, 30_000);

  test("leaves a lasting proof that is not its own, also one bound after the check", async () => {
    const world = await pair(undefined, false);
    await bindToLastingProof(world);
    await world.link.reattach();
    expect(refused(world)).toBe(true);
    expect(world.link.boundToUnmarkedProof).toBe(false);
    const seen = watch(world);
    const first = repairOf(world);
    await first.byItself();
    expect(seen).toEqual([]);

    await bindToLostProof(world);
    const { calls, byItself } = repairOf(world);
    const real = world.commands.get("get_remote_access")!;
    world.commands.set("get_remote_access", async (...args) => {
      const answer = await real(...args);
      await bindToLastingProof(world);
      return answer;
    });
    await byItself();
    expect(calls).toEqual([]);
    expect(await reads(world, SELF, FOREIGN)).toBe(true);
    expect(refused(world)).toBe(true);
    expect(world.link.connected).toBe(true);
  }, 15_000);

  test("asks a leaf to let go once, however often the link reconnects", async () => {
    const world = await pair(undefined, false);
    await bindToLostProof(world);
    const seen: string[] = [];
    const real = world.commands.get("detach_controller")!;
    world.commands.set("detach_controller", async () => {
      seen.push("detach_controller");
      throw new Error("lost");
    });
    const { calls, run, byItself } = repairOf(world);
    await byItself();
    await waitUntil(() => world.link.connected, "the link to attach again");
    for (let i = 0; i < 3; i += 1) {
      await reconnect(world);
      expect(world.link.boundToUnmarkedProof).toBe(true);
      await byItself();
    }
    expect(seen).toHaveLength(1);
    expect(calls).toEqual([]);
    expect(refused(world)).toBe(true);
    world.commands.set("detach_controller", real);
    expect(await run()).toEqual({ outcome: "repaired", ends: [] });
  }, 15_000);

  test("is told when it worked although its answer was lost, unless the user repaired it", async () => {
    for (const byUser of [false, true]) {
      const world = await pair(undefined, false);
      await bindToLostProof(world);
      const real = world.commands.get("detach_controller")!;
      world.commands.set("detach_controller", async (...args) => {
        world.commands.set("detach_controller", real);
        if (!byUser) await real(...args);
        throw new Error("lost");
      });
      const { calls, run, byItself } = repairOf(world);
      await byItself();
      await waitUntil(() => world.link.connected, "the link to attach again");
      if (byUser) expect((await run()).outcome).toBe("repaired");
      expect(refused(world)).toBe(false);
      await byItself();
      await byItself();
      expect(calls).toEqual(byUser ? [] : ["tell bk_leaf"]);
    }
  }, 30_000);

  /** Has the leaf answer `command` late: after `release`, with what was true when it was asked. */
  function answerLate(world: World, command: string) {
    const real = world.commands.get(command)!;
    const reached = Promise.withResolvers<void>();
    const held = Promise.withResolvers<void>();
    world.commands.set(command, async (...args) => {
      world.commands.set(command, real);
      const answer = await real(...args);
      reached.resolve();
      await held.promise;
      return answer;
    });
    return { reached: reached.promise, release: held.resolve };
  }

  test("is not allowed by an answer that an earlier connection was given late", async () => {
    const world = await pair(undefined, false);
    await bindToLostProof(world);
    const late = answerLate(world, "attach_controller");
    const reattached = world.link.reattach();
    await late.reached;
    const real = world.commands.get("attach_controller")!;
    world.commands.set("attach_controller", async (...args) => {
      const { boundLinkStable: _, ...answer } = (await real(...args)) as AttachControllerResult;
      return answer;
    });
    await reconnect(world);
    late.release();
    await reattached;
    expect(refused(world)).toBe(true);
    expect(world.link.boundToUnmarkedProof).toBe(false);
    const seen = watch(world);
    const { calls, byItself } = repairOf(world);
    await byItself();
    expect(seen).toEqual([]);
    expect(calls).toEqual([]);
  }, 15_000);

  test("ends what the leaf said before when a later answer on the connection leaves it out", async () => {
    const world = await pair(undefined, false);
    await bindToLostProof(world);
    expect(world.link.boundToUnmarkedProof).toBe(true);
    world.commands.set("attach_controller", async () => ({ nodeId: "bk_leaf", mode: "leaf" }));
    await world.link.reattach();
    expect(refused(world)).toBe(true);
    expect(world.link.boundToUnmarkedProof).toBe(false);
  }, 15_000);

  test("is not undone by a refusal from before it that arrives after it", async () => {
    const world = await pair(undefined, false);
    await bindToLostProof(world);
    const late = answerLate(world, "attach_controller");
    const reattached = world.link.reattach();
    await late.reached;
    const { calls, byItself } = repairOf(world);
    await byItself();
    expect(refused(world)).toBe(false);
    late.release();
    await reattached;
    expect(refused(world)).toBe(false);
    expect(calls).toEqual(["tell bk_leaf"]);
  }, 15_000);

  /** Runs `read` for the next diagnostics read after the leaf was attached again. */
  function onFinalRead(world: World, read: () => unknown) {
    const attach = world.commands.get("attach_controller")!;
    const diagnostics = world.commands.get("get_node_diagnostics")!;
    world.commands.set("attach_controller", (...args) => {
      world.commands.set("attach_controller", attach);
      world.commands.set("get_node_diagnostics", async () => {
        world.commands.set("get_node_diagnostics", diagnostics);
        return read();
      });
      return attach(...args);
    });
  }

  for (const [name, read] of [
    [
      "fails",
      () => {
        throw new Error("busy");
      },
    ],
    ["cannot be read", () => ({})],
  ] as const)
    test(`is told once when only the final read ${name}`, async () => {
      const world = await pair(undefined, false);
      await bindToLostProof(world);
      onFinalRead(world, read);
      const seen = watch(world);
      const { calls, byItself } = repairOf(world);
      await byItself();
      expect(refused(world)).toBe(false);
      expect(calls).toEqual(["tell bk_leaf"]);
      await reconnect(world);
      await byItself();
      expect(await world.link.invoke("get_node_diagnostics", {})).toBeDefined();
      expect(calls).toEqual(["tell bk_leaf"]);
      expect(seen.filter((command) => command === "detach_controller")).toHaveLength(1);
    }, 15_000);

  test("is told on the next connection when this one is lost during the final read", async () => {
    const world = await pair(undefined, false);
    await bindToLostProof(world);
    onFinalRead(world, () => {
      world.link.stop("connecting");
      throw new Error("lost");
    });
    const seen = watch(world);
    const { calls, run, byItself } = repairOf(world);
    await byItself();
    expect(calls).toEqual([]);
    // The user's own attempt cannot reach the machine either, and settles nothing.
    await expect(run()).rejects.toThrow("could not be asked");
    await world.link.start();
    for (let i = 0; i < 2; i += 1) await byItself();
    expect(refused(world)).toBe(false);
    expect(calls).toEqual(["tell bk_leaf"]);
    expect(seen.filter((command) => command === "detach_controller")).toHaveLength(1);
  }, 15_000);

  test("is not told when another client took the binding meanwhile", async () => {
    const world = await pair(undefined, false);
    await bindToLostProof(world);
    const real = world.commands.get("attach_controller")!;
    world.commands.set("attach_controller", async (...args) => {
      world.commands.set("attach_controller", real);
      await bearer(
        world,
        "attach_controller",
        { controllerId: SELF, displayName: "Desk" },
        proofOf(SELF, FOREIGN),
      );
      return real(...args);
    });
    const { calls, byItself } = repairOf(world);
    await byItself();
    await reconnect(world);
    await byItself();
    expect(refused(world)).toBe(true);
    expect(calls).toEqual([]);
  }, 15_000);

  test("looks once per connection, and again on the next one", async () => {
    const world = await pair(undefined, false);
    await bindToLostProof(world);
    const real = world.commands.get("get_remote_access")!;
    let asked = 0;
    world.commands.set("get_remote_access", async () => {
      asked += 1;
      throw new Error("busy");
    });
    const { calls, byItself } = repairOf(world);
    for (let i = 0; i < 3; i += 1) await byItself();
    expect(asked).toBe(1);
    world.commands.set("get_remote_access", real);
    await byItself();
    expect(refused(world)).toBe(true);
    await reconnect(world);
    await byItself();
    expect(refused(world)).toBe(false);
    expect(calls).toEqual(["tell bk_leaf"]);
  }, 15_000);

  test("does not take a binding back that another client made since", async () => {
    const world = await pair(undefined, false);
    await bindToLostProof(world);
    const { calls, byItself } = repairOf(world);
    await byItself();
    await bindToLostProof(world);
    await reconnect(world);
    expect(world.link.boundToUnmarkedProof).toBe(true);
    await byItself();
    expect(refused(world)).toBe(true);
    expect(calls).toEqual(["tell bk_leaf"]);
  }, 15_000);

  test("the user's Repair link waits for one that runs", async () => {
    const world = await pair(undefined, false);
    await bindToLostProof(world);
    const { run, byItself } = repairOf(world);
    const automatic = byItself();
    expect(await run()).toEqual({ outcome: "not-needed", ends: [] });
    await automatic;
  }, 15_000);

  test("the user's Repair link also waits for the one that a reconnect starts next", async () => {
    const world = await pair(undefined, false);
    await bindToLostProof(world);
    const late = answerLate(world, "get_remote_access");
    const { calls, run, byItself } = repairOf(world);
    const automatic = byItself();
    await late.reached;
    const user = run();
    await reconnect(world);
    expect(world.link.boundToUnmarkedProof).toBe(true);
    late.release();
    expect(await user).toEqual({ outcome: "not-needed", ends: [] });
    await automatic;
    expect(calls).toEqual(["tell bk_leaf"]);
  }, 15_000);
});

describe("a client with only the leaf's gateway token", () => {
  const OWN = "orklink_" + "A".repeat(43);

  test("can have less released with `unmarkedOnly` than without it", async () => {
    const world = await pair(undefined, false);
    const release = (args: object) =>
      bearer(world, "detach_controller", {
        controllerId: SELF,
        linkOnly: true,
        linkDigest: linkProofDigest(OWN),
        endTrustedKey: true,
        ...args,
      });
    expect((await release({ unmarkedOnly: true })).result).toEqual({
      detached: false,
      linkStable: true,
    });
    expect(await world.link.invoke("get_node_diagnostics", {})).toBeDefined();
    expect((await release({})).result).toEqual({ detached: false });
  }, 15_000);

  test("cannot take a working binding, before or after a repair", async () => {
    const world = await pair(undefined, false);
    const attempt = async () => {
      for (const headers of [
        proofOf(SELF, OWN),
        { ...proofOf(SELF, OWN), [LINK_STABLE_HEADER]: "1" },
      ]) {
        const answer = await bearer(
          world,
          "attach_controller",
          { controllerId: SELF, displayName: "Desk", linkDigest: linkProofDigest(OWN) },
          headers,
        );
        expect(answer.result).toMatchObject({ linkAccepted: false });
        expect(await reads(world, SELF, OWN)).toBe(false);
        expect(await world.link.invoke("get_node_diagnostics", {})).toBeDefined();
      }
    };
    await attempt();
    await bindToLostProof(world);
    await repairOf(world).run();
    await attempt();
  }, 15_000);

  test("learns nothing new from attaching without a proof, and cannot start a repair", async () => {
    const world = await pair(undefined, false);
    const answer = await bearer(world, "attach_controller", {
      controllerId: SELF,
      displayName: "Desk",
    });
    expect(Object.keys(answer.result as object).sort()).toEqual(["mode", "nodeId"]);
    // With a proof of its own it learns whether the bound one is marked, and no more.
    for (const stable of [true, false]) {
      if (!stable) await bindToLostProof(world);
      const { result } = await bearer(
        world,
        "attach_controller",
        { controllerId: SELF, displayName: "Desk" },
        proofOf(SELF, OWN),
      );
      expect(result).toEqual({
        nodeId: "bk_leaf",
        mode: "leaf",
        linkAccepted: false,
        boundLinkStable: stable,
      });
    }
    // The leaf is subordinate: it repairs no link, whoever asks.
    await expect(world.leaf.repairableLink("bk_desk")).rejects.toThrow("leaf mode");
  }, 15_000);
});
