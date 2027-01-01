import { afterEach, describe, expect, test } from "bun:test";
import type { AttachControllerResult } from "@orkestrator/protocol/command-nodes";
import { CONTROLLER_HEADER, SHELL_KEY_HEADER } from "@orkestrator/protocol/command-nodes";
import { unknownCommand } from "@orkestrator/protocol/contract/errors";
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
    collectMail: async () => void calls.push("mail"),
    syncTickets: async () => void calls.push("tickets"),
    ...overrides,
  });
  return { calls, run: (accepted?: unknown) => repair.repair("bk_leaf", accepted) };
}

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
    const { calls, run } = repairOf(world);
    expect(await run()).toEqual({ outcome: "repaired", ends: [] });
    expect(refused(world)).toBe(false);
    expect(await world.link.invoke("get_node_diagnostics", {})).toBeDefined();
    expect(world.link.connected).toBe(true);
    expect(await reads(world, SELF, LOST_PROOF)).toBe(false);
    expect(storage.registry.nodes).toEqual(before.nodes);
    // Mail is collected before the gap, and once more after it.
    expect(calls).toEqual(["mail", "tickets", "mail"]);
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
    const unread = async () => {
      throw new Error("unreadable");
    };
    for (const ticketChangesWaiting of [async () => true, unread]) {
      const { run } = repairOf(world, { ticketChangesWaiting });
      expect(await run()).toEqual({ outcome: "confirm", ends: ["ticket-changes"] });
    }
    expect(refused(world)).toBe(true);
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

  test("by a second repair of the same machine while one runs", async () => {
    const world = await pair(undefined, false);
    await bindToLostProof(world);
    const held = Promise.withResolvers<boolean>();
    const { run } = repairOf(world, { ticketChangesWaiting: () => held.promise });
    const first = run();
    await expect(run()).rejects.toThrow("already being repaired");
    held.resolve(false);
    expect((await first).outcome).toBe("repaired");
  }, 15_000);
});

test("a leaf from before the refusal code, remote access and the attach answer is repaired too", async () => {
  const world = await pair(undefined, false);
  await bindToLostProof(world);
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
  expect((await repairOf(world).run()).outcome).toBe("repaired");
  expect(refused(world)).toBe(false);
}, 15_000);

for (const step of ["detach_controller", "attach_controller"])
  test(`when the answer to ${step} is lost, the next connection attaches by itself`, async () => {
    const world = await pair(undefined, false);
    await bindToLostProof(world);
    const real = world.commands.get(step)!;
    world.commands.set(step, async (...args) => {
      world.commands.set(step, real);
      if (step === "detach_controller") await real(...args);
      throw new Error("lost");
    });
    await expect(repairOf(world).run()).rejects.toThrow("stopped halfway");
    await waitUntil(() => world.link.connected, "the link to attach again");
    expect(await world.link.invoke("get_node_diagnostics", {})).toBeDefined();
    expect(refused(world)).toBe(false);
    expect(await repairOf(world).run()).toEqual({ outcome: "not-needed", ends: [] });
  }, 15_000);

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

describe("a client with only the leaf's gateway token", () => {
  const OWN = "orklink_" + "A".repeat(43);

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
    // The leaf is subordinate: it repairs no link, whoever asks.
    await expect(world.leaf.repairableLink("bk_desk")).rejects.toThrow("leaf mode");
  }, 15_000);
});
