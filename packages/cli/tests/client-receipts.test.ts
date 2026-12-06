import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { formatPublicNamespace, type PublicReceipt } from "@orkestrator/protocol/public-api";
import {
  LOCAL_RECEIPTS_PRUNED_TO,
  LocalReceiptStore,
  MAX_LOCAL_RECEIPTS_PER_INSTALLATION,
  type LocalReceipt,
} from "../src/client/receipts.js";

// Plan item 2003 (D-13): pruning runs on `save` only, removes the oldest
// receipts down to a lower mark, and never the receipt being written.

const INSTALLATION = "installation-1";
const NAMESPACE = formatPublicNamespace(1_790_000_000_000, "0a1b2c3d");
const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await fs.rm(root, { recursive: true, force: true });
});

async function store(): Promise<{ receipts: LocalReceiptStore; directory: string }> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "ork-receipts-"));
  roots.push(root);
  return { receipts: new LocalReceiptStore(root), directory: path.join(root, INSTALLATION) };
}

function receipt(requestId: string): LocalReceipt {
  return {
    version: 1,
    installationId: INSTALLATION,
    connection: "local",
    action: "project.add",
    requestId,
    namespace: NAMESPACE,
    intentDigest: "digest",
    createdAt: "2026-12-06T00:00:00.000Z",
    updatedAt: "2026-12-06T00:00:00.000Z",
  };
}

/** `count` receipts nobody saved through the store, the oldest first, each a second apart. */
async function fill(directory: string, count: number, base = 1_700_000_000): Promise<string[]> {
  await fs.mkdir(directory, { recursive: true });
  const files: string[] = [];
  for (let index = 0; index < count; index += 1) {
    const file = path.join(directory, `filler-${String(index).padStart(4, "0")}.json`);
    await fs.writeFile(file, "{}\n");
    await fs.utimes(file, base + index, base + index);
    files.push(file);
  }
  return files;
}

async function receiptFiles(directory: string): Promise<string[]> {
  return (await fs.readdir(directory)).filter((name) => name.endsWith(".json")).sort();
}

const successfulReceipt = {
  namespace: NAMESPACE,
  operationId: "operation-1",
  state: "succeeded",
  resources: {},
} as unknown as PublicReceipt;

describe("local receipt pruning", () => {
  test("a save over the cap removes the oldest down to the lower mark and keeps the newest", async () => {
    const { receipts, directory } = await store();
    const fillers = await fill(directory, MAX_LOCAL_RECEIPTS_PER_INSTALLATION);

    await receipts.save(receipt("request-new"));

    const remaining = await receiptFiles(directory);
    expect(remaining).toHaveLength(LOCAL_RECEIPTS_PRUNED_TO);
    // The newest fillers and the new receipt remain; the oldest went.
    const keptFillers = fillers.slice(-(LOCAL_RECEIPTS_PRUNED_TO - 1)).map((f) => path.basename(f));
    expect(remaining.filter((name) => name.startsWith("filler-"))).toEqual(keptFillers);
    expect(await receipts.find(INSTALLATION, "project.add", "request-new")).not.toBeNull();
  });

  test("a save at the cap does not prune", async () => {
    const { receipts, directory } = await store();
    await fill(directory, MAX_LOCAL_RECEIPTS_PER_INSTALLATION - 1);
    await receipts.save(receipt("request-new"));
    expect(await receiptFiles(directory)).toHaveLength(MAX_LOCAL_RECEIPTS_PER_INSTALLATION);
  });

  test("the receipt being saved is never pruned, even when every other file is newer", async () => {
    const { receipts, directory } = await store();
    // Fillers dated in 2100: by modification time the new receipt is the oldest.
    await fill(directory, MAX_LOCAL_RECEIPTS_PER_INSTALLATION, 4_102_444_800);
    await receipts.save(receipt("request-oldest"));
    expect(await receiptFiles(directory)).toHaveLength(LOCAL_RECEIPTS_PRUNED_TO);
    expect(await receipts.find(INSTALLATION, "project.add", "request-oldest")).not.toBeNull();
  });

  test("update rewrites a receipt without pruning, and the next save keeps it", async () => {
    const { receipts, directory } = await store();
    const original = receipt("request-updated");
    await receipts.save(original);
    // Make it the oldest receipt, in a directory already over the cap.
    for (const name of await receiptFiles(directory)) {
      await fs.utimes(path.join(directory, name), 1_600_000_000, 1_600_000_000);
    }
    await fill(directory, MAX_LOCAL_RECEIPTS_PER_INSTALLATION);
    const before = (await receiptFiles(directory)).length;

    const remote = successfulReceipt;
    await receipts.update(original, remote);

    expect(await receiptFiles(directory)).toHaveLength(before);
    expect(await receipts.find(INSTALLATION, "project.add", "request-updated")).toMatchObject({
      operationId: "operation-1",
    });

    // The rewrite made it the newest, so the next save's pruning keeps it.
    await receipts.save(receipt("request-next"));
    expect(await receiptFiles(directory)).toHaveLength(LOCAL_RECEIPTS_PRUNED_TO);
    expect(await receipts.find(INSTALLATION, "project.add", "request-updated")).not.toBeNull();
  });

  test("a second store waits to refresh a receipt while a prune is about to remove it", async () => {
    const { receipts, directory } = await store();
    const original = receipt("request-concurrent");
    await receipts.save(original);
    const [name] = await receiptFiles(directory);
    const candidate = path.join(directory, name!);
    // Put the receipt just inside the oldest batch, so the scan has selected it.
    await fs.utimes(candidate, 1_700_000_099.5, 1_700_000_099.5);
    await fill(directory, MAX_LOCAL_RECEIPTS_PER_INSTALLATION - 1);

    const reachedRemoval = Promise.withResolvers<void>();
    const allowRemoval = Promise.withResolvers<void>();
    const removeFile = fs.rm;
    const remove = spyOn(fs, "rm").mockImplementation(async (file, options) => {
      if (file === candidate) {
        reachedRemoval.resolve();
        await allowRemoval.promise;
      }
      await removeFile(file, options);
    });

    const saving = receipts.save(receipt("request-trigger"));
    let refreshing: Promise<void> | undefined;
    try {
      await Promise.race([
        reachedRemoval.promise,
        saving.then(() => {
          throw new Error("Prune never selected the receipt");
        }),
      ]);
      const secondStore = new LocalReceiptStore(path.dirname(directory));
      refreshing = secondStore.update(original, successfulReceipt);
      // Give the independent store a chance to complete the write while the
      // first store is holding the candidate's unlink.
      const completedWhilePruning = await Promise.race([
        refreshing.then(() => true),
        Bun.sleep(60).then(() => false),
      ]);
      expect(completedWhilePruning).toBe(false);
    } finally {
      allowRemoval.resolve();
      await Promise.all([saving, refreshing]);
      remove.mockRestore();
    }
    expect(await receipts.find(INSTALLATION, "project.add", original.requestId)).toMatchObject({
      operationId: "operation-1",
    });
  });
});
