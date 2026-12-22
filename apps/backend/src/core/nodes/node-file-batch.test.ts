import { afterEach, describe, expect, test } from "bun:test";
import { createHash, randomBytes } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, rm, symlink } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { unknownBackendCommandMessage } from "@orkestrator/protocol/unknown-command";

import { createCommandRegistry } from "../commands/registry.js";
import {
  NODE_FILE_BATCH_BYTES,
  NODE_FILE_BATCH_FILES,
  readNodeFileBatch,
  checkNodeFileBatch,
  writeNodeFileBatch,
} from "./node-file-batch.js";
import { MAX_TRANSFER_BYTES, NodeFileTransfer, type TransferInput } from "./node-file-transfer.js";
import { NODE_FILE_CHUNK_BYTES, NodeFiles } from "./node-files.js";

const registry = createCommandRegistry();
const SCOPE = { projectId: "p1" };
const sha = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
const base64 = (value: string | Buffer) => Buffer.from(value).toString("base64");

const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

type Hook = (command: string, args: Record<string, unknown>) => void | Promise<void>;

/** A node with one project, its commands run through the real registry and counted. */
async function node(files: Record<string, string | Buffer> = {}, options: { old?: boolean } = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), "ork-node-batch-"));
  dirs.push(root);
  const checkout = path.join(root, "checkout");
  await mkdir(checkout, { recursive: true });
  for (const [file, content] of Object.entries(files))
    await Bun.write(path.join(checkout, file), content);
  const nodeFiles = new NodeFiles({
    getDataDir: () => path.join(root, "data"),
    getProject: async (id: string) => (id === "p1" ? { id, localPath: checkout } : null),
    getEnvironment: async () => null,
  } as never);
  const context = { nodeCoordination: { files: nodeFiles } } as Parameters<
    NonNullable<ReturnType<typeof registry.get>>
  >[1];
  const calls: string[] = [];
  const hooks: { before?: Hook; after?: Hook } = {};
  const invoke = async <T>(command: string, args: Record<string, unknown>): Promise<T> => {
    calls.push(command);
    if (options.old && command.endsWith("_node_files"))
      throw new Error(unknownBackendCommandMessage(command));
    await hooks.before?.(command, args);
    const result = (await registry.get(command)!(args, context)) as T;
    await hooks.after?.(command, args);
    return result;
  };
  return { checkout, files: nodeFiles, calls, hooks, invoke };
}

type TestNode = Awaited<ReturnType<typeof node>>;

function copy(a: TestNode, b: TestNode, files: string[], input: Partial<TransferInput> = {}) {
  return new NodeFileTransfer({
    invokerFor: (nodeId) => (nodeId === "a" ? a.invoke : b.invoke),
  }).transfer({
    from: { nodeId: "a", scope: SCOPE },
    to: { nodeId: "b", scope: SCOPE },
    files,
    overwrite: false,
    actor: "test",
    ...input,
  });
}

const read = (target: TestNode, file: string) => readFile(path.join(target.checkout, file));

async function leftovers(target: TestNode): Promise<string[]> {
  const entries = await readdir(target.checkout, { recursive: true });
  return entries.filter((entry) => entry.includes(".orkestrator-upload-"));
}

/** `count` small files, in nested new directories, one of them empty. */
function small(count: number): Record<string, string> {
  return Object.fromEntries(
    Array.from({ length: count }, (_, index) => [
      `src/dir-${index % 7}/file-${index}.txt`,
      index === 3 ? "" : `content ${index}`,
    ]),
  );
}

describe("a transfer of many small files", () => {
  test("goes in a few calls, in order, every file verified and listed", async () => {
    const source = small(NODE_FILE_BATCH_FILES + 50);
    const a = await node(source);
    const b = await node();
    const seen: string[] = [];
    const paths = Object.keys(source);
    const receipt = await copy(a, b, paths, {
      toDirectory: "copied/",
      onFile: (file) => seen.push(file.path),
    });
    expect(receipt.error).toBeUndefined();
    expect(receipt.status).toBe("completed");
    expect(a.calls).toEqual(["read_node_files", "read_node_files"]);
    expect(b.calls).toEqual(["write_node_files", "write_node_files"]);
    expect(seen).toEqual(paths);
    expect(receipt.files).toEqual(
      paths.map((file) => ({
        path: file,
        destination: `copied/${file}`,
        bytes: Buffer.byteLength(source[file]!),
        sha256: sha(source[file]!),
      })),
    );
    for (const file of paths)
      expect((await read(b, `copied/${file}`)).toString()).toBe(source[file]!);
    expect(await leftovers(b)).toEqual([]);
  });

  test("splits at the byte bound and copies a larger file in chunks between batches", async () => {
    const half = Math.ceil(NODE_FILE_BATCH_BYTES * 0.6);
    const source = {
      "one.bin": randomBytes(half),
      "two.bin": randomBytes(half),
      "large.bin": randomBytes(NODE_FILE_CHUNK_BYTES * 2 + 5),
      "last.txt": "last",
    };
    const a = await node(source);
    const b = await node();
    const receipt = await copy(a, b, Object.keys(source));
    expect(receipt.status).toBe("completed");
    expect(receipt.files.map((file) => file.path)).toEqual(Object.keys(source));
    for (const [file, content] of Object.entries(source))
      expect((await read(b, file)).equals(Buffer.from(content))).toBe(true);
    expect(b.calls).toEqual([
      "write_node_files",
      "write_node_files",
      "begin_node_file_write",
      "append_node_file_write",
      "append_node_file_write",
      "append_node_file_write",
      "commit_node_file_write",
      "write_node_files",
    ]);
  });

  test("skips files already there when asked, and otherwise stops at the first one", async () => {
    const source = { "a.txt": "new a", "b.txt": "new b", "c.txt": "new c" };
    const a = await node(source);
    const b = await node({ "b.txt": "old b" });
    const refused = await copy(a, b, Object.keys(source));
    expect(refused.status).toBe("failed");
    expect(refused.error).toEqual({ code: "exists", message: "b.txt already exists there." });
    expect(refused.files.map((file) => file.path)).toEqual(["a.txt"]);
    expect(await readdir(b.checkout)).toEqual(expect.arrayContaining(["a.txt", "b.txt"]));
    expect(await readdir(b.checkout)).not.toContain("c.txt");

    const skipped = await copy(a, b, Object.keys(source), { skipExisting: true });
    expect(skipped.status).toBe("completed");
    expect(skipped.skipped).toEqual(["a.txt", "b.txt"]);
    expect(skipped.files.map((file) => file.path)).toEqual(["c.txt"]);
    expect((await read(b, "b.txt")).toString()).toBe("old b");

    const replaced = await copy(a, b, Object.keys(source), { overwrite: true });
    expect(replaced.files).toHaveLength(3);
    expect((await read(b, "b.txt")).toString()).toBe("new b");
  });

  test("copies the files before a missing or changed one, then says which it was", async () => {
    const a = await node({ "a.txt": "a", "b.txt": "b" });
    const b = await node();
    const missing = await copy(a, b, ["a.txt", "gone.txt", "b.txt"]);
    expect(missing.error).toEqual({
      code: "not-found",
      message: "gone.txt does not exist at the source.",
    });
    expect(missing.files.map((file) => file.path)).toEqual(["a.txt"]);

    const changed = await copy(a, b, ["a.txt", "b.txt"], {
      overwrite: true,
      expectedSourceSha256: { "a.txt": sha("a"), "b.txt": sha("what was compared") },
    });
    expect(changed.error).toEqual({
      code: "changed",
      message: "b.txt changed there since it was compared.",
    });
    expect(changed.files.map((file) => file.path)).toEqual(["a.txt"]);
  });

  test("a lost answer to a batch write is an unknown commit, never a retry", async () => {
    const a = await node({ "a.txt": "a" });
    const b = await node();
    b.hooks.after = () => {
      throw Object.assign(new Error("lost"), { code: "outcome-unknown" });
    };
    const receipt = await copy(a, b, ["a.txt"]);
    expect(receipt.error?.code).toBe("commit-outcome-unknown");
    expect(receipt.files).toEqual([]);
    expect(b.calls).toEqual(["write_node_files"]);
  });

  test("a failed write leaves the read ahead of it unawaited without an unhandled rejection", async () => {
    const source = small(NODE_FILE_BATCH_FILES * 2);
    const a = await node(source);
    const b = await node();
    let reads = 0;
    a.hooks.before = (command) => {
      if (command === "read_node_files" && (reads += 1) === 2) throw new Error("source lost");
    };
    b.hooks.before = async () => {
      // The second read has failed by now, and nothing will ever await it.
      await Bun.sleep(5);
      throw new Error("destination lost");
    };
    const receipt = await copy(a, b, Object.keys(source));
    expect(receipt.error?.message).toBe("destination lost");
    expect(reads).toBe(2);
  });
});

describe("skipping files already there", () => {
  test("a second copy sends no content and lists every file as skipped", async () => {
    const source = { ...small(NODE_FILE_BATCH_FILES + 20), "large.bin": randomBytes(5_000_000) };
    const paths = Object.keys(source);
    const a = await node(source);
    const b = await node();
    const first = await copy(a, b, paths, { skipExisting: true, toDirectory: "in" });
    expect(first.files.map((file) => file.path)).toEqual(paths);
    expect(first.skipped).toBeUndefined();

    a.calls.length = b.calls.length = 0;
    const seen: Array<{ path: string; bytes: number; skipped: boolean }> = [];
    const second = await copy(a, b, paths, {
      skipExisting: true,
      toDirectory: "in",
      onFile: (file) => seen.push(file),
    });
    expect(second.status).toBe("completed");
    expect(second.skipped).toEqual(paths);
    expect(second.files).toEqual([]);
    expect(second.bytes).toBe(0);
    expect(a.calls).toEqual([]);
    expect(b.calls).toEqual(["check_node_files", "check_node_files"]);
    expect(seen).toEqual(
      Object.entries(source).map(([file, content]) => ({
        path: file,
        bytes: Buffer.byteLength(content),
        skipped: true,
      })),
    );
  });

  test("only the missing files are read and sent, in the order asked", async () => {
    const source = small(30);
    const paths = Object.keys(source);
    const there = paths.filter((_, index) => index % 3 === 0);
    const missing = paths.filter((_, index) => index % 3 !== 0);
    const a = await node(source);
    const b = await node(Object.fromEntries(there.map((file) => [file, "mine"])));
    const asked: unknown[] = [];
    a.hooks.before = (_command, args) => void asked.push(args.paths);
    b.hooks.before = (command, args) => {
      if (command === "write_node_files")
        asked.push((args.files as Array<{ path: string }>).map((file) => file.path));
    };
    const seen: string[] = [];
    const receipt = await copy(a, b, paths, {
      skipExisting: true,
      onFile: (file) => seen.push(file.path),
    });
    expect(receipt.status).toBe("completed");
    expect(receipt.skipped).toEqual(there);
    expect(receipt.files.map((file) => file.path)).toEqual(missing);
    expect(seen).toEqual(paths);
    expect(asked).toEqual([missing, missing]);
    expect((await read(b, there[0]!)).toString()).toBe("mine");
  });

  test("nothing is looked up when files are replaced or the source has to be checked", async () => {
    const a = await node({ "a.txt": "a" });
    const b = await node({ "a.txt": "old" });
    await copy(a, b, ["a.txt"], { overwrite: true, skipExisting: true });
    const changed = await copy(a, b, ["a.txt"], {
      skipExisting: true,
      expectedSourceSha256: { "a.txt": sha("what was compared") },
    });
    expect(changed.error?.code).toBe("changed");
    expect(b.calls).toEqual(["write_node_files"]);
  });

  test.each([
    ["source", true, false],
    ["destination", false, true],
  ])("an older %s still skips them", async (_name, oldA, oldB) => {
    const source = small(10);
    const paths = Object.keys(source);
    const a = await node(source, { old: oldA });
    const b = await node({ [paths[2]!]: "mine", [paths[7]!]: "mine" }, { old: oldB });
    const receipt = await copy(a, b, paths, { skipExisting: true });
    expect(receipt.status).toBe("completed");
    expect(receipt.skipped).toEqual([paths[2]!, paths[7]!]);
    expect(receipt.files).toHaveLength(8);
    expect(b.calls.filter((call) => call === "check_node_files")).toHaveLength(1);
  });

  const MiB = 1024 * 1024;
  /**
   * Nodes that hold no content: four files of 63.5 MiB, copied one at a time,
   * then two small ones. `there.bin` appears at the destination after the
   * lookup, so only writing it finds it.
   */
  function nearTheLimit(lastBytes: number, batches: boolean) {
    const sizes: Record<string, number> = { "there.bin": 2 * MiB, "last.bin": lastBytes };
    const big = ["1.bin", "2.bin", "3.bin", "4.bin"];
    for (const file of big) sizes[file] = 63.5 * MiB;
    const content = (file: string) => Buffer.alloc(sizes[file]!);
    const exists = (file: unknown) => {
      if (file === "there.bin")
        throw Object.assign(new Error("there.bin already exists there."), { code: "exists" });
    };
    const invoke = async (command: string, args: Record<string, unknown>): Promise<unknown> => {
      const file = String(args.path);
      if (!batches && command.endsWith("_node_files"))
        throw new Error(unknownBackendCommandMessage(command));
      switch (command) {
        case "check_node_files":
          return { files: (args.paths as string[]).map(() => ({ exists: false })) };
        case "read_node_files": {
          const paths = args.paths as string[];
          const fits = paths.findIndex((path) => big.includes(path));
          return {
            files: paths.slice(0, fits === -1 ? undefined : fits).map((path) => ({
              sha256: sha(content(path)),
              contentBase64: base64(content(path)),
            })),
          };
        }
        case "write_node_files":
          return {
            files: (args.files as Array<{ path: string }>).map(({ path }) => ({
              status: path === "there.bin" ? "exists" : "written",
            })),
          };
        case "stat_node_file":
          return {
            exists: true,
            size: sizes[file],
            sha256: big.includes(file) ? sha(file) : sha(content(file)),
          };
        case "read_node_file":
          return { contentBase64: "" };
        case "begin_node_file_write":
          exists(args.path);
          return { uploadId: file };
        case "commit_node_file_write":
          return { bytes: sizes[String(args.uploadId)] };
        default:
          return {};
      }
    };
    return new NodeFileTransfer({
      invokerFor: () => invoke as <T>(c: string, a: Record<string, unknown>) => Promise<T>,
    }).transfer({
      from: { nodeId: "a", scope: SCOPE },
      to: { nodeId: "b", scope: SCOPE },
      files: [...big, "there.bin", "last.bin"],
      overwrite: false,
      skipExisting: true,
      actor: "test",
    });
  }

  test("a skipped file takes nothing of the transfer's bound", async () => {
    // 254 MiB is copied by then: 2 MiB skipped and 1 MiB more fit, 3 MiB do not.
    for (const [lastBytes, fits] of [
      [MiB, true],
      [3 * MiB, false],
    ] as const) {
      const batched = await nearTheLimit(lastBytes, true);
      const single = await nearTheLimit(lastBytes, false);
      const outcome = ({ status, bytes, skipped, files, error }: typeof single) => ({
        status,
        bytes,
        skipped,
        files,
        error,
      });
      expect(outcome(batched)).toEqual(outcome(single));
      expect(batched.skipped).toEqual(["there.bin"]);
      expect(batched.status).toBe(fits ? "completed" : "failed");
      expect(batched.error?.code).toBe(fits ? undefined : "too-large");
      expect(batched.bytes).toBe(MAX_TRANSFER_BYTES - (fits ? MiB : 2 * MiB));
    }
  });
});

describe("a node that predates batches", () => {
  test.each([
    ["source", true, false],
    ["destination", false, true],
    ["both", true, true],
  ])("as the %s still gets every file, asking for a batch once", async (_name, oldA, oldB) => {
    const source = small(20);
    const a = await node(source, { old: oldA });
    const b = await node({}, { old: oldB });
    const receipt = await copy(a, b, Object.keys(source));
    expect(receipt.status).toBe("completed");
    expect(receipt.files).toHaveLength(20);
    for (const [file, content] of Object.entries(source))
      expect((await read(b, file)).toString()).toBe(content);
    const batches = [...a.calls, ...b.calls].filter((call) => call.endsWith("_node_files"));
    expect(batches).toEqual(oldA ? ["read_node_files"] : ["read_node_files", "write_node_files"]);
    // Content a batch already carried is not read again for an old destination.
    if (!oldA) expect(a.calls).toEqual(["read_node_files"]);
  });
});

describe("reading ahead", () => {
  test("a large file's next chunk is read while the last one is written, one ahead at most", async () => {
    const content = randomBytes(NODE_FILE_CHUNK_BYTES * 3 + 1);
    const a = await node({ "big.bin": content });
    const b = await node();
    let read_ = 0;
    let written = 0;
    let overlapped = 0;
    let furthest = 0;
    let started: (() => void) | undefined;
    a.hooks.before = (command) => {
      if (command !== "read_node_file") return;
      read_ += 1;
      furthest = Math.max(furthest, read_ - written);
      started?.();
    };
    b.hooks.before = async (command) => {
      if (command !== "append_node_file_write") return;
      // Every write but the last has a read running beside it.
      if (read_ < 4 && read_ === written + 1) {
        await new Promise<void>((resolve) => (started = resolve));
      }
      if (read_ === written + 2) overlapped += 1;
    };
    b.hooks.after = (command) => {
      if (command === "append_node_file_write") written += 1;
    };
    const receipt = await copy(a, b, ["big.bin"]);
    expect(receipt.status).toBe("completed");
    expect((await read(b, "big.bin")).equals(content)).toBe(true);
    expect({ read_, written, overlapped, furthest }).toEqual({
      read_: 4,
      written: 4,
      overlapped: 3,
      furthest: 2,
    });
  });

  test("a failed append aborts the upload and publishes nothing", async () => {
    const a = await node({ "big.bin": randomBytes(NODE_FILE_CHUNK_BYTES * 2 + 1) });
    const b = await node();
    b.hooks.before = (command) => {
      if (command === "append_node_file_write") throw new Error("disk full");
    };
    const receipt = await copy(a, b, ["big.bin"]);
    expect(receipt.error?.message).toBe("disk full");
    expect(b.calls.at(-1)).toBe("abort_node_file_write");
    expect(await readdir(b.checkout)).toEqual([]);
  });
});

describe("one batch on a node", () => {
  test("a read answers with the leading files that fit, and ends at one it cannot read", async () => {
    const a = await node({ "a.txt": "a", "b.txt": "b" });
    await mkdir(path.join(a.checkout, "dir"));
    await symlink("/etc/hostname", path.join(a.checkout, "outside"));
    for (const blocked of ["missing", "dir", "outside", "../a.txt", "/etc/hostname"]) {
      const batch = await readNodeFileBatch(a.files, SCOPE, ["a.txt", blocked, "b.txt"]);
      expect(batch.files).toEqual([{ sha256: sha("a"), contentBase64: base64("a") }]);
    }
  });

  test("a lookup finds what a write would leave alone, and leaves the rest to the write", async () => {
    const b = await node({ "a.txt": "abc", ".git/config": "x" });
    await mkdir(path.join(b.checkout, "dir"));
    await symlink("a.txt", path.join(b.checkout, "inside"));
    await symlink("/etc/hostname", path.join(b.checkout, "outside"));
    await symlink("nowhere", path.join(b.checkout, "dangling"));
    await symlink(".git", path.join(b.checkout, "metadata"));
    const found = async (file: string) =>
      (await checkNodeFileBatch(b.files, SCOPE, [file])).files[0];
    expect(await found("a.txt")).toEqual({ exists: true, size: 3 });
    expect(await found("inside")).toEqual({ exists: true, size: 3 });
    expect(await found("dir")).toMatchObject({ exists: true });
    for (const other of [
      "missing",
      "new/deep/file",
      "outside",
      "dangling",
      ".git/config",
      "metadata/config",
      "../a.txt",
      "/etc/hostname",
    ]) {
      expect(await found(other)).toEqual({ exists: false });
    }
    // Looking creates nothing.
    expect(await readdir(b.checkout)).not.toContain("new");
    await expect(
      checkNodeFileBatch(b.files, SCOPE, Array(NODE_FILE_BATCH_FILES + 1).fill("a.txt")),
    ).rejects.toThrow("At most 200 files");
  });

  test("a slow read answers with what it has, and always with the first file", async () => {
    const a = await node(small(5));
    const batch = await readNodeFileBatch(a.files, SCOPE, Object.keys(small(5)), { budgetMs: 0 });
    expect(batch.files).toHaveLength(1);
  });

  test("a write checks each file as a single write does", async () => {
    const b = await node();
    const write = (file: { path: string; sha256?: string; content?: string }) =>
      writeNodeFileBatch(b.files, {
        scope: SCOPE,
        files: [
          {
            path: file.path,
            sha256: file.sha256 ?? sha("x"),
            contentBase64: base64(file.content ?? "x"),
          },
        ],
        overwrite: true,
        skipExisting: false,
      });
    for (const target of ["../x", "/x", ".git/config", "a/.GIT/x"]) {
      expect((await write({ path: target })).files).toEqual([
        expect.objectContaining({ status: "failed" }),
      ]);
    }
    const mismatch = await write({ path: "x", sha256: sha("other") });
    expect(mismatch.files[0]).toMatchObject({
      status: "failed",
      message: expect.stringContaining("did not match"),
    });
    expect(await leftovers(b)).toEqual([]);
    expect(await readdir(b.checkout)).not.toContain("x");
  });

  test("a write past either bound writes nothing", async () => {
    const b = await node();
    const file = (index: number, content: string | Buffer = "x") => ({
      path: `f-${index}`,
      sha256: sha(content),
      contentBase64: base64(content),
    });
    const write = (files: ReturnType<typeof file>[]) =>
      writeNodeFileBatch(b.files, { scope: SCOPE, files, overwrite: false, skipExisting: false });
    await expect(
      write(Array.from({ length: NODE_FILE_BATCH_FILES + 1 }, (_, index) => file(index))),
    ).rejects.toThrow("At most 200 files");
    await expect(write([file(0), file(1, Buffer.alloc(NODE_FILE_BATCH_BYTES))])).rejects.toThrow(
      "at most 4 MiB",
    );
    expect(await readdir(b.checkout)).toEqual([]);
  });
});

test("uploads that create the same new directory at once all succeed", async () => {
  const b = await node();
  for (let round = 0; round < 10; round += 1) {
    const uploads = await Promise.all(
      Array.from({ length: 16 }, (_, index) =>
        b.files.beginWrite({
          scope: SCOPE,
          path: `round-${round}/deep/er/${index}.txt`,
          size: 0,
          sha256: sha(""),
          overwrite: false,
        }),
      ),
    );
    await Promise.all(uploads.map(({ uploadId }) => b.files.commitWrite(uploadId)));
    expect(await readdir(path.join(b.checkout, `round-${round}/deep/er`))).toHaveLength(16);
  }
});
