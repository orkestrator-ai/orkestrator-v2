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

/** Writes `count` receipts that all share one update time, so only enumeration order breaks ties. */
async function seedTied(dir: string, count: number) {
  await fs.mkdir(dir, { recursive: true });
  const updatedAt = receipt("a", 0).updatedAt;
  for (let i = 0; i < count; i++)
    await fs.writeFile(
      path.join(dir, `${i}.json`),
      JSON.stringify({ ...receipt("a", i), updatedAt }),
    );
}

test("pooled reads preserve tied order when the first and first reused reads finish last", async () => {
  box = await createSandbox();
  const dir = path.join(box.root, "a");
  // One more file than the widest pool, so every width reuses at least one worker.
  const count = Math.max(...widths) + 1;
  await seedTied(dir, count);
  const serial = await listReceipts(box.root, 1);
  expect(serial).toHaveLength(count);
  // lstat can also complete out of order, so hold files by enumeration position.
  const files = (await fs.readdir(dir)).map((name) => path.join(dir, name));
  const read = fs.readFile;
  for (const width of widths.slice(1)) {
    // Index `width` is the first claim made by a reused worker. Holding it as well
    // as the first file needs two more free workers to finish the rest.
    const held = width >= 4 ? [files[width], files[0]] : [files[0]];
    const gates = new Map(held.map((file) => [file, Promise.withResolvers<void>()]));
    let completed = 0;
    const delayed = spyOn(fs, "readFile").mockImplementation((async (
      ...args: Parameters<typeof read>
    ) => {
      const file = String(args[0]);
      const gate = gates.get(file);
      if (gate) await gate.promise;
      const contents = await read(...args);
      // Every other file completes first, then the held files in `held` order.
      const following = gate ? held[held.indexOf(file) + 1] : undefined;
      if (following) gates.get(following)!.resolve();
      if (!gate && ++completed === count - held.length) gates.get(held[0])!.resolve();
      return contents;
    }) as typeof read);
    try {
      expect(await listReceipts(box.root, width)).toEqual(serial);
      expect(delayed).toHaveBeenCalledTimes(count);
    } finally {
      delayed.mockRestore();
    }
  }
});

test("every width keeps at most its bound of files in flight", async () => {
  box = await createSandbox();
  const dir = path.join(box.root, "a");
  const count = 20;
  await seedTied(dir, count);
  const lstat = fs.lstat;
  const read = fs.readFile;
  let claimed = 0;
  let claimedPeak = 0;
  let reading = 0;
  let readingPeak = 0;
  // A file is in flight from its metadata check until its content read settles. Every
  // worker that starts reaches lstat before anything resolves, so an unbounded scan
  // would show all files in flight at once.
  const metadata = spyOn(fs, "lstat").mockImplementation((async (
    ...args: Parameters<typeof lstat>
  ) => {
    claimedPeak = Math.max(claimedPeak, ++claimed);
    return lstat(...args);
  }) as typeof lstat);
  const content = spyOn(fs, "readFile").mockImplementation((async (
    ...args: Parameters<typeof read>
  ) => {
    readingPeak = Math.max(readingPeak, ++reading);
    try {
      return await read(...args);
    } finally {
      reading--;
      claimed--;
    }
  }) as typeof read);
  try {
    for (const width of widths) {
      claimedPeak = 0;
      readingPeak = 0;
      expect(await listReceipts(box.root, width)).toHaveLength(count);
      expect(claimed).toBe(0);
      expect(claimedPeak).toBe(Math.min(width, count));
      expect(readingPeak).toBeGreaterThan(0);
      expect(readingPeak).toBeLessThanOrEqual(width);
    }
  } finally {
    metadata.mockRestore();
    content.mockRestore();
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
  for (const code of ["EACCES", "ENOENT"]) {
    await fs.writeFile(path.join(dir, code + ".json"), text);
    await fs.writeFile(path.join(dir, `lstat-${code}.json`), text);
  }

  // Fail in lstat or after it, independent of OS permissions or timing of a concurrent removal.
  const lstat = fs.lstat;
  const metadata = spyOn(fs, "lstat").mockImplementation((async (
    ...args: Parameters<typeof lstat>
  ) => {
    const name = path.basename(String(args[0]), ".json");
    if (name.startsWith("lstat-")) {
      const code = name.slice("lstat-".length);
      throw Object.assign(new Error(code), { code });
    }
    return lstat(...args);
  }) as typeof lstat);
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
      metadata.mockClear();
      expect(await listReceipts(root, width)).toEqual([valid]);
      const checked = metadata.mock.calls.map(([file]) => path.basename(String(file)));
      expect(checked).toContain("lstat-EACCES.json");
      expect(checked).toContain("lstat-ENOENT.json");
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
    metadata.mockRestore();
  }
});
