import { afterEach, expect, spyOn, test } from "bun:test";
import { promises as fs } from "node:fs";
import path from "node:path";
import { formatPublicNamespace } from "@orkestrator/protocol/public-api";
import { listReceipts, widths } from "../scripts/benchmark-receipts.js";
import { LocalReceiptStore, type LocalReceipt } from "../src/client/receipts.js";
import { createSandbox, type ClientSandbox } from "./support/client-harness.js";

let box: ClientSandbox;
afterEach(async () => {
  await box.cleanup();
});

function receipt(installationId: string, index: number): LocalReceipt {
  const base = 1_790_000_000_000;
  return {
    version: 1,
    installationId,
    connection: "local",
    action: "project.add",
    requestId: `request-${index}`,
    namespace: formatPublicNamespace(base, "0a1b2c3d"),
    intentDigest: "digest",
    createdAt: new Date(base).toISOString(),
    updatedAt: new Date(base + Math.floor(index / 4) * 1000).toISOString(),
  };
}

test("run receipts applies one limit after sorting validated contents across installations, read only", async () => {
  box = await createSandbox();
  const root = path.join(box.configDir, "receipts");
  const records = new Map<string, LocalReceipt>();
  for (const installation of ["a", "b"]) {
    const dir = path.join(root, installation);
    await fs.mkdir(dir, { recursive: true });
    for (let i = installation === "a" ? 0 : 1; i < 52; i += 2) {
      const file = path.join(dir, `${i}.json`);
      const item = receipt(installation, i);
      records.set(file, item);
      await fs.writeFile(file, JSON.stringify(item));
      // The newest receipts have the oldest files.
      await fs.utimes(file, 1_700_000_000 - i, 1_700_000_000 - i);
    }
  }
  // Ties follow the filesystem's actual enumeration, including at the default cutoff.
  const expected: LocalReceipt[] = [];
  for (const installation of await fs.readdir(root)) {
    const dir = path.join(root, installation);
    for (const name of await fs.readdir(dir)) expected.push(records.get(path.join(dir, name))!);
  }
  expected.sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));

  const observers = [
    spyOn(fs, "writeFile"),
    spyOn(fs, "rename"),
    spyOn(fs, "rm"),
    spyOn(fs, "mkdir"),
    spyOn(LocalReceiptStore.prototype, "save"),
    spyOn(LocalReceiptStore.prototype, "update"),
    spyOn(globalThis, "fetch").mockRejectedValue(new Error("unexpected network request")),
  ];
  try {
    for (const limit of [undefined, 1, 51, 1000]) {
      const options = limit === undefined ? [] : ["--limit", String(limit)];
      const result = await box.run(["--json", "run", "receipts", ...options]);
      expect(result.code).toBe(0);
      const items = JSON.parse(result.out).result.items;
      expect(items).toEqual(expected.slice(0, limit ?? 50));
      for (const width of widths) expect(await listReceipts(root, width, limit)).toEqual(items);
    }
    for (const observer of observers) expect(observer).not.toHaveBeenCalled();
  } finally {
    for (const observer of observers) observer.mockRestore();
  }
});

test("pooled reads preserve tied order when the first read finishes last", async () => {
  box = await createSandbox();
  const dir = path.join(box.root, "a");
  await fs.mkdir(dir);
  for (const i of [0, 1])
    await fs.writeFile(path.join(dir, `${i}.json`), JSON.stringify(receipt("a", i)));
  const serial = await listReceipts(box.root, 1);
  expect(serial).toHaveLength(2);
  // lstat can also complete out of order. Hold the first enumerated file specifically.
  const firstFile = path.join(dir, (await fs.readdir(dir))[0]);
  const read = fs.readFile;
  for (const width of widths.slice(1)) {
    const second = Promise.withResolvers<void>();
    const delayed = spyOn(fs, "readFile").mockImplementation((async (
      ...args: Parameters<typeof read>
    ) => {
      const first = args[0] === firstFile;
      if (first) await second.promise;
      const contents = await read(...args);
      if (!first) second.resolve();
      return contents;
    }) as typeof read);
    try {
      expect(await listReceipts(box.root, width)).toEqual(serial);
    } finally {
      delayed.mockRestore();
    }
  }
});

test("all scans skip failed reads and invalid files and enforce the size and file type checks before reading", async () => {
  box = await createSandbox();
  const root = path.join(box.root, "receipts");
  const dir = path.join(root, "a");
  for (const width of widths) expect(await listReceipts(root, width)).toEqual([]);
  await fs.mkdir(dir, { recursive: true });
  const valid = receipt("a", 1);
  const text = JSON.stringify(valid);
  await fs.writeFile(path.join(dir, "at-cap.json"), text.padEnd(8192));
  await fs.writeFile(path.join(dir, "oversized.json"), text.padEnd(8193));
  await fs.writeFile(path.join(dir, "malformed.json"), "{");
  await fs.writeFile(
    path.join(dir, "invalid.json"),
    JSON.stringify({ ...valid, namespace: "bad" }),
  );
  await fs.writeFile(path.join(dir, "ignored.tmp"), text);
  await fs.mkdir(path.join(dir, "directory.json"));
  await fs.symlink("at-cap.json", path.join(dir, "link.json"));
  for (const code of ["EACCES", "ENOENT"]) await fs.writeFile(path.join(dir, code + ".json"), text);

  // Fail after lstat, independent of OS permissions or timing of a concurrent removal.
  const read = fs.readFile;
  const injected = spyOn(fs, "readFile").mockImplementation((async (
    ...args: Parameters<typeof read>
  ) => {
    const code = path.basename(String(args[0]), ".json");
    if (code === "EACCES" || code === "ENOENT") throw Object.assign(new Error(code), { code });
    return read(...args);
  }) as typeof read);
  try {
    for (const width of widths) {
      injected.mockClear();
      expect(await listReceipts(root, width)).toEqual([valid]);
      expect(injected.mock.calls.map(([file]) => path.basename(String(file))).sort()).toEqual([
        "EACCES.json",
        "ENOENT.json",
        "at-cap.json",
        "invalid.json",
        "malformed.json",
      ]);
    }
  } finally {
    injected.mockRestore();
  }
});
