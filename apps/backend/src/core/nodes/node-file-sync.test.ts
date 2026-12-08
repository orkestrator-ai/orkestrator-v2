import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { nodeFilesApi } from "@orkestrator/protocol/contract/domains/node-files";
import { FILE_SYNC_ABSENT_FINGERPRINT } from "@orkestrator/protocol/file-sync";
import type { NodeSummariesResult } from "@orkestrator/protocol/node-summaries";

import {
  NodeFileSync,
  parseFileSyncPath,
  parseFileSyncSource,
  parseFileSyncTargets,
} from "./node-file-sync.js";
import { NodeFileTransfer } from "./node-file-transfer.js";
import { NodeFiles, type NodeFileScope } from "./node-files.js";

const SECRET = "API_KEY=sk-live-very-secret-value";
const GIT_URL = "git@github.com:acme/app.git";

const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

/** One machine: a project checkout `p-<name>` and an environment `e-<name>` on it. */
async function machine(name: string, files: Record<string, string | Buffer> = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), `ork-file-sync-${name}-`));
  dirs.push(root);
  const checkout = path.join(root, "checkout");
  const workspace = path.join(root, "workspace");
  await mkdir(checkout, { recursive: true });
  await mkdir(workspace, { recursive: true });
  for (const [file, content] of Object.entries(files)) {
    await Bun.write(path.join(workspace, file), content);
  }
  const project = { id: `p-${name}`, name: "app", gitUrl: GIT_URL, localPath: checkout };
  const storage = {
    getDataDir: () => path.join(root, "data"),
    getProject: async (id: string) => (id === project.id ? project : null),
    getEnvironment: async (id: string) =>
      id === `e-${name}`
        ? { id, projectId: project.id, environmentType: "local", worktreePath: workspace }
        : null,
  };
  const files_ = new NodeFiles(storage as never);
  const api = nodeFilesApi(async (def, args) => {
    const a = args as Record<string, unknown>;
    switch (def.name) {
      case "stat_node_file":
        return files_.stat(a.scope as NodeFileScope, String(a.path));
      case "read_node_file":
        return files_.read(
          a.scope as NodeFileScope,
          String(a.path),
          Number(a.offset),
          Number(a.length),
        );
      case "begin_node_file_write":
        return files_.beginWrite({
          scope: a.scope as NodeFileScope,
          path: String(a.path),
          size: Number(a.size),
          sha256: String(a.sha256),
          overwrite: a.overwrite === true,
          ...(a.expectedSha256 !== undefined
            ? { expectedSha256: a.expectedSha256 as string | null }
            : {}),
        });
      case "append_node_file_write":
        return files_.appendWrite(String(a.uploadId), String(a.contentBase64));
      case "commit_node_file_write":
        return files_.commitWrite(String(a.uploadId));
      case "abort_node_file_write":
        return files_.abortWrite(String(a.uploadId));
      default:
        throw new Error(`unknown ${def.name}`);
    }
  });
  return { name, checkout, workspace, project, files: files_, api };
}

type Machine = Awaited<ReturnType<typeof machine>>;

/**
 * A command node `self` with leaves. `offline` leaves are not connected,
 * `old` leaves do not advertise `node-file-sync`, `bare` leaves lack the
 * project.
 */
function harness(
  self: Machine,
  leaves: Machine[],
  options: { offline?: string[]; old?: string[]; bare?: string[] } = {},
) {
  const all = new Map([self, ...leaves].map((entry) => [entry.name, entry]));
  const summaries: NodeSummariesResult = {
    selfId: self.name as never,
    nodes: leaves.map((leaf) => ({
      nodeId: leaf.name as never,
      view: { displayName: `Machine ${leaf.name}` } as never,
      available: !options.offline?.includes(leaf.name),
      freshness: "current",
      loadedAt: 0,
      truncated: false,
      lastError: null,
      projects: options.bare?.includes(leaf.name)
        ? []
        : [
            {
              ref: { backendId: leaf.name, projectId: leaf.project.id } as never,
              key: leaf.project.id,
              name: "app",
              order: 0,
              repositoryHint: "github.com/acme/app",
            },
          ],
      environments: [
        {
          ref: { backendId: leaf.name, environmentId: `e-${leaf.name}` } as never,
          projectId: leaf.project.id,
        } as never,
      ],
    })),
  };
  const transfer = new NodeFileTransfer({
    invokerFor: () => {
      throw new Error("unused");
    },
    filesFor: (nodeId) => all.get(nodeId)!.api,
  });
  const sync = new NodeFileSync({
    selfId: async () => self.name,
    selfName: async () => `Machine ${self.name}`,
    summaries: async () => summaries,
    capabilities: (nodeId): Record<string, number> | null =>
      options.offline?.includes(nodeId)
        ? null
        : options.old?.includes(nodeId)
          ? { "node-attachment": 1 }
          : { "node-file-sync": 1 },
    localProjects: async () => [self.project],
    localEnvironment: async (id) =>
      id === `e-${self.name}` ? { projectId: self.project.id, environmentType: "local" } : null,
    filesFor: (nodeId) => all.get(nodeId)!.api,
    transfer,
  });
  return { sync, transfer };
}

const sha = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");

describe("file sync across machines", () => {
  test("lists every machine except the source's, with reasons for those that cannot be ticked", async () => {
    const self = await machine("cmd");
    const a = await machine("a", { ".env": SECRET });
    const b = await machine("b");
    const off = await machine("off");
    const old = await machine("old");
    const bare = await machine("bare");
    const { sync } = harness(self, [a, b, off, old, bare], {
      offline: ["off"],
      old: ["old"],
      bare: ["bare"],
    });
    const result = await sync.machines({ nodeId: "a", scope: { environmentId: "e-a" } }, ".env");
    expect(result.source).toMatchObject({ nodeId: "a", path: ".env", exists: true });
    expect(result.unavailableReason).toBeUndefined();
    expect(result.machines.map((entry) => entry.nodeId)).toEqual([
      "cmd",
      "b",
      "off",
      "old",
      "bare",
    ]);
    const byId = new Map(result.machines.map((entry) => [entry.nodeId, entry]));
    expect(byId.get("cmd")).toEqual({
      nodeId: "cmd",
      nodeName: "Machine cmd",
      projectId: "p-cmd",
    });
    expect(byId.get("b")?.unavailableReason).toBeUndefined();
    expect(byId.get("off")?.unavailableReason).toBe("Machine off is not connected.");
    expect(byId.get("old")).toMatchObject({
      needsUpdate: true,
      unavailableReason: "Update Orkestrator on Machine old to sync files to it.",
    });
    expect(byId.get("bare")?.unavailableReason).toBe("Machine bare has no copy of this project.");
  });

  test("compares by line counts, new file, same, and binary or over-size as differs", async () => {
    const self = await machine("cmd", {
      ".env": "A=1\nB=2\nC=3\n",
      "logo.png": Buffer.from([0x89, 0x50, 0x00, 0x01]),
      "big.txt": "x\n".repeat(600_000),
    });
    const a = await machine("a");
    const b = await machine("b");
    const c = await machine("c");
    await writeFile(path.join(a.checkout, ".env"), "A=1\nB=old\n");
    await writeFile(path.join(c.checkout, ".env"), "A=1\nB=2\nC=3\n");
    await writeFile(path.join(a.checkout, "logo.png"), Buffer.from([0x89, 0x50, 0x00, 0x02]));
    await writeFile(path.join(a.checkout, "big.txt"), "y\n");
    const { sync } = harness(self, [a, b, c]);
    const source = { nodeId: "cmd", scope: { environmentId: "e-cmd" } };

    const env = await sync.compare(source, ".env", ["a", "b", "c"]);
    const byId = new Map(env.comparisons.map((entry) => [entry.nodeId, entry]));
    expect(byId.get("a")).toMatchObject({ status: "text", added: 2, removed: 1 });
    expect(byId.get("b")).toMatchObject({
      status: "new",
      added: 3,
      fingerprint: FILE_SYNC_ABSENT_FINGERPRINT,
    });
    expect(byId.get("c")).toMatchObject({ status: "same" });
    // Fingerprints are opaque: never the content hash.
    const fingerprints = env.comparisons.map((entry) => entry.fingerprint);
    expect(fingerprints).not.toContain(sha("A=1\nB=old\n"));
    expect(env.sourceFingerprint).not.toBe(sha("A=1\nB=2\nC=3\n"));

    const binary = await sync.compare(source, "logo.png", ["a"]);
    expect(binary.comparisons[0]).toMatchObject({ status: "differs" });
    expect(binary.comparisons[0]?.added).toBeUndefined();
    const big = await sync.compare(source, "big.txt", ["a"]);
    expect(big.comparisons[0]).toMatchObject({ status: "differs" });
    expect(big.comparisons[0]?.added).toBeUndefined();
  });

  test("a machine that cannot take the file is an error row, not a failed comparison", async () => {
    const self = await machine("cmd", { ".env": SECRET });
    const old = await machine("old");
    const { sync } = harness(self, [old], { old: ["old"] });
    const result = await sync.compare(
      { nodeId: "cmd", scope: { environmentId: "e-cmd" } },
      ".env",
      ["old"],
    );
    expect(result.comparisons).toEqual([
      {
        nodeId: "old",
        status: "error",
        error: "Update Orkestrator on Machine old to sync files to it.",
      },
    ]);
  });

  test("the diff preview returns both texts; binary files have none", async () => {
    const self = await machine("cmd", { ".env": "A=1\nB=2\n", "logo.png": Buffer.from([0, 1]) });
    const a = await machine("a");
    const b = await machine("b");
    await writeFile(path.join(a.checkout, ".env"), "A=1\n");
    const { sync } = harness(self, [a, b]);
    const source = { nodeId: "cmd", scope: { environmentId: "e-cmd" } };
    expect(await sync.diff(source, ".env", "a")).toEqual({
      nodeId: "a",
      path: ".env",
      target: "A=1\n",
      source: "A=1\nB=2\n",
    });
    expect((await sync.diff(source, ".env", "b")).target).toBe("");
    await expect(sync.diff(source, "logo.png", "a")).rejects.toThrow(
      "logo.png is binary or larger than 1 MiB; there is no preview.",
    );
  });

  test("syncs to each ticked machine: writes, creates, skips identical, and one failure does not stop the rest", async () => {
    const self = await machine("cmd", { "config/app.env": SECRET });
    const write = await machine("write");
    const create = await machine("create");
    const same = await machine("same");
    const broken = await machine("broken");
    await mkdir(path.join(write.checkout, "config"));
    await writeFile(path.join(write.checkout, "config/app.env"), "OLD=1\n");
    await mkdir(path.join(same.checkout, "config"));
    await writeFile(path.join(same.checkout, "config/app.env"), SECRET);
    // A directory where the file would go: the write there must fail alone.
    await mkdir(path.join(broken.checkout, "config/app.env"), { recursive: true });
    const { sync, transfer } = harness(self, [write, create, same, broken]);
    const source = { nodeId: "cmd", scope: { projectId: "p-cmd" } };
    await Bun.write(path.join(self.checkout, "config/app.env"), SECRET);

    const compared = await sync.compare(source, "config/app.env", [
      "write",
      "create",
      "same",
      "broken",
    ]);
    const targets = compared.comparisons.map((entry) => ({
      nodeId: entry.nodeId,
      fingerprint: entry.fingerprint ?? FILE_SYNC_ABSENT_FINGERPRINT,
    }));
    const result = await sync.sync(source, "config/app.env", compared.sourceFingerprint, targets);
    const byId = new Map(result.results.map((entry) => [entry.nodeId, entry]));
    expect(byId.get("write")).toEqual({ nodeId: "write", outcome: "written" });
    expect(byId.get("create")).toEqual({ nodeId: "create", outcome: "created" });
    expect(byId.get("same")).toEqual({ nodeId: "same", outcome: "skipped" });
    expect(byId.get("broken")?.outcome).toBe("failed");
    expect(await readFile(path.join(write.checkout, "config/app.env"), "utf8")).toBe(SECRET);
    expect(await readFile(path.join(create.checkout, "config/app.env"), "utf8")).toBe(SECRET);
    expect((await stat(path.join(broken.checkout, "config/app.env"))).isDirectory()).toBe(true);

    // No content in anything returned or recorded: results, comparisons, receipts.
    const leaks = JSON.stringify([result, compared, await transfer.list()]);
    expect(leaks).not.toContain("sk-live");
    expect(leaks).not.toContain("OLD=1");
  });

  test("a target that changed after it was compared is not overwritten, and says so", async () => {
    const self = await machine("cmd", { ".env": SECRET });
    const a = await machine("a");
    const b = await machine("b");
    await writeFile(path.join(a.checkout, ".env"), "A=1\n");
    const { sync } = harness(self, [a, b]);
    const source = { nodeId: "cmd", scope: { environmentId: "e-cmd" } };
    const compared = await sync.compare(source, ".env", ["a", "b"]);
    // Both change after the user saw the comparison: one edited, one created.
    await writeFile(path.join(a.checkout, ".env"), "A=2\n");
    await writeFile(path.join(b.checkout, ".env"), "B=1\n");
    const result = await sync.sync(
      source,
      ".env",
      compared.sourceFingerprint,
      compared.comparisons.map((entry) => ({
        nodeId: entry.nodeId,
        fingerprint: entry.fingerprint!,
      })),
    );
    expect(result.results).toEqual([
      {
        nodeId: "a",
        outcome: "changed",
        error: ".env changed on Machine a since it was compared.",
      },
      {
        nodeId: "b",
        outcome: "changed",
        error: ".env changed on Machine b since it was compared.",
      },
    ]);
    expect(await readFile(path.join(a.checkout, ".env"), "utf8")).toBe("A=2\n");
    expect(await readFile(path.join(b.checkout, ".env"), "utf8")).toBe("B=1\n");
  });

  test("a source that changed after the comparison writes nowhere", async () => {
    const self = await machine("cmd", { ".env": "A=1\n" });
    const a = await machine("a");
    const { sync } = harness(self, [a]);
    const source = { nodeId: "cmd", scope: { environmentId: "e-cmd" } };
    const compared = await sync.compare(source, ".env", ["a"]);
    await writeFile(path.join(self.workspace, ".env"), "A=2\n");
    const result = await sync.sync(source, ".env", compared.sourceFingerprint, [
      { nodeId: "a", fingerprint: compared.comparisons[0]!.fingerprint! },
    ]);
    expect(result.results[0]?.outcome).toBe("changed");
    await expect(stat(path.join(a.checkout, ".env"))).rejects.toThrow();
  });

  test("never writes outside the target project root", async () => {
    const self = await machine("cmd", { "link/escape.txt": "x" });
    const a = await machine("a");
    const outside = await mkdtemp(path.join(os.tmpdir(), "ork-file-sync-outside-"));
    dirs.push(outside);
    await symlink(outside, path.join(a.checkout, "link"));
    const { sync } = harness(self, [a]);
    const source = { nodeId: "cmd", scope: { environmentId: "e-cmd" } };
    const compared = await sync.compare(source, "link/escape.txt", ["a"]);
    const result = await sync.sync(source, "link/escape.txt", compared.sourceFingerprint, [
      { nodeId: "a", fingerprint: compared.comparisons[0]?.fingerprint ?? "absent" },
    ]);
    expect(result.results[0]?.outcome).toBe("failed");
    await expect(stat(path.join(outside, "escape.txt"))).rejects.toThrow();
    expect(() => parseFileSyncPath("../escape.txt")).toThrow();
    expect(() => parseFileSyncPath("/etc/passwd")).toThrow();
    expect(() => parseFileSyncPath(".git/config")).toThrow("Git metadata cannot be synced.");
  });

  test("argument parsing", () => {
    expect(parseFileSyncSource({ nodeId: "n", scope: { environmentId: "e" } })).toEqual({
      nodeId: "n",
      scope: { environmentId: "e" },
    });
    expect(() => parseFileSyncSource({ nodeId: "n", scope: {} })).toThrow();
    expect(
      parseFileSyncTargets([
        { nodeId: "a", fingerprint: "x" },
        { nodeId: "a", fingerprint: "y" },
      ]),
    ).toEqual([{ nodeId: "a", fingerprint: "y" }]);
    expect(() => parseFileSyncTargets([])).toThrow("Tick at least one machine.");
  });
});

describe("node file writes guarded by the expected hash", () => {
  test("begin refuses a destination that no longer matches, and commit re-checks it", async () => {
    const node = await machine("n");
    await writeFile(path.join(node.checkout, "a.txt"), "before\n");
    const body = Buffer.from("after\n");
    const scope = { projectId: node.project.id };
    await expect(
      node.files.beginWrite({
        scope,
        path: "a.txt",
        size: body.length,
        sha256: sha(body),
        overwrite: true,
        expectedSha256: sha("something else"),
      }),
    ).rejects.toThrow("a.txt changed there since it was compared.");
    await expect(
      node.files.beginWrite({
        scope,
        path: "a.txt",
        size: body.length,
        sha256: sha(body),
        overwrite: true,
        expectedSha256: null,
      }),
    ).rejects.toThrow("a.txt changed there since it was compared.");

    const { uploadId } = await node.files.beginWrite({
      scope,
      path: "a.txt",
      size: body.length,
      sha256: sha(body),
      overwrite: true,
      expectedSha256: sha("before\n"),
    });
    await node.files.appendWrite(uploadId, body.toString("base64"));
    // Edited while the upload was open: the commit refuses and leaves it.
    await writeFile(path.join(node.checkout, "a.txt"), "edited\n");
    await expect(node.files.commitWrite(uploadId)).rejects.toThrow(
      "a.txt changed there since it was compared.",
    );
    expect(await readFile(path.join(node.checkout, "a.txt"), "utf8")).toBe("edited\n");

    const second = await node.files.beginWrite({
      scope,
      path: "a.txt",
      size: body.length,
      sha256: sha(body),
      overwrite: true,
      expectedSha256: sha("edited\n"),
    });
    await node.files.appendWrite(second.uploadId, body.toString("base64"));
    await node.files.commitWrite(second.uploadId);
    expect(await readFile(path.join(node.checkout, "a.txt"), "utf8")).toBe("after\n");
  });
});
