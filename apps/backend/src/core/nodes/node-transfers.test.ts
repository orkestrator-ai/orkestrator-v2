import { afterEach, describe, expect, test } from "bun:test";
import { createHash, randomBytes } from "node:crypto";
import { chmod, mkdir, readFile, stat, symlink, truncate } from "node:fs/promises";

import type { TransferInput } from "./node-file-transfer.js";
import { TransferNodes } from "./node-transfers-test-support.js";

const MIB = 1024 * 1024;
const SELF = "bk_command";
const A = "bk_first";
const B = "bk_second";
const project = { projectId: "p1" };

let world: TransferNodes | null = null;
afterEach(async () => {
  await world?.stop();
  world = null;
});

function input(from: string, to: string, files: string[], more: Partial<TransferInput> = {}) {
  return {
    from: { nodeId: from, scope: project },
    to: { nodeId: to, scope: project },
    files,
    overwrite: false,
    actor: "test",
    ...more,
  } satisfies TransferInput;
}

describe("transfers between nodes that have the engine", () => {
  test("two leaves exchange the data directly, and the receipt says what arrived", async () => {
    world = await TransferNodes.of(SELF, A, B);
    const big = randomBytes(9 * MIB);
    await Bun.write(world.node(A).path("assets/big.bin"), big);
    await Bun.write(world.node(A).path("notes.txt"), "private notes");
    await chmod(world.node(A).path("notes.txt"), 0o755);

    const receipt = await world.transfer.transfer(input(A, B, ["assets/big.bin", "notes.txt"]));

    expect(receipt.error).toBeUndefined();
    expect(receipt).toMatchObject({ status: "completed", route: "Direct", bytes: 9 * MIB + 13 });
    const sha256 = createHash("sha256").update(big).digest("hex");
    expect(receipt.files.find(({ path }) => path === "assets/big.bin")).toEqual({
      path: "assets/big.bin",
      destination: "assets/big.bin",
      bytes: big.length,
      sha256,
    });
    expect((await readFile(world.node(B).path("assets/big.bin"))).equals(big)).toBe(true);
    expect((await stat(world.node(B).path("notes.txt"))).mode & 0o111).not.toBe(0);
    // The older chunked commands carried nothing.
    for (const node of world.nodes.values())
      expect(node.received.filter((command) => command.includes("node_file"))).toEqual([]);
    expect(JSON.stringify(await world.node(SELF).transfers.list())).not.toContain("private notes");
  });

  test("a folder arrives with its structure, and what is left out is said", async () => {
    world = await TransferNodes.of(SELF, A);
    const from = world.node(SELF);
    await Bun.write(from.path("site/index.html"), "<html>");
    await Bun.write(from.path("site/deep/er/data.txt"), "data");
    await Bun.write(from.path("site/.git/config"), "[core]");
    await symlink("/etc/hosts", from.path("site/hosts"));

    const receipt = await world.transfer.transfer(
      input(SELF, A, ["site"], { toDirectory: "copies/" }),
    );

    expect(receipt.status).toBe("completed");
    expect(receipt.files.map(({ path }) => path).toSorted()).toEqual([
      "site/deep/er/data.txt",
      "site/index.html",
    ]);
    expect(receipt.leftOutCount).toBe(2);
    expect(receipt.leftOut?.map(({ reason }) => reason).toSorted()).toEqual(["git", "link"]);
    expect(await readFile(world.node(A).path("copies/site/deep/er/data.txt"), "utf8")).toBe("data");
  });

  test("an existing file is kept, refused or replaced as asked, and only while it is as compared", async () => {
    world = await TransferNodes.of(SELF, A);
    await Bun.write(world.node(SELF).path("x.txt"), "new");
    await Bun.write(world.node(A).path("x.txt"), "old");

    const refused = await world.transfer.transfer(input(SELF, A, ["x.txt"]));
    expect(refused.error).toEqual({ code: "exists", message: "x.txt already exists there." });

    const kept = await world.transfer.transfer(input(SELF, A, ["x.txt"], { skipExisting: true }));
    expect(kept).toMatchObject({ status: "completed", files: [], skipped: ["x.txt"] });

    const changed = await world.transfer.transfer(
      input(SELF, A, ["x.txt"], {
        overwrite: true,
        expectedDestinationSha256: { "x.txt": "0".repeat(64) },
      }),
    );
    expect(changed.error?.code).toBe("changed");
    expect(await readFile(world.node(A).path("x.txt"), "utf8")).toBe("old");

    const old = createHash("sha256").update("old").digest("hex");
    const replaced = await world.transfer.transfer(
      input(SELF, A, ["x.txt"], {
        overwrite: true,
        expectedDestinationSha256: { "x.txt": old },
      }),
    );
    expect(replaced.status).toBe("completed");
    expect(await readFile(world.node(A).path("x.txt"), "utf8")).toBe("new");
  });

  test("a file of more than 64 MiB arrives", async () => {
    world = await TransferNodes.of(SELF, A);
    await Bun.write(world.node(SELF).path("large.bin"), "start");
    await truncate(world.node(SELF).path("large.bin"), 80 * MIB);
    const receipt = await world.transfer.transfer(input(SELF, A, ["large.bin"]));
    expect(receipt.status).toBe("completed");
    expect((await stat(world.node(A).path("large.bin"))).size).toBe(80 * MIB);
  });

  test("seed files join the setup copy list", async () => {
    world = await TransferNodes.of(SELF, A);
    world.node(A).environments.set("env-1", { id: "env-1", projectId: "p1" });
    await Bun.write(world.node(SELF).path(".env"), "KEY=1");
    await Bun.write(world.node(SELF).path("config/local.json"), "{}");
    const receipt = await world.transfer.transfer({
      ...input(SELF, A, [".env", "config/local.json"], { overwrite: true }),
      to: { nodeId: A, scope: { seedEnvironmentId: "env-1" } },
    });
    expect(receipt.error).toBeUndefined();
    const { readSeedManifest } = await import("./node-seed.js");
    const { seedFilesDir } = await import("./node-files.js");
    const seeded = await readSeedManifest(seedFilesDir(world.node(A).dataDir, "env-1"));
    expect(JSON.stringify(seeded)).toContain("config/local.json");
    expect(JSON.stringify(seeded)).toContain(".env");
  });

  test("nothing is written into a project whose folder is moving", async () => {
    world = await TransferNodes.of(SELF, A);
    await Bun.write(world.node(SELF).path("a.txt"), "a");
    const release = await world.node(A).files.reserveProjectMove("p1", new Set(["e1"]));
    const receipt = await world.transfer.transfer(input(SELF, A, ["a.txt"]));
    expect(receipt.error?.message).toContain("being moved");
    release();
  });
});

describe("a transfer nobody waits for", () => {
  const notify = {
    projectId: "p1",
    coordinatorEnvironmentId: "env-c",
    coordinatorTabId: "tab-c",
  };

  test("answers at once, is listed, and wakes the conversation once when it ends", async () => {
    world = await TransferNodes.of(SELF, A, B);
    const self = world.node(SELF);
    await Bun.write(world.node(A).path("large.bin"), "");
    await truncate(world.node(A).path("large.bin"), 200 * MIB);
    self.transfers.setSpeedLimit(0);
    world.node(A).transfers.setSpeedLimit(20 * MIB);
    world.node(B).transfers.setSpeedLimit(20 * MIB);
    const releases = [A, B].map((id) => world!.node(id).blocks.holdAfter(4));

    const receipt = await world.transfer.transfer(
      input(A, B, ["large.bin"], { background: { waitMs: 50, notify } }),
    );
    expect(receipt.status).toBe("running");
    expect(self.mail).toEqual([]);
    const [listed] = await self.transfers.list();
    expect(listed).toMatchObject({
      transferId: receipt.transferId,
      from: { nodeName: "The first machine" },
      to: { nodeName: "The second machine" },
    });

    world.node(A).transfers.setSpeedLimit(0);
    world.node(B).transfers.setSpeedLimit(0);
    for (const release of releases) release();
    const ended = await self.transfers.wait(receipt.transferId);
    expect(ended.status).toBe("completed");
    // The event is held back a moment, so that a busy transfer sends few of them.
    for (let tries = 0; tries < 200 && self.events.length === 0; tries++) await Bun.sleep(10);
    expect(self.mail).toHaveLength(1);
    expect(self.mail[0]!.message).toMatchObject({
      toEnvironmentId: "env-c",
      toTabId: "tab-c",
      subject: "File transfer finished: large.bin from The first machine to The second machine",
    });
    expect(self.events).toContain("node-transfers-changed");
  });

  test("one that ends in time answers with its receipt and wakes nobody", async () => {
    world = await TransferNodes.of(SELF, A);
    await Bun.write(world.node(SELF).path("a.txt"), "a");
    const receipt = await world.transfer.transfer(
      input(SELF, A, ["a.txt"], { background: { waitMs: 5_000, notify } }),
    );
    expect(receipt.status).toBe("completed");
    expect(receipt.files).toHaveLength(1);
    // Stopping waits for any message still on its way.
    await world.node(SELF).transfers.dispose();
    expect(world.node(SELF).mail).toEqual([]);
  });

  test("a caller's own transfer is not listed", async () => {
    world = await TransferNodes.of(SELF, A);
    await Bun.write(world.node(SELF).path("a.txt"), "a");
    await world.transfer.transfer(input(SELF, A, ["a.txt"]));
    expect(await world.node(SELF).transfers.list()).toEqual([]);
  });
});

describe.skipIf(process.platform !== "linux" || !Bun.which("node"))("containers", () => {
  const box = (change: Record<string, unknown> = {}) => ({
    id: "box",
    name: "Box",
    projectId: "p1",
    environmentType: "containerized",
    status: "running",
    containerId: "container-1",
    ...change,
  });
  const boxed = (nodeId: string) => ({ nodeId, scope: { environmentId: "box" } });

  test("two containers on two leaves exchange files directly between their machines", async () => {
    world = await TransferNodes.of(SELF, A, B);
    for (const id of [A, B]) world.node(id).environments.set("box", box());
    const data = randomBytes(5 * MIB);
    await Bun.write(`${world.node(A).workspace}/results/data.bin`, data);
    const receipt = await world.transfer.transfer({
      ...input(A, B, ["results"]),
      from: boxed(A),
      to: boxed(B),
    });
    expect(receipt.error).toBeUndefined();
    expect(receipt.route).toBe("Direct");
    const arrived = await readFile(`${world.node(B).workspace}/results/data.bin`);
    expect(arrived.equals(data)).toBe(true);
  });

  test("a stopped one is not started; the answer says to start it", async () => {
    world = await TransferNodes.of(SELF, A);
    await Bun.write(world.node(SELF).path("a.txt"), "a");
    world.node(A).environments.set("box", box({ status: "stopped" }));
    const receipt = await world.transfer.transfer({
      ...input(SELF, A, ["a.txt"], { background: { waitMs: 5_000 } }),
      to: boxed(A),
    });
    expect(receipt.error).toEqual({
      code: "environment-stopped",
      message: "Start the environment Box to transfer its files.",
    });
  });

  test("one that stops part-way is waited for; a deleted one ends the transfer", async () => {
    world = await TransferNodes.of(SELF, A);
    const self = world.node(SELF);
    await Bun.write(self.path("large.bin"), "");
    await truncate(self.path("large.bin"), 200 * MIB);
    const release = world.node(A).blocks.holdAfter(4);
    world.node(A).environments.set("box", box());
    const { transferId } = await world.transfer.transfer({
      ...input(SELF, A, ["large.bin"], { background: { waitMs: 50 } }),
      to: boxed(A),
    });
    const view = async () => (await self.transfers.list(transferId))[0]!;
    while ((await view()).bytesDone === 0) await Bun.sleep(20);
    world.node(A).environments.set("box", box({ status: "stopped" }));
    // The helper goes with the container.
    await world.node(A).stopContainers();
    release();
    // It first says that the container went away, and what to do from the next try on.
    while (!(await view()).message?.startsWith("Start")) await Bun.sleep(50);
    expect(await view()).toMatchObject({
      status: "waiting",
      message: "Start the environment Box to transfer its files.",
    });

    world.node(A).environments.delete("box");
    const ended = await self.transfers.wait(transferId);
    expect(ended).toMatchObject({
      status: "failed",
      failure: { code: "environment-deleted", message: "The environment was deleted." },
    });
  });
});

describe("a node without the engine", () => {
  test("small files still arrive the older way, through the command node", async () => {
    world = await TransferNodes.of(SELF, A);
    world.node(A).older = true;
    await Bun.write(world.node(SELF).path("a.txt"), "a");
    const receipt = await world.transfer.transfer(input(SELF, A, ["a.txt"]));
    expect(receipt.status).toBe("completed");
    expect(world.node(A).received).toContain("write_node_files");
    expect(await readFile(world.node(A).path("a.txt"), "utf8")).toBe("a");
  });

  test("a larger file or a folder is refused with the machine to update", async () => {
    world = await TransferNodes.of(SELF, A);
    world.node(A).older = true;
    await Bun.write(world.node(SELF).path("large.bin"), "");
    await truncate(world.node(SELF).path("large.bin"), 65 * MIB);
    await mkdir(world.node(SELF).path("folder"), { recursive: true });
    const large = await world.transfer.transfer(input(SELF, A, ["large.bin"]));
    expect(large.error?.message).toBe(
      "The file is larger than 64 MiB. Update Orkestrator on The first machine to transfer files of any size.",
    );
    const folder = await world.transfer.transfer(input(SELF, A, ["folder"]));
    expect(folder.error?.message).toEndWith(
      "Update Orkestrator on The first machine to transfer whole folders.",
    );
  });
});
