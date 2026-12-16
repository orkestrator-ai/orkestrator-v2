import { afterEach, beforeEach, expect, test } from "bun:test";
import { link, mkdtemp, rm, stat, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { TRANSCRIPT_MEDIA_PIN_COMMAND } from "@orkestrator/protocol/transcript-media-pins";
import { createEnvironment, StorageService } from "../storage/service.js";
import {
  pipelineSnapshot,
  savePipeline,
  stageSession,
} from "../build-pipeline/pipeline-worker-mail-test-support.js";
import { transcriptFingerprint } from "../build-pipeline/service-helpers.js";
import type { CommandContext } from "./context.js";
import { createCommandRegistry } from "./registry.js";

const commands = createCommandRegistry();
const png =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
let dir: string;
let file: string;
let storage: StorageService;
let context: CommandContext;
let environmentId: string;

beforeEach(async () => {
  dir = await mkdtemp("/tmp/ork-stage-image-");
  storage = new StorageService(path.join(dir, "data"));
  await storage.init();
  const environment = createEnvironment("project", { environmentType: "local" });
  environmentId = environment.id;
  environment.worktreePath = path.join(dir, "worktrees", "one");
  await storage.addEnvironment(environment);
  context = { storage, worktreeDir: path.join(dir, "worktrees") } as CommandContext;
  file = path.join(dir, "m.png");
  await writeFile(file, Buffer.from(png, "base64"));
});

afterEach(async () => {
  storage.close();
  await rm(dir, { recursive: true, force: true });
});

function viewed(filename: string) {
  return {
    type: "image",
    imageSource: "viewed",
    content: path.basename(filename),
    filename,
    fileUrl: `file://${filename}`,
  };
}

async function checkpoint(parts: unknown[], at: number, role = "assistant") {
  const session = stageSession("build", { key: "worker" });
  session.startedAt = new Date(at - 10000).toISOString();
  const pipeline = pipelineSnapshot(environmentId, "project", [session]);
  const messages = [
    { id: "prompt", role: "user", content: "fixture" },
    { id: "row", role, parts, createdAt: new Date(at).toISOString() },
  ];
  const result = await storage.commitBuildPipelineTranscript({
    pipelineId: pipeline.id,
    sessionKey: session.sessionKey,
    sdkSessionId: session.sdkSessionId,
    messages,
    revision: 1,
    fingerprint: transcriptFingerprint(messages),
  });
  if (result.status !== "staged") throw new Error("failed to stage");
  session.transcript = result.reference;
  session.messageRevision = 1;
  session.messagesFingerprint = result.fingerprint;
  await savePipeline(storage, pipeline);
  return {
    environmentId,
    logicalSessionKey: session.sessionKey,
    messageId: "row",
    path: file,
    pipelineMessageIndex: 1,
  };
}

async function pin(input: Record<string, unknown>) {
  return commands.get(TRANSCRIPT_MEDIA_PIN_COMMAND)!(input, context);
}

test("a local pipeline can pin its exact image read and reopen it after the file is gone", async () => {
  const input = await checkpoint([viewed(file)], (await stat(file)).ctimeMs);
  await expect(
    commands.get("read_file_base64")!({ filePath: file }, context) as Promise<unknown>,
  ).rejects.toThrow("outside");
  await expect(pin({ ...input, pipelineMessageIndex: undefined })).rejects.toThrow("outside");
  await expect(pin({ ...input, messageId: "other" })).rejects.toThrow();
  await expect(pin({ ...input, pipelineMessageIndex: 0 })).rejects.toThrow();
  await expect(
    pin({ ...input, logicalSessionKey: input.logicalSessionKey + "-other" }),
  ).rejects.toThrow();
  const sibling = path.join(dir, "other.png");
  await writeFile(sibling, Buffer.from(png, "base64"));
  await expect(pin({ ...input, path: sibling })).rejects.toThrow();
  const other = createEnvironment("project", { environmentType: "local" });
  await storage.addEnvironment(other);
  await expect(pin({ ...input, environmentId: other.id })).rejects.toThrow("unavailable");
  const result = await pin(input);
  expect(result).toMatchObject({ status: "pinned", dataBase64: png });
  await rm(file);
  expect(await pin(input)).toEqual(result);
  await expect(pin({ ...input, pipelineMessageIndex: undefined })).rejects.toThrow("outside");
});

test("a later reuse of a temporary filename is refused before the first pin", async () => {
  const input = await checkpoint([viewed(file)], (await stat(file)).ctimeMs - 1000);
  await expect(pin(input)).rejects.toThrow("unavailable");
});

test("a file that predates the stage cannot supply its image preview", async () => {
  const input = await checkpoint([viewed(file)], (await stat(file)).ctimeMs + 20000);
  await expect(pin(input)).rejects.toThrow("unavailable");
});

test("attachments, Markdown, symlinks, hard links and disguised files cannot grant reads", async () => {
  const alias = path.join(dir, "alias.png");
  const hard = path.join(dir, "hard.png");
  const fake = path.join(dir, "fake.png");
  const attachment = path.join(dir, "attachment.png");
  await symlink(file, alias);
  await link(file, hard);
  await writeFile(fake, "plain text");
  await writeFile(attachment, Buffer.from(png, "base64"));
  const input = await checkpoint(
    [
      { type: "text", content: `![shot](${attachment})` },
      { ...viewed(attachment), imageSource: "attachment" },
      viewed(alias),
      viewed(hard),
      viewed(fake),
    ],
    (await stat(attachment)).ctimeMs + 100,
  );
  for (const candidate of [attachment, alias, hard, fake]) {
    await expect(pin({ ...input, path: candidate })).rejects.toThrow();
  }
});

test("a container stage cannot grant a read of a host file with the same path", async () => {
  const input = await checkpoint([viewed(file)], (await stat(file)).ctimeMs);
  await storage.updateEnvironment(environmentId, {
    environmentType: "containerized",
    containerId: "fixture",
  });
  await expect(pin(input)).rejects.toThrow("outside");
  await expect(pin({ ...input, containerId: "fixture" })).rejects.toThrow(
    "outside the container workspace",
  );
});

test("a user row is never a provider read", async () => {
  const input = await checkpoint([viewed(file)], (await stat(file)).ctimeMs, "user");
  await expect(pin(input)).rejects.toThrow("unavailable");
});
