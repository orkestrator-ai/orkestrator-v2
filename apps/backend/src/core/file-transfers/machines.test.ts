import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";

import { MIB, noise, sha256, withMethods } from "./engine-test-support.js";
import { stopHashing } from "./hashing.js";
import { BLOCK_BYTES } from "./limits.js";
import { World } from "./machines-test-support.js";
import { SpaceBook } from "./space.js";

let world: World;
afterEach(() => world.dispose());
afterAll(stopHashing);

const LARGE = 24 * MIB;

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
    const release = world.blocks.holdAfter(4);
    const large = put("north", "large", 2 * LARGE);
    const id = world.transfer("north", "south", ["large"]);
    await arrived(id, 4 * BLOCK_BYTES);
    expect(world.manager.get(id).route?.kind).toBe("direct");
    world.blocked.add("north>south").add("south>north");
    for (const end of ["north", "south"]) world.machine(end).cutConnections();
    release();
    const record = await world.manager.wait(id);
    expect(record).toMatchObject({ status: "completed", route: { kind: "relay" } });
    expect(got("south", "large")).toBe(large);
    // What went directly was not sent again.
    expect(world.command.bytes).toBeLessThan(2 * LARGE);
  }, 30_000);

  test("a direct route that fails only for data gives way to the relay", async () => {
    world = await World.of("command", "north", "south");
    // The source has to send, and something on the way refuses its blocks.
    world.blocked.add("south>north");
    let refused = 0;
    world.interfere = (from, to, op) => {
      if (from !== "north" || to !== "south" || !op.startsWith("write")) return;
      refused += 1;
      throw Object.assign(new Error("too large"), { code: "ECONNRESET" });
    };
    const large = put("north", "large", 5 * MIB);
    const id = world.transfer("north", "south", ["large"]);
    const record = await world.manager.wait(id);
    expect(record).toMatchObject({ status: "completed", route: { kind: "relay" } });
    expect(refused).toBeGreaterThan(0);
    expect(got("south", "large")).toBe(large);
  }, 30_000);

  test("connections that went silent are given up one by one while others work", async () => {
    world = await World.of("command", "north", "south");
    for (const id of ["north", "south"])
      Object.assign(world.machine(id).linkTiming, { quietMs: 200, stallMs: 400 });
    let blocks = 0;
    // The first ones tell how fast the link is; then a few never get an answer.
    world.interfere = async (_from, _to, op) => {
      if (op !== "block" && op !== "write") return;
      blocks += 1;
      if (blocks > 4 && blocks <= 8) await new Promise(() => undefined);
    };
    const large = put("north", "large", LARGE);
    const id = world.transfer("north", "south", ["large"]);
    const record = await world.manager.wait(id);
    expect(record).toMatchObject({ status: "completed", route: { kind: "direct" } });
    expect(blocks).toBeGreaterThanOrEqual(LARGE / BLOCK_BYTES + 4);
    expect(got("south", "large")).toBe(large);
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
      const release = world.blocks.holdAfter(5);
      const large = put("north", "large", LARGE);
      const id = world.transfer("north", "south", ["large"]);
      await arrived(id, 5 * BLOCK_BYTES);
      if (who === "command") await world.restartCommand();
      else await world.machine(who).restart();
      release();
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
    const release = world.blocks.holdAfter(2);
    const large = put("north", "large", LARGE);
    const id = world.transfer("north", "south", ["large"]);
    await arrived(id, 2 * BLOCK_BYTES);
    await world.restartCommand(async () => {
      expect(existsSync(world.machine("south").file("large"))).toBe(false);
      release();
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
    const release = world.blocks.holdAfter(4);
    const large = put("north", "large", LARGE);
    const id = world.transfer("north", "south", ["large"]);
    await arrived(id, 4 * BLOCK_BYTES);
    await world.restartCommand();
    release();
    const record = await world.manager.wait(id);
    expect(record).toMatchObject({ status: "completed", route: { kind: "relay" } });
    expect(got("south", "large")).toBe(large);
  }, 30_000);

  test.each([
    ["to", "command", "north"],
    ["from", "north", "command"],
  ])(
    "data %s a machine whose link comes back at another port goes on",
    async (_name, from, to) => {
      world = await World.of("command", "north");
      const release = world.blocks.holdAfter(3);
      const large = put(from, "large", LARGE);
      const id = world.transfer(from, to, ["large"]);
      await arrived(id, 3 * BLOCK_BYTES);
      const before = world.machine("north").port;
      await world.machine("north").moveAddress();
      expect(world.machine("north").port).not.toBe(before);
      release();
      expect((await world.manager.wait(id)).status).toBe("completed");
      expect(got(to, "large")).toBe(large);
    },
    30_000,
  );

  test("a list built anew never mixes up the files, and keeps what was put in place", async () => {
    world = await World.of("command", "north", "south");
    const north = world.machine("north");
    mkdirSync(north.file("tree"));
    const hashes = new Map<string, string>();
    const add = (name: string, size: number) => hashes.set(name, put("north", name, size));
    for (let index = 0; index < 8; index += 1) add(`tree/m${index}`, 3 * MIB + index);
    // As a source lists it, in an order of the test's own.
    const listed: string[][] = [];
    north.wrapSource = (files) =>
      withMethods(files, {
        list: async (_paths, page) => {
          const names = Array.from(hashes.keys()).toSorted();
          listed.push(names);
          page(
            names.map((name) => ({
              path: name,
              size: statSync(north.file(name)).size,
              executable: false,
              found: true,
            })),
          );
        },
      });
    await north.restart();
    // Every file has two blocks and four files are open at once, so a file is in
    // place after eight blocks at the latest. No later block gets an answer: the
    // transfer is under way when it is cancelled, however late that is noticed.
    let blocks = 0;
    world.interfere = async (_from, _to, op) => {
      if (op !== "block" && op !== "write") return;
      blocks += 1;
      if (blocks > 8) await new Promise(() => undefined);
    };
    const id = world.transfer("north", "south", ["tree"]);
    while ((world.manager.get(id).progress?.filesDone ?? 0) === 0) await Bun.sleep(20);
    expect((await world.manager.cancel(id)).status).toBe("cancelled");
    world.interfere = null;
    const inPlace = readdirSync(world.machine("south").file("tree")).filter(
      (name) => !name.startsWith("."),
    );
    expect(inPlace.length).toBeGreaterThan(0);

    // What the source knew of the transfer is gone, and every number moves by one.
    north.ends.journal.removeEnd(id, "source");
    add("tree/a", 3 * MIB + 100);
    await world.manager.retry(id);
    const record = await world.manager.wait(id);
    expect(record.failure).toBeUndefined();
    expect(record).toMatchObject({ status: "completed", progress: { files: 9, filesDone: 9 } });
    expect(listed).toHaveLength(2);
    for (const [name, hash] of hashes) expect([name, got("south", name)]).toEqual([name, hash]);
    expect(readdirSync(world.machine("south").file("tree"))).toHaveLength(9);
  }, 60_000);

  test("a source that restarts while it lists starts its list over at both ends", async () => {
    world = await World.of("command", "north", "south");
    const north = world.machine("north");
    const hashes = new Map(["b", "c", "a"].map((name) => [name, put("north", name, 300 * 1024)]));
    const entry = (name: string) => ({
      path: name,
      size: 300 * 1024,
      executable: false,
      found: true,
    });
    let lists = 0;
    north.wrapSource = (files) =>
      withMethods(files, {
        list: async (_paths, page, _omit, signal) => {
          lists += 1;
          if (lists > 1) {
            page(["a", "b", "c"].map(entry));
            return;
          }
          page(["b", "c"].map(entry));
          await new Promise((_, reject) => {
            signal.addEventListener("abort", () => reject(signal.reason as Error));
          });
        },
      });
    await north.restart();
    const id = world.transfer("north", "south", ["."]);
    const { journal } = world.machine("south").ends;
    const deadline = Date.now() + 15_000;
    while (journal.filesAfter(id, "destination", -1, 10).length === 0) {
      if (Date.now() > deadline) throw new Error("The first page did not arrive.");
      await Bun.sleep(10);
    }
    await north.restart();
    expect((await world.manager.wait(id)).status).toBe("completed");
    expect(lists).toBe(2);
    for (const [name, hash] of hashes) expect([name, got("south", name)]).toEqual([name, hash]);
  }, 30_000);

  test("a machine that is away is waited for, and one that was removed is not", async () => {
    world = await World.of("command", "north", "south");
    put("north", "a", 10);
    world.offline.add("south");
    const id = world.transfer("north", "south", ["a"]);
    while (world.manager.get(id)?.status !== "waiting") await Bun.sleep(5);
    expect(world.manager.get(id)?.waitingFor).toBe("Waiting for The south to be reachable.");
    world.offline.delete("south");
    world.announce("south");
    expect((await world.manager.wait(id)).status).toBe("completed");
    world.removed.add("south");
    const gone = await world.manager.wait(world.transfer("north", "south", ["a"]));
    expect(gone).toMatchObject({ status: "failed", failure: { code: "machine-removed" } });
  });

  test("cancelled or failed, a transfer continues from what arrived", async () => {
    world = await World.of("command", "north", "south");
    const release = world.blocks.holdAfter(4);
    const large = put("north", "large", LARGE);
    const id = world.transfer("north", "south", ["large"]);
    await arrived(id, 4 * BLOCK_BYTES);
    expect((await world.manager.cancel(id)).status).toBe("cancelled");
    release();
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
  test("a large folder is copied within one machine at the first attempt", async () => {
    world = await World.of("command", "north");
    const north = world.machine("north");
    mkdirSync(north.file("tree"));
    for (let index = 0; index < 1_200; index += 1)
      writeFileSync(north.file(`tree/${index}`), String(index));
    const opened: string[] = [];
    const { ends } = north;
    const open = ends.open.bind(ends);
    ends.open = (input) => {
      opened.push(input.role);
      return open(input);
    };
    const id = world.transfer("north", "north", ["tree"], { toDirectory: "copy" });
    const record = await world.manager.wait(id);
    expect(record).toMatchObject({
      status: "completed",
      route: { kind: "local" },
      progress: { files: 1_200, filesDone: 1_200 },
    });
    expect(readdirSync(north.file("copy/tree"))).toHaveLength(1_200);
    expect(readFileSync(north.file("copy/tree/1199"), "utf8")).toBe("1199");
    // An end that lost what the other one kept is opened again.
    expect(opened.toSorted()).toEqual(["destination", "source"]);
  }, 30_000);

  test("a slow list is handed on once, page by page", async () => {
    world = await World.of("command", "north", "south");
    const [north, south] = [world.machine("north"), world.machine("south")];
    for (const name of ["a", "b"]) put("north", name, 10);
    let empty = 0;
    north.wrapSource = (files) =>
      withMethods(files, {
        list: async (_paths, page) => {
          for (const name of ["a", "b"]) {
            page([{ path: name, size: 10, executable: false, found: true }]);
            // The next page is ready only after an answer had to do without it.
            const before = empty;
            while (empty === before) await Bun.sleep(5);
          }
        },
      });
    await north.restart();
    // Answers with an empty page when the next one is not ready soon.
    const page = north.ends.files.bind(north.ends);
    north.ends.files = async (id, after) => {
      const answer = await page(id, after, 50);
      if (answer.files.length === 0 && !answer.done) empty += 1;
      return answer;
    };
    const added: number[] = [];
    const add = south.ends.addFiles.bind(south.ends);
    south.ends.addFiles = (id, listing, files) => {
      added.push(...files.map(({ file }) => file));
      return add(id, listing, files);
    };
    const record = await world.manager.wait(world.transfer("north", "south", ["."]));
    expect(record).toMatchObject({ status: "completed", progress: { filesDone: 2 } });
    expect(empty).toBeGreaterThan(0);
    expect(added).toEqual([0, 1]);
  });

  test("someone waiting is answered when nothing moves, although the run goes on", async () => {
    world = await World.of("command", "north", "south");
    put("north", "large", 5 * MIB);
    world.interfere = async (_from, _to, op) => {
      if (op === "block" || op === "write") await new Promise(() => undefined);
    };
    const id = world.transfer("north", "south", ["large"], { patienceMs: 1_500 });
    const record = await world.manager.wait(id, 15_000);
    expect(record.status).toBe("failed");
    expect(existsSync(world.machine("south").file("large"))).toBe(false);
  }, 30_000);

  test("a full history loses hidden and finished transfers before one to continue", async () => {
    world = await World.of("command");
    const cancelled = "00000000-0000-4000-8000-000000000000";
    const record = (transferId: string, createdAt: number, change: object) =>
      world.command.ends.journal.saveRecord(transferId, createdAt, {
        transferId,
        createdAt,
        from: { nodeId: "command", scope: {} },
        to: { nodeId: "command", scope: {} },
        paths: ["a"],
        existing: "fail",
        actor: "test",
        status: "completed",
        sealed: true,
        restarted: 0,
        omissions: { count: 0, named: [] },
        ...change,
      });
    record(cancelled, 1, { status: "cancelled", parkedAt: 1 });
    record("visible", 2, {});
    for (let index = 0; index < 198; index += 1)
      record(`hidden-${index}`, 3 + index, { hidden: true });
    put("command", "a", 10);
    for (let index = 0; index < 5; index += 1)
      await world.manager.wait(
        world.transfer("command", "command", ["a"], {
          toDirectory: `copy-${index}`,
          hidden: true,
        }),
      );
    expect(world.manager.get(cancelled)).toMatchObject({ status: "cancelled" });
    expect(world.manager.get("visible")).toMatchObject({ status: "completed" });
    expect(() => world.manager.get("hidden-0")).toThrow("not known");
  });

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
    const release = world.blocks.holdAfter(2);
    put("north", "large", LARGE);
    const id = world.transfer("north", "south", ["large"]);
    await arrived(id, 2 * BLOCK_BYTES);
    world.removed.add("south");
    await world.machine("south").ends.controllerDetached("command");
    const moved = world.machine("south").bytes;
    release();
    expect((await world.manager.wait(id)).failure?.code).toBe("machine-removed");
    expect(world.machine("south").bytes).toBe(moved);
  }, 30_000);
});
