import { afterEach, beforeEach, expect, test } from "bun:test";
import { promises as fs } from "node:fs";
import path from "node:path";
import { MailWorld } from "../agent-mail-world-test-support.js";
import { runCommand } from "../shell.js";
import type { CommandContext } from "./context.js";
import { createCommandRegistry } from "./registry.js";
import { CONTAINER_PINNED_ATTACHMENT_WRITE } from "./files.js";

let world: MailWorld;
let root: string;
let environmentId: string;
const bytes = Buffer.from([0, 128, 255, 5]);

beforeEach(async () => {
  world = await MailWorld.create();
  root = await fs.realpath(path.join(world.root, "checkout"));
  environmentId = (await world.addEnvironment("upload")).environmentId;
  await world.storage.updateEnvironment(environmentId, { worktreePath: root, status: "running" });
});

afterEach(async () => {
  await world.close();
});

async function upload(
  filename: string,
  id = environmentId,
  execute = runCommand,
  base64Data = bytes.toString("base64"),
) {
  const commands = createCommandRegistry({ containerFileCopy: { runCommand: execute } });
  const context = {
    storage: world.storage,
    runtime: { environments: { fence: { beginMutation: () => () => undefined } } },
  } as unknown as CommandContext;
  return (await commands.get("upload_prompt_file")!(
    { environmentId: id, filename, base64Data },
    context,
  )) as { name: string; path: string; relativePath?: string };
}

test("repeated client filenames get distinct Git-excluded workspace copies with exact bytes", async () => {
  const first = await upload("my notes.bin");
  const second = await upload("my notes.bin");
  expect(first.name).toBe("my-notes.bin");
  expect(first.path).not.toBe(second.path);
  for (const saved of [first, second]) {
    expect(saved.relativePath).toMatch(
      /^\.orkestrator\/prompt-attachments\/[\da-f-]+\/my-notes\.bin$/,
    );
    expect(saved.path).toBe(path.join(root, saved.relativePath!));
    expect(await fs.readFile(saved.path)).toEqual(bytes);
    await runCommand("git", ["check-ignore", "--quiet", "--", saved.relativePath!], { cwd: root });
  }
});

test("a repo overriding the Git exclusion refuses the upload before writing", async () => {
  await fs.writeFile(path.join(root, ".gitignore"), "!.orkestrator/\n!.orkestrator/**\n");
  await expect(upload("secret.txt")).rejects.toThrow("not Git-excluded");
  expect(await fs.readdir(root)).not.toContain(".orkestrator");
});

test("no caller path, malformed data, oversized payload or redirected upload", async () => {
  await expect(upload("../escape")).rejects.toThrow("filename");
  await expect(upload("bad", environmentId, runCommand, "%")).rejects.toThrow("base64");
  await expect(
    upload("big", environmentId, runCommand, "A".repeat(12 * 1024 * 1024)),
  ).rejects.toThrow("exceeds");
  const outside = path.join(world.root, "outside");
  await fs.mkdir(outside);
  await fs.symlink(outside, path.join(root, ".orkestrator"));
  await expect(upload("notes.txt")).rejects.toThrow();
  expect(await fs.readdir(outside)).toEqual([]);
});

test("a coordinator upload is private to the conversation, outside the checkout", async () => {
  const actor = await world.main();
  const saved = await upload("requirements.md", actor.environmentId);
  expect(path.dirname(saved.path)).toBe(
    await fs.realpath(
      world.storage.coordinators.coordinatorAttachmentDirectory(
        world.coordinatorId,
        actor.conversationId!,
      ),
    ),
  );
  expect(saved.relativePath).toBeUndefined();
  expect(await fs.readFile(saved.path)).toEqual(bytes);
  expect(await fs.readdir(root)).not.toContain(".orkestrator");
});

test("container checks Git and runs the pinned writer on the owning container via stdin", async () => {
  await world.storage.updateEnvironment(environmentId, {
    environmentType: "containerized",
    containerId: "leaf-worker",
  });
  // Substitute a real checkout for /workspace and execute the actual scripts.
  const execute: typeof runCommand = async (program, args = [], options) => {
    expect(program).toBe("docker");
    if (args[1] === "-w") {
      expect(args.slice(0, 4)).toEqual(["exec", "-w", "/workspace", "leaf-worker"]);
      return runCommand(args[4]!, args.slice(5), { ...options, cwd: root });
    }
    expect(args.slice(0, 7)).toEqual([
      "exec",
      "-i",
      "leaf-worker",
      "node",
      "-e",
      CONTAINER_PINNED_ATTACHMENT_WRITE,
      "/workspace",
    ]);
    return runCommand("node", ["-e", args[5]!, root, ...args.slice(7)], options);
  };
  const saved = await upload("data.csv", environmentId, execute);
  expect(saved.path).toBe("/workspace/" + saved.relativePath);
  expect(await fs.readFile(path.join(root, saved.relativePath!))).toEqual(bytes);
  await runCommand("git", ["check-ignore", "--quiet", "--", saved.relativePath!], { cwd: root });
});
