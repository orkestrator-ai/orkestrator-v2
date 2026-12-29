import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { MIB, noise, withMethods } from "./engine-test-support.js";
import { transient } from "./errors.js";
import { FolderDestination, FolderSource } from "./folder-files.js";
import { stopHashing } from "./hashing.js";
import { KEEP_UNFINISHED_MS } from "./limits.js";
import { SpaceBook } from "./space.js";
import { TransferEnds } from "./transfer-ends.js";

/** What a machine keeps of unfinished transfers, and for how long. */

let root: string;
let ends: TransferEnds;
let now = 1_000;
/** The container with the destination does not run. */
let stopped = false;

const folder = (name: string) => path.join(root, name);

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "transfer-ends-"));
  for (const name of ["from", "to"]) mkdirSync(folder(name));
  now = 1_000;
  stopped = false;
  ends = new TransferEnds({
    dataDir: folder("data"),
    installationId: () => "here",
    sourceFiles: async () => new FolderSource({ root: async () => folder("from") }),
    destinationFiles: async () => {
      if (stopped)
        throw transient("environment-stopped", "Start the environment to transfer its files.");
      const files = new FolderDestination({ root: async () => folder("to") });
      return withMethods(files, {
        write: async (name, offset, data) => {
          if (offset > 0) throw transient("lost", "gone");
          await files.write(name, offset, data);
        },
      });
    },
    now: () => now,
    space: new SpaceBook({ reserve: 0 }),
  });
});
afterEach(async () => {
  await ends.dispose();
  rmSync(root, { recursive: true, force: true });
});
afterAll(stopHashing);

/** A transfer of which one block arrived. */
async function unfinished(): Promise<string> {
  const transferId = randomUUID();
  writeFileSync(path.join(folder("from"), "a"), noise(5 * MIB));
  const common = { transferId, controllerId: null, scope: {} };
  const { listing } = await ends.open({ ...common, role: "source", paths: ["a"] });
  await ends.open({ ...common, role: "destination" });
  const { files } = await ends.files(transferId, -1);
  await ends.addFiles(transferId, listing, files);
  await ends.seal(transferId);
  await ends.run(transferId, { source: null, destination: null });
  const deadline = Date.now() + 15_000;
  for (;;) {
    const { progress } = await ends.status(transferId, "destination");
    if ((progress?.bytesOpen ?? 0) > 0) return transferId;
    if (Date.now() > deadline) throw new Error("No block arrived.");
    await Bun.sleep(10);
  }
}

const left = () => readdirSync(folder("to"));

describe("clean-up of a container that does not run", () => {
  test("waits for it when a kept transfer has expired", async () => {
    const id = await unfinished();
    await ends.close(id, "destination", true);
    expect(left()).toHaveLength(1);
    now += KEEP_UNFINISHED_MS + 1;
    stopped = true;
    expect(await ends.sweep()).toBe(0);
    expect(left()).toHaveLength(1);
    stopped = false;
    expect(await ends.sweep()).toBe(1);
    expect(left()).toEqual([]);
    expect(await ends.sweep()).toBe(0);
  });

  test("is made up for by the next sweep when the transfer just ended", async () => {
    const id = await unfinished();
    await ends.close(id, "destination", true);
    stopped = true;
    await ends.close(id, "destination", false);
    expect(left()).toHaveLength(1);
    expect(await ends.sweep()).toBe(0);
    stopped = false;
    // It is not kept for a week: nobody can continue it.
    expect(await ends.sweep()).toBe(1);
    expect(left()).toEqual([]);
  });
});

test("both ends of one transfer opened at once share what is kept for it here", async () => {
  const transferId = randomUUID();
  writeFileSync(path.join(folder("from"), "a"), "a");
  const common = { transferId, controllerId: null, scope: {} };
  const [source, destination] = await Promise.all([
    ends.open({ ...common, role: "source", paths: ["a"] }),
    ends.open({ ...common, role: "destination" }),
  ]);
  expect(source.publicKey).toBe(destination.publicKey);
  expect((await ends.status(transferId, "source")).open).toBe(true);
  expect((await ends.status(transferId, "destination")).open).toBe(true);
});
