import { eventSink } from "../backend-emit.js";
import { afterEach, describe, expect, jest, spyOn, test } from "bun:test";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";

import type { NodeSummariesResult } from "@orkestrator/protocol/node-summaries";
import { PROJECT_COPY_CHANGED_EVENT } from "@orkestrator/protocol/project-copy";

import { BackendRuntime } from "../backend-runtime.js";
import type { CommandContext } from "../commands/context.js";
import { createCommandRegistry } from "../commands/registry.js";
import { createLocalWorktree } from "../commands/environment.js";
import { EnvironmentLifecycleTaskTracker } from "../environments/lifecycle-tasks.js";
import { runCommand } from "../shell.js";
import { StorageService } from "../storage/service.js";
import { readNodeFileBatch, checkNodeFileBatch, writeNodeFileBatch } from "./node-file-batch.js";
import { NodeFileTransfer } from "./node-file-transfer.js";
import { NodeFiles, type NodeFileScope } from "./node-files.js";
import { NodeProjectCopies } from "./node-project-copy.js";
import { TransferNode } from "./node-transfers-test-support.js";

jest.setTimeout(60_000);

const REMOTE = "https://github.com/acme/site.git";

const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await fs.rm(root, { recursive: true, force: true });
});

async function git(cwd: string, ...args: string[]) {
  await runCommand("git", ["-C", cwd, ...args]);
}

/** A real origin repository, cloned whenever a node is asked to clone REMOTE. */
async function origin(root: string): Promise<string> {
  const dir = path.join(root, "origin");
  await fs.mkdir(dir, { recursive: true });
  await git(dir, "init", "-b", "main");
  await fs.writeFile(path.join(dir, "README.md"), "tracked\n");
  await fs.writeFile(path.join(dir, ".gitignore"), ".env\nnode_modules/\nconfig/\n");
  await git(dir, "add", "README.md", ".gitignore");
  await git(
    dir,
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.com",
    "commit",
    "--no-gpg-sign",
    "-m",
    "init",
  );
  return dir;
}

type Machine = {
  id: string;
  name: string;
  storage: StorageService;
  invoke: <T>(command: string, args: Record<string, unknown>) => Promise<T>;
};

async function machine(root: string, id: string, originDir: string): Promise<Machine> {
  const dataDir = path.join(root, id, "data");
  const storage = new StorageService(dataDir);
  await storage.init();
  const config = await storage.loadOwnConfig();
  config.global.defaultProjectsDirectory = path.join(root, id, "projects");
  await storage.saveConfig(config);
  // Clone the fake remote from the local origin.
  const commands = createCommandRegistry({
    projectCreation: {
      runCommand: (command, args = [], options) =>
        runCommand(
          command,
          args.map((arg) => (arg === REMOTE ? originDir : arg)),
          options,
        ),
    },
  });
  const context = {
    storage,
    appRoot: "",
    resourceRoot: "",
    emit: () => undefined,
    environmentLifecycleTasks: new EnvironmentLifecycleTaskTracker(),
    runtime: new BackendRuntime({ emit: () => undefined }),
  } as unknown as CommandContext;
  const files = new NodeFiles(storage);
  const fileCommands: Record<string, (args: Record<string, unknown>) => Promise<unknown>> = {
    stat_node_file: (args) => files.stat(args.scope as NodeFileScope, String(args.path)),
    read_node_file: (args) =>
      files.read(
        args.scope as NodeFileScope,
        String(args.path),
        Number(args.offset),
        Number(args.length),
      ),
    begin_node_file_write: (args) =>
      files.beginWrite({
        scope: args.scope as NodeFileScope,
        path: String(args.path),
        size: Number(args.size),
        sha256: String(args.sha256),
        overwrite: args.overwrite === true,
      }),
    append_node_file_write: (args) =>
      files.appendWrite(String(args.uploadId), String(args.contentBase64)),
    commit_node_file_write: (args) => files.commitWrite(String(args.uploadId)),
    abort_node_file_write: (args) => files.abortWrite(String(args.uploadId)),
    check_node_files: (args) =>
      checkNodeFileBatch(files, args.scope as NodeFileScope, args.paths as string[]),
    read_node_files: (args) =>
      readNodeFileBatch(files, args.scope as NodeFileScope, args.paths as string[]),
    write_node_files: (args) =>
      writeNodeFileBatch(files, {
        scope: args.scope as NodeFileScope,
        files: args.files as Parameters<typeof writeNodeFileBatch>[1]["files"],
        overwrite: args.overwrite === true,
        skipExisting: args.skipExisting === true,
      }),
  };
  const invoke = async <T>(command: string, args: Record<string, unknown>): Promise<T> => {
    const file = fileCommands[command];
    if (file) return (await file(args)) as T;
    const handler = commands.get(command);
    if (!handler) throw new Error(`Unknown command: ${command}`);
    // Through a node link, errors arrive as plain messages.
    try {
      return (await handler(structuredClone(args), context)) as T;
    } catch (error) {
      throw new Error(error instanceof Error ? error.message : String(error));
    }
  };
  return { id, name: `${id} machine`, storage, invoke };
}

const engines: TransferNode[] = [];
afterEach(async () => {
  for (const engine of engines.splice(0)) await engine.stop();
});

/** Two machines; with `engine`, both have the transfer engine, as current ones do. */
async function network({ engine = false } = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "ork-project-copy-"));
  roots.push(root);
  const originDir = await origin(root);
  const a = await machine(root, engine ? "bk_a" : "a", originDir);
  const b = await machine(root, engine ? "bk_b" : "b", originDir);
  const machines = new Map([
    [a.id, a],
    [b.id, b],
  ]);
  const events: Array<{ event: string; payload: unknown }> = [];
  const invokerFor = (nodeId: string) => {
    const target = machines.get(nodeId);
    if (!target) throw new Error(`No machine ${nodeId}`);
    return target.invoke;
  };
  const summaries = async (): Promise<NodeSummariesResult> =>
    ({
      selfId: a.id,
      nodes: [{ nodeId: b.id, available: true, view: { displayName: b.name } }],
    }) as unknown as NodeSummariesResult;
  const nodes = new Map<string, TransferNode>();
  for (const { id, storage } of engine ? [a, b] : []) {
    const node = new TransferNode(id, nodes, storage);
    nodes.set(id, node);
    engines.push(node);
    await node.start();
  }
  const transfers = nodes.get(a.id)?.transfers;
  const copies = new NodeProjectCopies({
    selfId: async () => a.id,
    selfName: async () => a.name,
    summaries,
    invokerFor,
    transfer: new NodeFileTransfer({ invokerFor, ...(transfers ? { engine: transfers } : {}) }),
    emit: eventSink((event, payload) => events.push({ event, payload })),
    sleep: () => new Promise((resolve) => setTimeout(resolve, 10)),
  });
  // The source project on A, with files Git does not carry.
  const source = await a.invoke<{ id: string; localPath: string }>("add_project", {
    gitUrl: REMOTE,
    localPath: path.join(root, a.id, "projects", "site"),
  });
  await fs.writeFile(path.join(source.localPath, ".env"), "SECRET=1\n");
  await fs.mkdir(path.join(source.localPath, "config", "deep"), {
    recursive: true,
  });
  await fs.writeFile(path.join(source.localPath, "config", "local.json"), "{}");
  await fs.writeFile(path.join(source.localPath, "config", "deep", "more.json"), "[]");
  await fs.mkdir(path.join(source.localPath, "node_modules", "pkg"), {
    recursive: true,
  });
  await fs.writeFile(path.join(source.localPath, "node_modules", "pkg", "index.js"), "x");
  await a.invoke("update_repository_config", {
    projectId: source.id,
    repoConfig: {
      ...(await a.storage.getRepositoryConfig(source.id)),
      prBaseBranch: "develop",
      entryPort: 4321,
      reviewTestCoverage: "lenient",
      pipelineTestOrder: "before-review",
    },
  });
  return { root, a, b, copies, events, source, nodes };
}

async function projectsOn(m: Machine) {
  return (await m.storage.loadProjects()).filter((project) => project.gitUrl === REMOTE);
}

describe("NodeProjectCopies", () => {
  test("clones on the target, copies the picked files and the repository settings", async () => {
    const { root, a, b, copies, events, source } = await network();

    const started = await copies.start({
      requestKey: "copy-1",
      source: { nodeId: a.id, projectId: source.id },
      target: { nodeId: b.id },
      paths: [".env", "config/"],
      rememberFiles: true,
    });
    await copies.settled(started.copyId);
    const record = copies.get(started.copyId)!;

    expect(record.error).toBeUndefined();
    expect(record.stage).toBe("completed");
    expect(record.reusedProject).toBe(false);
    expect(record.target.location).toBe(path.join(root, "b", "projects", "site"));
    expect(record.progress).toMatchObject({ files: 3, totalFiles: 3 });
    const [copy] = await projectsOn(b);
    expect(copy?.id).toBe(record.target.projectId!);
    const dir = copy!.localPath!;
    expect(await fs.readFile(path.join(dir, "README.md"), "utf8")).toBe("tracked\n");
    expect(await fs.readFile(path.join(dir, ".env"), "utf8")).toBe("SECRET=1\n");
    expect(await fs.readFile(path.join(dir, "config", "deep", "more.json"), "utf8")).toBe("[]");
    // Dependencies were not picked, so they were not copied.
    expect(await fs.stat(path.join(dir, "node_modules")).catch(() => null)).toBeNull();
    const settings = await b.storage.getRepositoryConfig(copy!.id);
    expect(settings.prBaseBranch).toBe("develop");
    expect(settings.entryPort).toBe(4321);
    expect(settings.reviewTestCoverage).toBe("lenient");
    expect(settings.pipelineTestOrder).toBe("before-review");
    expect([...(settings.filesToCopy ?? [])].sort()).toEqual([
      ".env",
      "config/deep/more.json",
      "config/local.json",
    ]);
    expect(events.some((entry) => entry.event === PROJECT_COPY_CHANGED_EVENT)).toBe(true);
    copies.refreshLocations(a.id, new Map([[copy!.id, "/another-machine"]]));
    expect(copies.get(started.copyId)?.target.location).toBe(dir);
    copies.refreshLocations(b.id, new Map([[copy!.id, "/moved"]]));
    expect(copies.get(started.copyId)?.target.location).toBe("/moved");
    // The source is untouched.
    expect(await fs.readFile(path.join(source.localPath, ".env"), "utf8")).toBe("SECRET=1\n");
  });

  test("a file over 64 MiB is copied, and a failed copy goes on with what had arrived", async () => {
    const { a, b, copies, source, nodes } = await network({ engine: true });
    const MIB = 1024 * 1024;
    const model = path.join(source.localPath, "model.bin");
    await fs.writeFile(model, "weights");
    await fs.truncate(model, 200 * MIB);
    const options = await copies.copyOptions({ nodeId: a.id, projectId: source.id });
    expect(options.targets[0]).toMatchObject({ nodeId: b.id, largeFiles: true });

    const { transfers } = nodes.get(a.id)!;
    const start = spyOn(transfers, "start");
    const retry = spyOn(transfers, "retry");
    // Ten blocks of 2 MiB, and no more until the copy was cancelled.
    const release = nodes.get(b.id)!.blocks.holdAfter(10);
    const request = {
      requestKey: "copy-large",
      source: { nodeId: a.id, projectId: source.id },
      target: { nodeId: b.id },
      paths: [".env", "config/", "config/local.json", "model.bin"],
      rememberFiles: true,
    };
    const first = await copies.start(request);
    while ((copies.get(first.copyId)?.progress.bytes ?? 0) < 20 * MIB) await Bun.sleep(20);
    expect(start.mock.calls[0]![0].paths).toEqual([".env", "config", "model.bin"]);
    const { transferId } = await (start.mock.results[0]!.value as ReturnType<
      typeof transfers.start
    >);
    await transfers.change(transferId, false);
    await copies.settled(first.copyId);
    expect(copies.get(first.copyId)?.error?.code).toBe("cancelled");

    release();
    const again = await copies.start(request);
    await copies.settled(again.copyId);
    expect(retry).toHaveBeenCalledWith(transferId);
    const done = copies.get(again.copyId)!;
    expect(done.error).toBeUndefined();
    expect(done).toMatchObject({ stage: "completed", tooLarge: [] });
    const [copy] = await projectsOn(b);
    expect((await fs.stat(path.join(copy!.localPath!, "model.bin"))).size).toBe(200 * MIB);
    const more = path.join(copy!.localPath!, "config", "deep", "more.json");
    expect(await fs.readFile(more, "utf8")).toBe("[]");
    expect((await b.storage.getRepositoryConfig(copy!.id)).filesToCopy).toContain("model.bin");
  });

  for (const rememberFiles of [false, true]) {
    test(`deselected requirements do not reach target environments (remember ${rememberFiles})`, async () => {
      const { root, a, b, source, copies } = await network();
      await a.invoke("update_repository_config", {
        projectId: source.id,
        repoConfig: {
          ...(await a.storage.getRepositoryConfig(source.id)),
          filesToCopy: [".env", "config/local.json"],
        },
      });
      const started = await copies.start({
        requestKey: "requirements",
        source: { nodeId: a.id, projectId: source.id },
        target: { nodeId: b.id },
        paths: ["config/local.json"],
        rememberFiles,
      });
      await copies.settled(started.copyId);
      const record = copies.get(started.copyId)!;
      expect(record.stage).toBe("completed");
      const settings = await b.storage.getRepositoryConfig(record.target.projectId!);
      expect(settings.filesToCopy).toEqual(rememberFiles ? ["config/local.json"] : []);
      const worker = await createLocalWorktree(
        record.target.location,
        "site",
        "worker",
        "main",
        settings.filesToCopy,
        path.join(root, "environments"),
      );
      const environment = worker.path;
      expect(await fs.stat(path.join(environment, ".env")).catch(() => null)).toBeNull();
      if (rememberFiles)
        expect(await fs.readFile(path.join(environment, "config/local.json"), "utf8")).toBe("{}");
    });
  }

  test("remembers every file in a directory with more than 200 files for future environments", async () => {
    const { root, a, b, source, copies } = await network();
    const paths = Array.from({ length: 201 }, (_, i) => `config/extra-${i}.txt`);
    await Promise.all(paths.map((file) => fs.writeFile(path.join(source.localPath, file), "x")));
    const started = await copies.start({
      requestKey: "many-files",
      source: { nodeId: a.id, projectId: source.id },
      target: { nodeId: b.id },
      paths: ["config/"],
      rememberFiles: true,
    });
    await copies.settled(started.copyId);
    const record = copies.get(started.copyId)!;
    expect(record.stage).toBe("completed");
    const settings = await b.storage.getRepositoryConfig(record.target.projectId!);
    expect(settings.filesToCopy).toHaveLength(203);
    expect(settings.filesToCopy).toEqual(expect.arrayContaining(paths));
    const worker = await createLocalWorktree(
      record.target.location,
      "site",
      "worker",
      "main",
      settings.filesToCopy,
      path.join(root, "environments"),
    );
    const environment = worker.path;
    expect(await fs.readFile(path.join(environment, paths[200]!), "utf8")).toBe("x");
  });

  test("a retry after cloning still copies source settings", async () => {
    const { a, b, source } = await network();
    const originalInvoke = b.invoke;
    let fail = true;
    b.invoke = async (command, args) => {
      if (command === "update_repository_config" && fail) {
        fail = false;
        throw new Error("config unavailable");
      }
      return originalInvoke(command, args);
    };
    const invokerFor = (id: string) => (id === a.id ? a : b).invoke;
    const copies = new NodeProjectCopies({
      selfId: async () => a.id,
      selfName: async () => a.name,
      summaries: async () =>
        ({
          selfId: a.id,
          nodes: [{ nodeId: b.id, available: true, view: { displayName: b.name } }],
        }) as unknown as NodeSummariesResult,
      invokerFor,
      transfer: new NodeFileTransfer({ invokerFor }),
      emit: () => {},
      sleep: async () => {
        await new Promise((resolve) => setTimeout(resolve, 10));
      },
    });
    const input = {
      requestKey: "config-retry",
      source: { nodeId: a.id, projectId: source.id },
      target: { nodeId: b.id },
      paths: [".env"],
      rememberFiles: true,
    };
    const first = await copies.start(input);
    await copies.settled(first.copyId);
    expect(copies.get(first.copyId)).toMatchObject({
      stage: "failed",
      reusedProject: false,
      target: { projectId: expect.any(String) },
    });
    await copies.start(input);
    await copies.settled(first.copyId);
    const done = copies.get(first.copyId)!;
    expect(done).toMatchObject({ stage: "completed", reusedProject: false });
    expect((await b.storage.getRepositoryConfig(done.target.projectId!)).prBaseBranch).toBe(
      "develop",
    );
    expect((await b.storage.getRepositoryConfig(done.target.projectId!)).filesToCopy).toEqual([
      ".env",
    ]);
    expect(await projectsOn(b)).toHaveLength(1);
  });

  test("active copies stay queryable when history capacity is reached", async () => {
    let release!: () => void;
    const cloning = new Promise<void>((resolve) => {
      release = resolve;
    });
    const invokerFor =
      (_id: string) =>
      async <T>(command: string): Promise<T> => {
        if (command === "get_project") return { id: "source", gitUrl: REMOTE } as T;
        if (command === "get_projects") return [] as T;
        if (command === "start_project_clone") {
          await cloning;
          return { state: "completed", projectId: "target" } as T;
        }
        if (command === "get_repository_config") return {} as T;
        return {} as T;
      };
    const copies = new NodeProjectCopies({
      selfId: async () => "a",
      selfName: async () => "A",
      summaries: async () =>
        ({
          nodes: [{ nodeId: "b", available: true, view: { displayName: "B" } }],
        }) as unknown as NodeSummariesResult,
      invokerFor,
      transfer: new NodeFileTransfer({ invokerFor }),
      emit: () => {},
    });
    const input = {
      source: { nodeId: "a", projectId: "source" },
      target: { nodeId: "b", location: "/target" },
      paths: [],
      rememberFiles: false,
    };
    const first = await copies.start({ ...input, requestKey: "first" });
    for (let i = 1; i < 50; i++) await copies.start({ ...input, requestKey: `copy-${i}` });
    await expect(copies.start({ ...input, requestKey: "overflow" })).rejects.toThrow(
      "Too many project copies",
    );
    expect(copies.get(first.copyId)?.stage).toBe("cloning");
    release();
    await Promise.all(copies.list().map((record) => copies.settled(record.copyId)));
    expect(copies.get(first.copyId)?.stage).toBe("completed");
    const next = await copies.start({ ...input, requestKey: "next" });
    await copies.settled(next.copyId);
    expect(copies.list()).toHaveLength(50);
  });

  test("copies into an existing copy without replacing its files", async () => {
    const { root, a, b, copies, source } = await network();
    const existing = await b.invoke<{ id: string; localPath: string }>("add_project", {
      gitUrl: REMOTE,
      localPath: path.join(root, "b", "elsewhere"),
    });
    await fs.writeFile(path.join(existing.localPath, ".env"), "MINE=1\n");

    const started = await copies.start({
      requestKey: "copy-2",
      source: { nodeId: a.id, projectId: source.id },
      target: { nodeId: b.id },
      paths: [".env", "config/local.json"],
      rememberFiles: false,
    });
    await copies.settled(started.copyId);
    const record = copies.get(started.copyId)!;

    expect(record.stage).toBe("completed");
    expect(record.reusedProject).toBe(true);
    expect(record.progress).toMatchObject({ files: 2, bytes: 11, existing: 1, existingBytes: 9 });
    expect(record.progress.files - (record.progress.existing ?? 0)).toBe(1);
    expect(record.progress.bytes - (record.progress.existingBytes ?? 0)).toBe(2);
    expect(record.target.projectId).toBe(existing.id);
    expect(await projectsOn(b)).toHaveLength(1);
    expect(await fs.readFile(path.join(existing.localPath, ".env"), "utf8")).toBe("MINE=1\n");
    expect(await fs.readFile(path.join(existing.localPath, "config", "local.json"), "utf8")).toBe(
      "{}",
    );
  });

  test("a retry into a copy that was already there still leaves its settings alone", async () => {
    const { root, a, b, source } = await network();
    const existing = await b.invoke<{ id: string; localPath: string }>("add_project", {
      gitUrl: REMOTE,
      localPath: path.join(root, "b", "theirs"),
    });
    await b.invoke("update_repository_config", {
      projectId: existing.id,
      repoConfig: { ...(await b.storage.getRepositoryConfig(existing.id)), prBaseBranch: "theirs" },
    });
    // The first run fails while copying; the second goes through.
    let failWrite = true;
    const invokerFor = (nodeId: string) => {
      const machine = nodeId === a.id ? a : b;
      return async <T>(command: string, args: Record<string, unknown>): Promise<T> => {
        if (command === "write_node_files" && failWrite) {
          failWrite = false;
          throw new Error("disk full");
        }
        return machine.invoke<T>(command, args);
      };
    };
    const copies = new NodeProjectCopies({
      selfId: async () => "a",
      selfName: async () => a.name,
      summaries: async () =>
        ({
          selfId: "a",
          nodes: [{ nodeId: "b", available: true, view: { displayName: b.name } }],
        }) as unknown as NodeSummariesResult,
      invokerFor,
      transfer: new NodeFileTransfer({ invokerFor }),
      emit: () => undefined,
    });
    const input = {
      requestKey: "reuse",
      source: { nodeId: a.id, projectId: source.id },
      target: { nodeId: b.id },
      paths: [".env"],
      rememberFiles: false,
    };
    const first = await copies.start(input);
    await copies.settled(first.copyId);
    expect(copies.get(first.copyId)).toMatchObject({ stage: "failed", reusedProject: true });

    await copies.start(input);
    await copies.settled(first.copyId);
    expect(copies.get(first.copyId)).toMatchObject({ stage: "completed", reusedProject: true });
    expect((await b.storage.getRepositoryConfig(existing.id)).prBaseBranch).toBe("theirs");
    expect(await fs.readFile(path.join(existing.localPath, ".env"), "utf8")).toBe("SECRET=1\n");
  });

  test("starting the same copy twice at once runs it once", async () => {
    const { a, b, copies, source } = await network();
    const input = {
      requestKey: "twice",
      source: { nodeId: a.id, projectId: source.id },
      target: { nodeId: b.id },
      paths: [".env"],
      rememberFiles: false,
    };
    const [one, two] = await Promise.all([copies.start(input), copies.start(input)]);
    expect(two.copyId).toBe(one.copyId);
    await copies.settled(one.copyId);
    expect(copies.list()).toHaveLength(1);
    expect(await projectsOn(b)).toHaveLength(1);
  });

  test("a failed copy runs again under its request key and keeps the clone", async () => {
    const { root, a, b, copies, source } = await network();
    const location = path.join(root, "b", "projects", "site");
    // Something in the way of the clone.
    await fs.mkdir(location, { recursive: true });
    await fs.writeFile(path.join(location, "blocker"), "x");

    const first = await copies.start({
      requestKey: "copy-3",
      source: { nodeId: a.id, projectId: source.id },
      target: { nodeId: b.id, location },
      paths: [".env"],
      rememberFiles: false,
    });
    await copies.settled(first.copyId);
    expect(copies.get(first.copyId)?.stage).toBe("failed");
    expect(await projectsOn(b)).toHaveLength(0);

    await fs.rm(location, { recursive: true, force: true });
    const again = await copies.start({
      requestKey: "copy-3",
      source: { nodeId: a.id, projectId: source.id },
      target: { nodeId: b.id, location },
      paths: [".env"],
      rememberFiles: false,
    });
    expect(again.copyId).toBe(first.copyId);
    await copies.settled(again.copyId);
    const record = copies.get(again.copyId)!;
    expect(record.stage).toBe("completed");
    expect(record.error).toBeUndefined();
    expect(await fs.readFile(path.join(location, ".env"), "utf8")).toBe("SECRET=1\n");
  });

  test("copies from a leaf to the command node", async () => {
    const { root, a, b, copies, source } = await network();
    // First give B a copy, then copy B's back to a fresh A location after removing A's.
    const toB = await copies.start({
      requestKey: "to-b",
      source: { nodeId: a.id, projectId: source.id },
      target: { nodeId: b.id },
      paths: [".env"],
      rememberFiles: false,
    });
    await copies.settled(toB.copyId);
    const leafProjectId = copies.get(toB.copyId)!.target.projectId!;
    await a.invoke("remove_project", { projectId: source.id });

    const back = await copies.start({
      requestKey: "to-a",
      source: { nodeId: b.id, projectId: leafProjectId },
      target: { nodeId: a.id, location: path.join(root, "a", "returned") },
      paths: [".env"],
      rememberFiles: false,
    });
    await copies.settled(back.copyId);

    expect(copies.get(back.copyId)?.stage).toBe("completed");
    expect(await fs.readFile(path.join(root, "a", "returned", ".env"), "utf8")).toBe("SECRET=1\n");
  });

  test("refuses a copy onto its own machine and a project without a remote", async () => {
    const { a, copies, source } = await network();
    await expect(
      copies.start({
        requestKey: "same",
        source: { nodeId: a.id, projectId: source.id },
        target: { nodeId: a.id },
        paths: [],
        rememberFiles: false,
      }),
    ).rejects.toThrow("different machine");

    const local = new NodeProjectCopies({
      selfId: async () => "a",
      selfName: async () => "a machine",
      summaries: async () => ({ selfId: "a", nodes: [] }) as unknown as NodeSummariesResult,
      invokerFor:
        () =>
        async <T>() =>
          ({ id: "p", name: "scratch", gitUrl: "" }) as T,
      transfer: new NodeFileTransfer({
        invokerFor:
          () =>
          async <T>() =>
            ({}) as T,
      }),
      emit: () => undefined,
    });
    await expect(
      local.start({
        requestKey: "no-remote",
        source: { nodeId: "a", projectId: "p" },
        target: { nodeId: "b" },
        paths: [],
        rememberFiles: false,
      }),
    ).rejects.toThrow("no Git remote");
  });

  test("describes the copy: targets, default location and candidate files", async () => {
    const { root, a, copies, source } = await network();

    const options = await copies.copyOptions({
      nodeId: a.id,
      projectId: source.id,
    });

    expect(options.source).toMatchObject({
      nodeName: "a machine",
      gitUrl: REMOTE,
    });
    expect(options.targets).toEqual([
      {
        nodeId: "b",
        nodeName: "b machine",
        available: true,
        hasProject: false,
        projectId: null,
        defaultLocation: path.join(root, "b", "projects", "site"),
      },
    ]);
    const suggested = options.candidates.filter((entry) => entry.suggested).map((e) => e.path);
    expect(suggested).toEqual([".env"]);
    expect(options.candidates.find((entry) => entry.path === "node_modules/")?.heavy).toBe(true);
  });
});
