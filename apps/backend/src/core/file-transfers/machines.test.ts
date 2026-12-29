import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";

import { MIB, noise, sha256 } from "./engine-test-support.js";
import { stopHashing } from "./hashing.js";
import { BLOCK_BYTES } from "./limits.js";
import { World } from "./machines-test-support.js";
import { SpaceBook } from "./space.js";

let world: World;
afterEach(() => world.dispose());
afterAll(stopHashing);

const LARGE = 24 * MIB;

/** Leaves time to interrupt: two seconds for a large file. */
function slowly(...ids: string[]): void {
  for (const id of ids) world.machine(id).ends.speedLimit.set(12 * MIB);
}

function put(id: string, name: string, size: number): string {
  const data = noise(size);
  writeFileSync(world.machine(id).file(name), data);
  return sha256(data);
}

const got = (id: string, name: string) => sha256(readFileSync(world.machine(id).file(name)));

/** Until at least this much of the transfer arrived. */
async function arrived(id: string, bytes: number): Promise<void> {
  const deadline = Date.now() + 15_000;
  for (;;) {
    const { status, progress } = world.manager.get(id);
    if ((progress?.bytesOpen ?? 0) + (progress?.bytesDone ?? 0) >= bytes) return;
    if (Date.now() > deadline) throw new Error(`Nothing arrived; the transfer is ${status}.`);
    await Bun.sleep(20);
  }
}

describe("routes", () => {
  test.each([
    ["both ways", [], "north", "south"],
    ["only the destination can connect", ["north>south"], "south", "north"],
    ["only the source can connect", ["south>north"], "north", "south"],
  ])("two leaves exchange data directly: %s", async (_name, blocked, _active, _serving) => {
    world = await World.of("command", "north", "south");
    for (const pair of blocked) world.blocked.add(pair);
    const large = put("north", "large", 5 * MIB);
    put("north", "small", 100);
    const id = world.transfer("north", "south", ["large", "small"]);
    const record = await world.manager.wait(id);
    expect(record).toMatchObject({ status: "completed", route: { kind: "direct" } });
    expect(got("south", "large")).toBe(large);
    expect(world.command.bytes).toBe(0);
    expect(record.results?.map(({ path, status }) => [path, status])).toEqual([
      ["large", "copied"],
      ["small", "copied"],
    ]);
  });

  test("without a direct route the command node passes the data on and keeps none", async () => {
    world = await World.of("command", "north", "south");
    world.blocked.add("north>south").add("south>north");
    const large = put("north", "large", 5 * MIB);
    const id = world.transfer("north", "south", ["large"]);
    const record = await world.manager.wait(id);
    expect(record.status).toBe("completed");
    expect(record.route).toMatchObject({ kind: "relay", through: "The command" });
    expect(record.route?.reason).toContain("The south cannot use a direct route to The north");
    expect(got("south", "large")).toBe(large);
    expect(world.command.bytes).toBe(5 * MIB);
    expect(readdirSync(world.command.file(""))).toEqual([]);
  });

  test("the command node's own files use its link; one machine copies locally", async () => {
    world = await World.of("command", "north");
    const up = put("command", "up", 3 * MIB);
    const down = put("north", "down", 3 * MIB);
    const ids = [
      world.transfer("command", "north", ["up"]),
      world.transfer("north", "command", ["down"]),
      world.transfer("north", "north", ["down"], { toDirectory: "copy" }),
    ];
    const records = await Promise.all(ids.map((id) => world.manager.wait(id)));
    expect(records.map(({ status, route }) => [status, route?.kind])).toEqual([
      ["completed", "direct"],
      ["completed", "direct"],
      ["completed", "local"],
    ]);
    expect(got("north", "up")).toBe(up);
    expect(got("command", "down")).toBe(down);
    expect(got("north", "copy/down")).toBe(down);
  });

  test("a direct route that fails gives way to the relay, from the last good block", async () => {
    world = await World.of("command", "north", "south");
    slowly("north", "south");
    const large = put("north", "large", 2 * LARGE);
    const id = world.transfer("north", "south", ["large"]);
    await arrived(id, 4 * BLOCK_BYTES);
    expect(world.manager.get(id).route?.kind).toBe("direct");
    world.blocked.add("north>south").add("south>north");
    const record = await world.manager.wait(id);
    expect(record).toMatchObject({ status: "completed", route: { kind: "relay" } });
    expect(got("south", "large")).toBe(large);
    // What went directly was not sent again.
    expect(world.command.bytes).toBeLessThan(2 * LARGE);
  }, 30_000);

  test("an address of another machine, or without encryption, gets nothing", async () => {
    world = await World.of("command", "north", "south", "stranger");
    const { port } = world.machine("stranger");
    world.addresses.set("north", `http://127.0.0.1:${port}`);
    world.addresses.set("south", "http://south.test");
    put("north", "large", 5 * MIB);
    const id = world.transfer("north", "south", ["large"]);
    const record = await world.manager.wait(id);
    expect(record).toMatchObject({ status: "completed", route: { kind: "relay" } });
    expect(record.route?.reason).toContain("another machine");
    expect(record.route?.reason).toContain("Only encrypted addresses are used");
    expect(new Set(world.machine("stranger").requests)).toEqual(new Set(["hello"]));
  });
});

describe("recovery", () => {
  test.each(["north", "south", "command"])(
    "a restart of %s keeps the verified blocks",
    async (who) => {
      world = await World.of("command", "north", "south");
      slowly("command", "north", "south");
      const large = put("north", "large", LARGE);
      const id = world.transfer("north", "south", ["large"]);
      await arrived(id, 5 * BLOCK_BYTES);
      if (who === "command") await world.restartCommand();
      else await world.machine(who).restart();
      const record = await world.manager.wait(id);
      expect(record.status).toBe("completed");
      expect(got("south", "large")).toBe(large);
      expect(world.command.bytes).toBe(0);
      const blocks = world.machine("north").requests.filter((op) => op === "block").length;
      // Those under way when it stopped may be sent again, no others.
      expect(blocks).toBeLessThanOrEqual(LARGE / BLOCK_BYTES + 8);
    },
    30_000,
  );

  test("data goes on while the command node is away", async () => {
    world = await World.of("command", "north", "south");
    slowly("north", "south");
    const large = put("north", "large", LARGE);
    const id = world.transfer("north", "south", ["large"]);
    await arrived(id, 2 * BLOCK_BYTES);
    await world.restartCommand(async () => {
      const deadline = Date.now() + 15_000;
      while (!existsSync(world.machine("south").file("large"))) {
        if (Date.now() > deadline) throw new Error("The data did not go on.");
        await Bun.sleep(50);
      }
    });
    expect((await world.manager.wait(id)).status).toBe("completed");
    expect(got("south", "large")).toBe(large);
  }, 30_000);

  test("a relay restarts with its command node", async () => {
    world = await World.of("command", "north", "south");
    world.blocked.add("north>south").add("south>north");
    slowly("north", "south");
    const large = put("north", "large", LARGE);
    const id = world.transfer("north", "south", ["large"]);
    await arrived(id, 4 * BLOCK_BYTES);
    await world.restartCommand();
    const record = await world.manager.wait(id);
    expect(record).toMatchObject({ status: "completed", route: { kind: "relay" } });
    expect(got("south", "large")).toBe(large);
  }, 30_000);

  test("a machine that is away is waited for, and one that was removed is not", async () => {
    world = await World.of("command", "north", "south");
    put("north", "a", 10);
    world.offline.add("south");
    const id = world.transfer("north", "south", ["a"]);
    await Bun.sleep(50);
    expect(world.manager.get(id)).toMatchObject({
      status: "waiting",
      waitingFor: "Waiting for The south to be reachable.",
    });
    world.offline.delete("south");
    world.announce("south");
    expect((await world.manager.wait(id)).status).toBe("completed");
    world.removed.add("south");
    const gone = await world.manager.wait(world.transfer("north", "south", ["a"]));
    expect(gone).toMatchObject({ status: "failed", failure: { code: "machine-removed" } });
  });

  test("cancelled or failed, a transfer continues from what arrived", async () => {
    world = await World.of("command", "north", "south");
    slowly("north", "south");
    const large = put("north", "large", LARGE);
    const id = world.transfer("north", "south", ["large"]);
    await arrived(id, 4 * BLOCK_BYTES);
    expect((await world.manager.cancel(id)).status).toBe("cancelled");
    expect(existsSync(world.machine("south").file("large"))).toBe(false);
    const before = world.machine("north").requests.filter((op) => op === "block").length;
    await world.manager.retry(id);
    const record = await world.manager.wait(id);
    expect(record.status).toBe("completed");
    expect(got("south", "large")).toBe(large);
    const after = world.machine("north").requests.filter((op) => op === "block").length;
    expect(after - before).toBeLessThan(LARGE / BLOCK_BYTES);
  }, 30_000);
});

describe("results", () => {
  test("a folder arrives under another one, with what was left out", async () => {
    world = await World.of("command", "north", "south");
    const north = world.machine("north");
    mkdirSync(north.file("tree/.git"), { recursive: true });
    for (let index = 0; index < 1_200; index += 1)
      writeFileSync(north.file(`tree/${index}`), String(index));
    const id = world.transfer("north", "south", ["tree"], { toDirectory: "in" });
    const record = await world.manager.wait(id);
    expect(record.status).toBe("completed");
    expect(readFileSync(world.machine("south").file("in/tree/1199"), "utf8")).toBe("1199");
    const view = world.manager.view(record);
    expect(view).toMatchObject({
      files: 1_200,
      filesDone: 1_200,
      leftOut: 1,
      leftOutPaths: [{ path: "tree/.git", reason: "git" }],
    });
  });

  test("a refusal reaches the caller with its reason, before any data", async () => {
    world = await World.of("command", "north", "south");
    const south = world.machine("south");
    await south.stop();
    south.space = new SpaceBook({ reserve: Number.MAX_SAFE_INTEGER });
    await south.start();
    put("north", "a", 5 * MIB);
    const record = await world.manager.wait(world.transfer("north", "south", ["a"]));
    expect(record).toMatchObject({ status: "failed", failure: { code: "insufficient-space" } });
    expect(record.failure?.message).toContain("needs 5.0 MiB, and 0 bytes is available");
    expect(world.machine("north").bytes).toBe(0);
    const missing = await world.manager.wait(world.transfer("north", "south", ["none"]));
    expect(missing.failure?.code).toBe("not-found");
  });

  test("the end is told once, also after a restart", async () => {
    world = await World.of("command", "north");
    put("north", "a", 10);
    const id = world.transfer("north", "command", ["a"], { notify: { to: "someone" } });
    await world.manager.wait(id);
    await world.restartCommand();
    expect(world.finished.map(({ transferId }) => transferId)).toEqual([id]);
  });

  test("detaching the command node ends its transfers on a leaf", async () => {
    world = await World.of("command", "north", "south");
    slowly("north", "south");
    put("north", "large", LARGE);
    const id = world.transfer("north", "south", ["large"]);
    await arrived(id, 2 * BLOCK_BYTES);
    world.removed.add("south");
    await world.machine("south").ends.controllerDetached("command");
    const moved = world.machine("south").bytes;
    await Bun.sleep(200);
    expect(world.machine("south").bytes).toBe(moved);
    expect((await world.manager.wait(id)).failure?.code).toBe("machine-removed");
  }, 30_000);
});
