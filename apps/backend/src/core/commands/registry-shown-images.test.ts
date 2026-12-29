/**
 * `show_coordinator_images` over real storage and real files: a command node
 * and a linked machine, each with its own checkout and worktree, and a
 * throwaway home folder.
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  coordinatorMainConversation,
  coordinatorRuntimeId,
  ORKESTRATOR_WORKSPACE_ID,
} from "@orkestrator/protocol/coordinator";
import type { BackendId } from "@orkestrator/protocol/federation";
import { CommandFailedError } from "@orkestrator/protocol/node/command-capture";
import { toNodeProjectSummary } from "@orkestrator/protocol/node-summaries";
import { unknownBackendCommandMessage } from "@orkestrator/protocol/unknown-command";
import sharp from "sharp";
import { MailWorld } from "../agent-mail-world-test-support.js";
import type { Environment } from "../models.js";
import { NodeOutcomeUnknownError, NodeUnavailableError } from "../nodes/index.js";
import * as pictureRead from "../picture-read.js";
import { createEnvironment } from "../storage/index.js";
import type { CommandContext, CommandHandler } from "./context.js";
import { registrarFrom } from "./registry-contracts.js";
import { registerShownImageCommands } from "./registry-shown-images.js";
import { registerTranscriptMediaCommands } from "./registry-transcript-media.js";

type Shown = {
  images: Array<{
    index: number;
    path: string;
    markdown: string;
    file: string;
    width: number;
    note?: string;
  }>;
  refused: Array<{ index: number; path: string; reason: string }>;
};
type Image = Record<string, unknown> & { path: string };

const REMOTE = "bk_leaf";
let command: MailWorld;
let leaf: MailWorld;
let home: string;
let worktree: string;
let worktreeId: string;
let picture: Buffer;
let docker: (args: string[]) => Promise<{ stdout: string; stderr: string }>;
const link = {
  older: false,
  lost: false,
  available: true,
  /** Whether the summaries carry the machine's environments. */
  listed: true,
  /** What the machine does instead of running the command. */
  answer: undefined as (() => unknown) | undefined,
  calls: [] as string[],
};
const commands = new Map<string, CommandHandler>();
let homedir: ReturnType<typeof spyOn>;

registerShownImageCommands(
  registrarFrom((name, handler) => commands.set(name, handler)),
  { runContainerFileCopyCommand: ((_command: string, args: string[]) => docker(args)) as never },
);
registerTranscriptMediaCommands(
  registrarFrom((name, handler) => commands.set(name, handler)),
  (name) => commands.get(name),
);
commands.set("read_file_base64", async (args) =>
  (await fs.readFile(String(args.filePath))).toString("base64"),
);

const png = (background: string, width = 64) =>
  sharp({ create: { width, height: 32, channels: 3, background } })
    .png()
    .toBuffer();

async function put(file: string, bytes: Buffer | string = picture): Promise<string> {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, bytes);
  return file;
}

async function addWorktree(world: MailWorld, name: string, projectId = world.projectId) {
  const root = path.join(world.root, "worktrees", name);
  await fs.mkdir(root, { recursive: true });
  const environment = createEnvironment(projectId, { name, environmentType: "local" });
  environment.worktreePath = root;
  environment.status = "running";
  await world.storage.addEnvironment(environment);
  return { id: environment.id, root };
}

const checkoutOf = async (world: MailWorld) =>
  (await world.storage.getProject(world.projectId))!.localPath!;

function contextOf(world: MailWorld): CommandContext {
  return {
    storage: world.storage,
    nodes: {
      mode: () => "command",
      status: async () => ({ nodeId: "bk_command", mode: "command" }),
      link: () => null,
    },
    nodePortal: {
      summaries: async () => ({
        selfId: "bk_command",
        nodes: [
          {
            nodeId: REMOTE,
            view: { displayName: "Build box" },
            available: link.available,
            freshness: "current",
            loadedAt: 1,
            projects: [
              toNodeProjectSummary(
                REMOTE as BackendId,
                { ...(await leaf.storage.getProject(leaf.projectId))! },
                0,
              )!,
            ],
            environments: link.listed
              ? (await leaf.storage.loadEnvironments()).map((environment) => ({
                  ref: { backendId: REMOTE, environmentId: environment.id },
                  projectId: environment.projectId,
                }))
              : [],
          },
        ],
      }),
      invokeOnNode: async (input: { command: string; args: Record<string, unknown> }) => {
        link.calls.push(input.command);
        if (link.older) throw new Error(unknownBackendCommandMessage(input.command));
        if (link.lost) throw new NodeOutcomeUnknownError("lost");
        if (link.answer) return { outcome: "ok", result: link.answer() };
        return {
          outcome: "ok",
          result: await commands.get(input.command)!(input.args as never, contextOf(leaf)),
        };
      },
    },
  } as unknown as CommandContext;
}

async function show(images: Image[], conversation?: { id: string; projectId: string; c: string }) {
  const main = await command.main();
  return (await commands.get("show_coordinator_images")!(
    {
      scope: {
        projectId: conversation?.projectId ?? command.projectId,
        coordinatorId: conversation?.id ?? command.coordinatorId,
        conversationId: conversation?.c ?? main.conversationId!,
      },
      images,
    } as never,
    contextOf(command),
  )) as Shown;
}

async function refusal(image: Image): Promise<string> {
  const { images, refused } = await show([image]);
  expect(images).toEqual([]);
  expect(refused).toHaveLength(1);
  return refused[0]!.reason;
}

async function attachments(): Promise<string> {
  const main = await command.main();
  return command.storage.coordinators.coordinatorAttachmentDirectory(
    command.coordinatorId,
    main.conversationId!,
  );
}

beforeEach(async () => {
  command = await MailWorld.create();
  leaf = await MailWorld.create();
  for (const world of [command, leaf])
    await world.storage.updateProject(world.projectId, { gitUrl: "git@github.com:acme/site.git" });
  home = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "ork-shown-home-")));
  homedir = spyOn(os, "homedir").mockReturnValue(home);
  ({ id: worktreeId, root: worktree } = await addWorktree(command, "worker"));
  picture = await png("teal");
  docker = async () => {
    throw new Error("no container expected");
  };
  Object.assign(link, {
    older: false,
    lost: false,
    available: true,
    listed: true,
    answer: undefined,
    calls: [],
  });
});
afterEach(async () => {
  homedir.mockRestore();
  await command.close();
  await leaf.close();
  await fs.rm(home, { recursive: true, force: true });
});

describe("what a project's coordinator can show", () => {
  test("a worker's preview, copied so that it outlives the file and its environment", async () => {
    const source = await put(path.join(worktree, ".orkestrator/previews/shot 1.png"));
    const { images, refused } = await show([
      {
        path: ".orkestrator/previews/shot 1.png",
        environmentId: worktreeId,
        alt: "The [new] page",
      },
    ]);
    expect(refused).toEqual([]);
    const [shown] = images;
    expect(path.dirname(shown!.file)).toBe(await attachments());
    expect(shown!.markdown).toBe(
      `![The \\[new\\] page](${encodeURI(shown!.file).replaceAll("(", "%28").replaceAll(")", "%29")})`,
    );
    expect(shown).toMatchObject({ width: 64, height: 32 });

    await fs.writeFile(source, "changed");
    await command.storage.removeEnvironment(worktreeId);
    await fs.rm(worktree, { recursive: true });

    // Read the way the conversation reads it.
    const main = await command.main();
    const pinned = (await commands.get("transcript_media_pin")!(
      {
        environmentId: coordinatorRuntimeId(command.coordinatorId, main.conversationId!),
        logicalSessionKey: main.logicalSessionKey,
        messageId: "reply",
        path: decodeURI(shown!.markdown.slice(shown!.markdown.lastIndexOf("](") + 2, -1)),
      } as never,
      contextOf(command),
    )) as { dataBase64: string };
    expect(Buffer.from(pinned.dataBase64, "base64").equals(picture)).toBe(true);
  });

  test("the checkout, a worktree by its own path, an ordinary home folder and its own attachments", async () => {
    const checkout = await checkoutOf(command);
    await put(path.join(checkout, "docs/a.png"), await png("red"));
    const direct = await put(path.join(worktree, "b.png"), await png("blue"));
    await put(path.join(home, "Pictures/c.png"), await png("green"));
    const pasted = await command.storage.coordinators.writeCoordinatorAttachment(
      command.coordinatorId,
      (await command.main()).conversationId!,
      "paste.png",
      (await png("white")).toString("base64"),
    );
    const { images, refused } = await show([
      { path: "docs/a.png" },
      { path: path.join(checkout, "docs/a.png") },
      { path: direct },
      { path: "~/Pictures/c.png" },
      { path: path.join(home, "Pictures/c.png") },
      { path: pasted },
    ]);
    expect(refused).toEqual([]);
    expect(images.map((entry) => entry.path)).toHaveLength(6);
    // One copy per picture, however often and by whatever path it is named.
    expect(images[0]!.file).toBe(images[1]!.file);
    expect(images[3]!.file).toBe(images[4]!.file);
    expect(new Set(images.map((entry) => entry.file)).size).toBe(4);
    // The read-only side: nothing was written beside the sources.
    expect((await fs.readdir(worktree)).sort()).toEqual(["b.png"]);
    expect(await fs.readdir(path.join(home, "Pictures"))).toEqual(["c.png"]);
  });

  test("a side agent too, in its own conversation", async () => {
    await put(path.join(worktree, "a.png"));
    const side = await command.addSide();
    const { images } = await show([{ path: "a.png", environmentId: worktreeId }], {
      id: command.coordinatorId,
      projectId: command.projectId,
      c: side.conversationId!,
    });
    expect(images[0]!.file).toContain(side.conversationId!);
  });

  test("the good ones when others fail, each named with its reason", async () => {
    await put(path.join(worktree, "good.png"));
    await put(path.join(worktree, "notes.png"), "SECRET_TOKEN=abc123");
    const { images, refused } = await show([
      { path: "notes.png", environmentId: worktreeId },
      { path: "good.png", environmentId: worktreeId },
      { path: "gone.png", environmentId: worktreeId },
    ]);
    expect(images.map((entry) => entry.path)).toEqual(["good.png"]);
    expect(refused).toEqual([
      { index: 0, path: "notes.png", reason: pictureRead.NOT_A_PICTURE },
      { index: 2, path: "gone.png", reason: "There is no file at that path." },
    ]);
  });

  test("the same path from two workers, each answer saying which one it is for", async () => {
    const other = await addWorktree(command, "other-worker");
    await put(path.join(worktree, "shot.png"));
    const present = { path: "shot.png", environmentId: worktreeId };
    const missing = { path: "shot.png", environmentId: other.id };
    for (const [asked, shownAt, refusedAt] of [
      [[present, missing], 0, 1],
      [[missing, present], 1, 0],
    ] as const) {
      const { images, refused } = await show([...asked]);
      expect(images.map((entry) => entry.index)).toEqual([shownAt]);
      expect(refused.map((entry) => entry.index)).toEqual([refusedAt]);
    }
  });

  test("the good ones beside an entry that cannot be asked, and a blank description as none", async () => {
    await put(path.join(worktree, "good.png"));
    const { images, refused } = await show([
      { path: "  ", environmentId: worktreeId },
      { path: "good.png", environmentId: worktreeId, alt: "  " },
      { path: "good.png", environmentId: " " },
      { path: 7 as unknown as string },
    ]);
    expect(images).toMatchObject([
      { index: 1, markdown: expect.stringContaining("![good.png](") as unknown as string },
    ]);
    expect(refused).toEqual([
      { index: 0, path: "  ", reason: "Expected path to be a non-empty text." },
      { index: 2, path: "good.png", reason: "Expected environmentId to be a non-empty text." },
      { index: 3, path: "", reason: "Expected path to be a non-empty text." },
    ]);
  });

  test("a picture again while its conversation closes, without losing the earlier copy", async () => {
    await put(path.join(worktree, "a.png"));
    await put(path.join(worktree, "new.png"), await png("red"));
    const side = await command.addSide();
    const conversation = {
      id: command.coordinatorId,
      projectId: command.projectId,
      c: side.conversationId!,
    };
    const { images } = await show([{ path: "a.png", environmentId: worktreeId }], conversation);
    const { coordinators } = command.storage;
    const prepare = coordinators.prepareCoordinatorAttachmentDirectory.bind(coordinators);
    // Closed after the folder was prepared, and before the copy is confirmed.
    const closing = spyOn(coordinators, "prepareCoordinatorAttachmentDirectory").mockImplementation(
      async (...args) => {
        const directory = await prepare(...args);
        await coordinators.mutateCoordinatorWorkspace(command.projectId, (workspace) => ({
          ...workspace!,
          conversations: workspace!.conversations.map((entry) =>
            entry.id === conversation.c ? { ...entry, closedAt: new Date().toISOString() } : entry,
          ),
        }));
        return directory;
      },
    );
    try {
      for (const name of ["a.png", "new.png"]) {
        await coordinators.mutateCoordinatorWorkspace(command.projectId, (workspace) => ({
          ...workspace!,
          conversations: workspace!.conversations.map((entry) => {
            if (entry.id !== conversation.c) return entry;
            const { closedAt: _closedAt, ...reopened } = entry;
            return reopened;
          }),
        }));
        const again = await show([{ path: name, environmentId: worktreeId }], conversation);
        expect(again.refused).toHaveLength(1);
      }
    } finally {
      closing.mockRestore();
    }
    // The earlier reply's copy stays; the one made for a closed conversation does not.
    expect(await fs.readdir(path.dirname(images[0]!.file))).toEqual([
      path.basename(images[0]!.file),
    ]);
    expect((await fs.readFile(images[0]!.file)).equals(picture)).toBe(true);
  });

  test("a picture over the limit, reduced and said to be", async () => {
    const wide = sharp({ create: { width: 9000, height: 5000, channels: 3, background: "teal" } });
    await put(path.join(worktree, "wide.png"), await wide.png().toBuffer());
    const { images } = await show([{ path: "wide.png", environmentId: worktreeId }]);
    expect(images[0]!.note).toContain("Reduced to fit the size limit: from 9000 × 5000");
    expect(images[0]!.file).toEndWith(".webp");
  });

  test("no more than ten in one call", async () => {
    await expect(show(Array.from({ length: 11 }, () => ({ path: "a.png" })))).rejects.toThrow(
      "Name 1 to 10 pictures",
    );
  });
});

describe("what is refused", () => {
  test("Orkestrator's data, hidden places and places for keys, by path and through a link", async () => {
    const dataDir = command.storage.getDataDir();
    const inData = await put(path.join(dataDir, "secret.png"));
    const homeData = await put(path.join(home, "orkestrator-v2/workspaces/other/a.png"));
    const keys = await put(path.join(home, ".ssh/id.png"));
    const hidden = await put(path.join(home, "Pictures/.private/a.png"));
    const hiddenFile = await put(path.join(home, "Pictures/.a.png"));
    for (const target of [homeData, keys, hidden, hiddenFile])
      expect(await refusal({ path: target })).toContain("not open to pictures");
    expect(await refusal({ path: inData })).toContain("Pictures come from");
    for (const [index, target] of [homeData, keys, hidden, inData].entries()) {
      const alias = path.join(home, `Pictures/alias-${index}.png`);
      await fs.symlink(target, alias);
      expect(await refusal({ path: alias })).toMatch(/not open to pictures|Pictures come from/);
    }
    // A folder that leads there, and the same answer when nothing is there.
    await fs.symlink(path.join(home, ".ssh"), path.join(home, "Pictures/folder"));
    expect(await refusal({ path: "~/Pictures/folder/id.png" })).toContain("not open to pictures");
    expect(await refusal({ path: "~/.ssh/missing.png" })).toBe(await refusal({ path: keys }));
  });

  test("the data directory inside the home, when it is not a hidden one", async () => {
    const dataDir = await put(path.join(home, "ork-data/a.png")).then(path.dirname);
    const real = command.storage.getDataDir.bind(command.storage);
    const spy = spyOn(command.storage, "getDataDir").mockReturnValue(dataDir);
    try {
      expect(await refusal({ path: "~/ork-data/a.png" })).toContain("not open to pictures");
      expect(await refusal({ path: "~/ORK-DATA/a.png" })).toContain("not open to pictures");
    } finally {
      spy.mockRestore();
    }
    expect(real()).not.toBe(dataDir);
  });

  test("a link in a worktree or checkout that leads out of it, even to a place that is allowed", async () => {
    const outside = await put(path.join(home, "Pictures/a.png"));
    await fs.symlink(outside, path.join(worktree, "out.png"));
    await fs.symlink(path.join(home, "Pictures"), path.join(await checkoutOf(command), "pics"));
    await put(path.join(worktree, "real/in.png"));
    await fs.symlink("real/in.png", path.join(worktree, "in.png"));
    const leaves = "leads outside the folder";
    expect(await refusal({ path: "out.png", environmentId: worktreeId })).toContain(leaves);
    expect(await refusal({ path: path.join(worktree, "out.png") })).toContain(leaves);
    expect(await refusal({ path: "pics/a.png" })).toContain(leaves);
    expect(await refusal({ path: "../../x.png", environmentId: worktreeId })).toContain("outside");
    // One that stays inside is an ordinary file of the workspace.
    expect((await show([{ path: "in.png", environmentId: worktreeId }])).images).toHaveLength(1);
  });

  test("a worktree whose own folder, or one above it, was replaced by a link", async () => {
    const outside = path.join(home, "Pictures/moved");
    const inside = await put(path.join(worktree, "a.png"));
    await fs.mkdir(path.dirname(outside), { recursive: true });
    await fs.rename(worktree, outside);
    await fs.symlink(outside, worktree);
    const replaced = "replaced by a link";
    expect(await refusal({ path: "a.png", environmentId: worktreeId })).toContain(replaced);
    expect(await refusal({ path: inside })).toContain(replaced);

    // A protected place does not become the workspace either.
    const keys = path.dirname(await put(path.join(home, ".ssh/a.png")));
    await fs.rm(worktree);
    await fs.symlink(keys, worktree);
    expect(await refusal({ path: "a.png", environmentId: worktreeId })).toContain(replaced);

    await fs.rm(worktree);
    await fs.rename(outside, worktree);
    const parent = path.dirname(worktree);
    await fs.rename(parent, `${parent}-moved`);
    await fs.symlink(`${parent}-moved`, parent);
    expect(await refusal({ path: "a.png", environmentId: worktreeId })).toContain(replaced);
  });

  test("a checkout replaced by a link to a protected place", async () => {
    const checkout = await checkoutOf(command);
    const keys = path.dirname(await put(path.join(home, ".ssh/a.png")));
    await fs.rename(checkout, `${checkout}-moved`);
    await fs.symlink(keys, checkout);
    expect(await refusal({ path: "a.png" })).toContain("not open to pictures");
  });

  test("a write or read through an attachment folder that became a link", async () => {
    await put(path.join(worktree, "a.png"));
    const directory = await attachments();
    const outside = path.join(home, "Pictures");
    await put(path.join(outside, "own.png"));
    for (const linked of [directory, path.dirname(directory)]) {
      await fs.rm(linked, { recursive: true, force: true });
      await fs.mkdir(path.dirname(linked), { recursive: true });
      await fs.symlink(outside, linked);
      expect(await refusal({ path: "a.png", environmentId: worktreeId })).toContain(
        "could not be read or saved",
      );
      expect(await refusal({ path: path.join(directory, "own.png") })).toContain(
        "replaced by a link",
      );
      expect(await fs.readdir(outside)).toEqual(["own.png"]);
      await fs.rm(linked);
    }
    expect((await show([{ path: "a.png", environmentId: worktreeId }])).images).toHaveLength(1);
  });

  test("the folder a place for keys resolves to, asked for by its own name", async () => {
    await put(path.join(home, "Vault/id.png"));
    await put(path.join(home, "Pictures/a.png"));
    await fs.symlink(path.join(home, "Vault"), path.join(home, ".ssh"));
    expect(await refusal({ path: "~/Vault/id.png" })).toContain("not open to pictures");
    expect((await show([{ path: "~/Pictures/a.png" }])).images).toHaveLength(1);
  });

  test("the home folder once the user turned that off, for a project's main and side agents", async () => {
    await put(path.join(home, "Pictures/a.png"));
    await put(path.join(await checkoutOf(command), "b.png"));
    const side = await command.addSide();
    const main = await command.main();
    const allowed = spyOn(command.storage, "orkestratorHomeAccessAllowed");
    try {
      for (const c of [main.conversationId!, side.conversationId!]) {
        const ask = () =>
          show([{ path: "~/Pictures/a.png" }, { path: "b.png" }], {
            id: command.coordinatorId,
            projectId: command.projectId,
            c,
          });
        allowed.mockResolvedValue(false);
        const { images, refused } = await ask();
        expect(images.map((entry) => entry.path)).toEqual(["b.png"]);
        expect(refused[0]!.reason).toContain("Home folder access is disabled");
        allowed.mockResolvedValue(true);
        expect((await ask()).refused).toEqual([]);
      }
    } finally {
      allowed.mockRestore();
    }
  });

  test("a second name for a file, a folder, Git's own files and paths outside the home", async () => {
    const outside = await put(path.join(home, "Pictures/a.png"));
    await fs.link(outside, path.join(worktree, "hard.png"));
    await put(path.join(await checkoutOf(command), ".git/a.png"));
    expect(await refusal({ path: "hard.png", environmentId: worktreeId })).toContain("one name");
    expect(await refusal({ path: "~/Pictures" })).toContain("That is a folder");
    expect(await refusal({ path: ".git/a.png" })).toContain("Git's own folder");
    expect(await refusal({ path: "/etc/hosts" })).toContain("Pictures come from");
    expect(await refusal({ path: "~someone/a.png" })).toContain("Pictures come from");
    expect(await refusal({ path: "/workspace/a.png" })).toContain("environmentId");
  });

  test("a file swapped for a link after it was checked", async () => {
    const outside = await put(path.join(home, "Documents/private.png"), await png("red"));
    const target = await fs.realpath(await put(path.join(worktree, "a.png")));
    const lstat = fs.lstat.bind(fs);
    const swapped = spyOn(fs, "lstat").mockImplementation((async (
      ...args: Parameters<typeof fs.lstat>
    ) => {
      const stats = await lstat(...args);
      if (args[0] === target && !stats.isSymbolicLink()) {
        await fs.rm(target);
        await fs.symlink(outside, target);
      }
      return stats;
    }) as never);
    try {
      expect(await refusal({ path: "a.png", environmentId: worktreeId })).toContain(
        "could not be read safely",
      );
    } finally {
      swapped.mockRestore();
    }
    expect((await fs.lstat(target)).isSymbolicLink()).toBe(true);
  });

  test("an environment and a worktree of another project", async () => {
    const other = await addWorktree(command, "other", "project-other");
    await put(path.join(other.root, "a.png"));
    expect(await refusal({ path: "a.png", environmentId: other.id })).toContain("another project");
    expect(await refusal({ path: path.join(other.root, "a.png") })).toContain("Pictures come from");
  });

  test("a call for a conversation that is not open", async () => {
    await expect(
      show([{ path: "a.png" }], {
        id: command.coordinatorId,
        projectId: command.projectId,
        c: "x",
      }),
    ).rejects.toThrow("Coordinator identity is unavailable");
  });
});

describe("a container environment", () => {
  async function container(status: Environment["status"]) {
    const { id } = await addWorktree(command, "boxed");
    await command.storage.updateEnvironment(id, {
      environmentType: "containerized",
      containerId: "container-1",
      worktreePath: undefined,
      status,
    } as Partial<Environment>);
    return id;
  }

  test("is read inside it, below /workspace only", async () => {
    const environmentId = await container("running");
    const calls: string[][] = [];
    docker = async (args) => {
      calls.push(args);
      return { stdout: `${picture.toString("base64")}\n`, stderr: "" };
    };
    const { images } = await show([
      { path: ".orkestrator/previews/a.png", environmentId },
      { path: "/workspace/b.png", environmentId },
    ]);
    expect(images).toHaveLength(2);
    expect(calls.map((args) => args.at(-3)).sort()).toEqual([
      "/workspace/.orkestrator/previews/a.png",
      "/workspace/b.png",
    ]);
    expect(calls[0]!.slice(0, 2)).toEqual(["exec", "container-1"]);
    for (const target of ["/etc/passwd", "../etc/passwd", "/workspace/.git/a.png"])
      expect(await refusal({ path: target, environmentId })).toMatch(/\/workspace|Git's own/);
    expect(calls).toHaveLength(2);
  });

  test("refuses a file with a second name, by the script that runs in it", async () => {
    const environmentId = await container("running");
    const root = await fs.realpath(await fs.mkdtemp(path.join(home, "container-")));
    const outside = await put(path.join(home, "outside.png"));
    await put(path.join(root, "a.png"));
    await fs.link(outside, path.join(root, "hard.png"));
    docker = async (args) => {
      const [script, ...rest] = args.slice(args.indexOf("-e") + 1);
      const inRoot = rest.map((value) => value.replace(/^\/workspace(?=\/|$)/, root));
      const child = Bun.spawn([process.execPath, "-e", script!, ...inRoot], {
        stdout: "pipe",
        stderr: "pipe",
      });
      const [stdout, stderr, exitCode] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ]);
      if (exitCode !== 0) throw new CommandFailedError("failed", { stderr, exitCode });
      return { stdout, stderr };
    };
    expect(await refusal({ path: "hard.png", environmentId })).toContain("one name");
    expect((await show([{ path: "a.png", environmentId }])).images).toHaveLength(1);
  });

  test("gives a reason of its own, never what the container printed", async () => {
    const environmentId = await container("running");
    const fail = (stderr: string) => {
      docker = async () => {
        throw new CommandFailedError("failed", { stderr, exitCode: 1 });
      };
    };
    fail("Symbolic-link attachments are not allowed");
    expect(await refusal({ path: "a.png", environmentId })).toContain("Links are not followed");
    fail("ENOENT: /workspace/secret-name");
    expect(await refusal({ path: "a.png", environmentId })).toBe(
      "There is no picture file that can be read at that path in the container.",
    );
  });

  test("has to be running", async () => {
    const environmentId = await container("stopped");
    expect(await refusal({ path: "a.png", environmentId })).toContain("boxed is not running");
  });
});

describe("a connected machine", () => {
  test("its environment and its checkout, under the same rules", async () => {
    const remote = await addWorktree(leaf, "remote-worker");
    await put(path.join(remote.root, "a.png"));
    await put(path.join(remote.root, "notes.png"), "SECRET_TOKEN=abc123");
    await fs.symlink(await put(path.join(home, "Pictures/x.png")), path.join(remote.root, "l.png"));
    await put(path.join(await checkoutOf(leaf), "b.png"), await png("red"));
    const { images, refused } = await show([
      { path: "a.png", nodeId: REMOTE, environmentId: remote.id },
      { path: "b.png", nodeId: REMOTE },
      { path: "notes.png", nodeId: REMOTE, environmentId: remote.id },
      { path: "l.png", nodeId: REMOTE, environmentId: remote.id },
      // Its home folder is not a source, only the project's own places there.
      { path: path.join(home, "Pictures/x.png"), nodeId: REMOTE },
    ]);
    expect(images.map((entry) => entry.path)).toEqual(["a.png", "b.png"]);
    for (const { file } of images) expect(path.dirname(file)).toBe(await attachments());
    expect(refused.map((entry) => entry.reason)).toEqual([
      pictureRead.NOT_A_PICTURE,
      expect.stringContaining("leads outside"),
      expect.stringContaining("outside the workspace"),
    ]);
  });

  test("one that is too old, away or silent says so for every picture and stops there", async () => {
    link.older = true;
    expect(await refusal({ path: "a.png", nodeId: REMOTE })).toContain(
      "Orkestrator on Build box is too old to show pictures from there; it must be updated first",
    );
    Object.assign(link, { older: false, lost: true });
    expect(await refusal({ path: "a.png", nodeId: REMOTE })).toContain("Build box did not answer");
    Object.assign(link, { lost: false, available: false, calls: [] });
    expect(await refusal({ path: "a.png", nodeId: REMOTE })).toContain("is not connected");
    expect(link.calls).toEqual([]);
  });

  test("a file it calls a picture is checked again here before it is kept", async () => {
    link.answer = () => ({
      status: "ok",
      contentBase64: Buffer.from("SECRET_TOKEN=abc123").toString("base64"),
    });
    expect(await refusal({ path: "a.png", nodeId: REMOTE })).toBe(pictureRead.NOT_A_PICTURE);
    expect(await fs.readdir(await attachments()).catch(() => [])).toEqual([]);
  });

  test("an unexpected failure there is not repeated to the coordinator", async () => {
    link.answer = () => {
      throw new Error("EIO: /secret/path");
    };
    expect(await refusal({ path: "a.png", nodeId: REMOTE })).toBe(
      "The picture could not be read or saved; try again.",
    );
    link.answer = () => {
      throw new NodeUnavailableError("gone");
    };
    expect(await refusal({ path: "a.png", nodeId: REMOTE })).toBe(
      "Build box is not connected; try again when it is.",
    );
  });

  test("this machine's own id is this machine", async () => {
    await put(path.join(worktree, "a.png"));
    const { images } = await show([
      { path: "a.png", environmentId: worktreeId, nodeId: "bk_command" },
    ]);
    expect(images).toHaveLength(1);
    expect(link.calls).toEqual([]);
  });
});

describe("Orkestrator, the top-level coordinator", () => {
  async function orkestrator() {
    const { workspace } = await command.coordinator.ensure(ORKESTRATOR_WORKSPACE_ID);
    const main = coordinatorMainConversation(workspace)!;
    await command.coordinator.assignConversationAgent(ORKESTRATOR_WORKSPACE_ID, main.id, "codex");
    return { id: workspace.id, projectId: ORKESTRATOR_WORKSPACE_ID, c: main.id };
  }
  const KEY = "github.com/acme/site";

  test("shows a listed project's pictures on both machines, and its home folder's", async () => {
    const conversation = await orkestrator();
    const remote = await addWorktree(leaf, "remote-worker");
    await put(path.join(remote.root, "a.png"), await png("red"));
    await put(path.join(worktree, "b.png"), await png("blue"));
    await put(path.join(await checkoutOf(command), "c.png"), await png("green"));
    await put(path.join(await checkoutOf(leaf), "d.png"), await png("white"));
    await put(path.join(home, "Pictures/e.png"), await png("black"));
    const { images, refused } = await show(
      [
        { path: "a.png", nodeId: REMOTE, environmentId: remote.id },
        { path: "b.png", environmentId: worktreeId },
        { path: "c.png", project: KEY },
        { path: "d.png", project: KEY, nodeId: REMOTE },
        { path: "~/Pictures/e.png" },
        { path: path.join(worktree, "b.png") },
      ],
      conversation,
    );
    expect(refused).toEqual([]);
    expect(images.map((entry) => path.basename(entry.path))).toEqual([
      "a.png",
      "b.png",
      "c.png",
      "d.png",
      "e.png",
      "b.png",
    ]);
    for (const { file } of images) expect(file).toContain(conversation.c);
  });

  test("only projects its machine filter shows, and no home folder once the user turned that off", async () => {
    const conversation = await orkestrator();
    const remote = await addWorktree(leaf, "remote-worker");
    await put(path.join(remote.root, "a.png"));
    await put(path.join(home, "Pictures/e.png"));
    const hidden = await addWorktree(command, "hidden", "project-other");
    await put(path.join(hidden.root, "a.png"));
    await command.storage.coordinators.mutateCoordinatorWorkspace(
      ORKESTRATOR_WORKSPACE_ID,
      (workspace) => ({
        ...workspace!,
        conversations: workspace!.conversations.map((entry) => ({
          ...entry,
          homeMachineFilter: ["bk_command"],
        })),
      }),
    );
    spyOn(command.storage, "orkestratorHomeAccessAllowed").mockResolvedValue(false);
    const { images, refused } = await show(
      [
        { path: "a.png", nodeId: REMOTE, environmentId: remote.id },
        { path: "a.png", environmentId: hidden.id },
        { path: "a.png", project: "github.com/acme/unknown" },
        { path: "~/Pictures/e.png" },
        { path: "/home/someone/a.png", nodeId: REMOTE },
      ],
      conversation,
    );
    expect(images).toEqual([]);
    expect(refused.map((entry) => entry.reason)).toEqual([
      expect.stringContaining("list_visible_projects"),
      expect.stringContaining("list_visible_projects"),
      expect.stringContaining("list_visible_projects"),
      expect.stringContaining("Home folder access is disabled"),
      expect.stringContaining("Another machine's home folder"),
    ]);
  });

  test("an environment its machine's summary does not list, once its project is named", async () => {
    const conversation = await orkestrator();
    const remote = await addWorktree(leaf, "new-worker");
    const foreign = await addWorktree(leaf, "foreign", "project-other");
    await put(path.join(remote.root, "a.png"));
    await put(path.join(foreign.root, "a.png"));
    link.listed = false;
    const { images, refused } = await show(
      [
        { path: "a.png", nodeId: REMOTE, environmentId: remote.id, project: KEY },
        { path: "a.png", nodeId: REMOTE, environmentId: foreign.id, project: KEY },
        { path: "a.png", nodeId: REMOTE, environmentId: remote.id },
      ],
      conversation,
    );
    expect(images.map((entry) => entry.index)).toEqual([0]);
    expect(refused.map((entry) => entry.reason)).toEqual([
      expect.stringContaining("another project"),
      expect.stringContaining("its project key too"),
    ]);
  });

  test("its home folder's pictures while the project list cannot be read", async () => {
    const conversation = await orkestrator();
    await put(path.join(home, "Pictures/e.png"));
    const inWorktree = await put(path.join(worktree, "b.png"));
    const profile = spyOn(command.storage.previewServices, "getBackendProfile").mockRejectedValue(
      new Error("unreadable /secret/profile"),
    );
    try {
      const { images, refused } = await show(
        [
          { path: "~/Pictures/e.png" },
          { path: "a.png", project: KEY, nodeId: REMOTE },
          { path: "b.png", environmentId: worktreeId },
          { path: inWorktree },
        ],
        conversation,
      );
      expect(images.map((entry) => entry.index)).toEqual([0]);
      expect(refused.map((entry) => entry.index)).toEqual([1, 2, 3]);
      for (const { reason } of refused) expect(reason).toContain("project list could not be read");
    } finally {
      profile.mockRestore();
    }
  });

  test("one that is too old or silent is named as such through the machine list too", async () => {
    const conversation = await orkestrator();
    const reason = async () => {
      const { images, refused } = await show(
        [{ path: "a.png", project: KEY, nodeId: REMOTE }],
        conversation,
      );
      expect(images).toEqual([]);
      return refused[0]!.reason;
    };
    link.older = true;
    expect(await reason()).toContain(
      "Orkestrator on Build box is too old to show pictures from there; it must be updated first",
    );
    Object.assign(link, { older: false, lost: true });
    expect(await reason()).toContain("Build box did not answer");
    expect(link.calls).toEqual(["read_node_image", "read_node_image"]);
  });

  test("the home switch is asked before each picture, also one that had to wait", async () => {
    const conversation = await orkestrator();
    await put(path.join(home, "Pictures/a.png"));
    let allowed = true;
    const access = spyOn(command.storage, "orkestratorHomeAccessAllowed").mockImplementation(
      async () => allowed,
    );
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const enterSlot = pictureRead.withPictureSlot;
    const held = [enterSlot(() => gate), enterSlot(() => gate)];
    let joined!: () => void;
    const queued = new Promise<void>((resolve) => (joined = resolve));
    const slots = spyOn(pictureRead, "withPictureSlot").mockImplementation(((
      work: () => Promise<unknown>,
    ) => {
      const run = enterSlot(work);
      joined();
      return run;
    }) as typeof enterSlot);
    try {
      const asked = show([{ path: "~/Pictures/a.png" }], conversation);
      // Both slots are held, so the call waits in the queue once it has joined
      // it. A call that ends before that fails the assertions below.
      await Promise.race([queued, asked]);
      expect(access).not.toHaveBeenCalled();
      allowed = false;
      release();
      const { images, refused } = await asked;
      expect(images).toEqual([]);
      expect(refused[0]!.reason).toContain("Home folder access is disabled");

      // One call, allowed for its first picture only.
      allowed = true;
      access.mockResolvedValueOnce(true).mockResolvedValue(false);
      const twice = await show(
        [{ path: "~/Pictures/a.png" }, { path: "~/Pictures/a.png" }],
        conversation,
      );
      expect(twice.images).toHaveLength(1);
      expect(twice.refused).toHaveLength(1);
    } finally {
      release();
      await Promise.all(held);
      slots.mockRestore();
      access.mockRestore();
    }
  });

  test("its side conversation has the home folder only", async () => {
    const conversation = await orkestrator();
    const snapshot = await command.coordinator.createConversation(ORKESTRATOR_WORKSPACE_ID);
    const side = snapshot.workspace.conversations.find((entry) => entry.role === "side")!;
    await command.coordinator.assignConversationAgent(ORKESTRATOR_WORKSPACE_ID, side.id, "codex");
    await put(path.join(home, "Pictures/e.png"));
    await put(path.join(worktree, "b.png"));
    const { images, refused } = await show(
      [{ path: "~/Pictures/e.png" }, { path: "b.png", environmentId: worktreeId }],
      { ...conversation, c: side.id },
    );
    expect(images).toHaveLength(1);
    expect(refused[0]!.reason).toContain("Orkestrator's main conversation");
  });
});

test("the copies go with their project's coordinator", async () => {
  await put(path.join(worktree, "a.png"));
  const { images } = await show([{ path: "a.png", environmentId: worktreeId }]);
  await fs.access(images[0]!.file);
  await command.storage.coordinators.deleteCoordinatorByProject(command.projectId);
  await expect(fs.access(images[0]!.file)).rejects.toThrow();
});
