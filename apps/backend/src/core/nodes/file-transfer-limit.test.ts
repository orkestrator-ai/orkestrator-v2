import { afterEach, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { StorageService } from "../storage/service.js";
import { followFileTransferLimit } from "./file-transfer-limit.js";
import { waitUntil } from "./node-network-test-support.js";

let cleanup: (() => Promise<void>) | undefined;
afterEach(async () => {
  await cleanup?.();
  cleanup = undefined;
});

test("the setting applies at start and on every change, and is refused outside its range", async () => {
  const dataDir = await mkdtemp(path.join(tmpdir(), "ork-transfer-limit-"));
  const storage = new StorageService(dataDir);
  await storage.init();
  await storage.patchGlobalConfig({ fileTransferLimitMbps: 80 });
  const applied: number[] = [];
  const stop = followFileTransferLimit(storage, (rate) => applied.push(rate));
  cleanup = async () => {
    stop();
    await rm(dataDir, { recursive: true, force: true });
  };
  await waitUntil(() => applied.at(-1) === 10_000_000, "the stored limit");

  await expect(storage.patchGlobalConfig({ fileTransferLimitMbps: 0 })).rejects.toThrow(
    "fileTransferLimitMbps must be an integer between 1 and 100000.",
  );
  await storage.patchGlobalConfig({}, { unset: ["fileTransferLimitMbps"] });
  await waitUntil(() => applied.at(-1) === 0, "no limit");

  stop();
  const before = applied.length;
  const later: number[] = [];
  const stopLater = followFileTransferLimit(storage, (rate) => later.push(rate));
  await storage.patchGlobalConfig({ fileTransferLimitMbps: 8 });
  await waitUntil(() => later.at(-1) === 1_000_000, "the change to reach a follower");
  stopLater();
  expect(applied).toHaveLength(before);
});
