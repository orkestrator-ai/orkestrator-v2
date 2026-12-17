import { afterEach, beforeEach, expect, test } from "bun:test";
import { link, mkdir, mkdtemp, rm, stat, symlink, writeFile } from "node:fs/promises";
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
import { readPipelineImage } from "./pipeline-image-read.js";
import { createCommandRegistry } from "./registry.js";

const commands = createCommandRegistry();
const png =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
let dir: string;
let file: string;
let storage: StorageService;
let context: CommandContext;
let environmentId: string;
/** The last checkpoint's pipeline and stage, for tests that alter them. */
let staged: {
  pipeline: ReturnType<typeof pipelineSnapshot>;
  session: ReturnType<typeof stageSession>;
};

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
  staged = { pipeline, session };
  return {
    environmentId,
    logicalSessionKey: session.sessionKey,
    // A display block of the stored row, as the renderer splits it.
    messageId: "row:text-block:1",
    path: file,
    pipelineImage: { messageId: "row", messageIndex: 1, partIndex: 0 },
    pipelineId: pipeline.id,
  };
}

/** A later checkpoint of the same stage, replacing the stored row. */
async function recommit(parts: unknown[], at: number) {
  const { pipeline, session } = staged;
  const revision = (session.messageRevision ?? 1) + 1;
  const messages = [
    { id: "prompt", role: "user", content: "fixture" },
    { id: "row", role: "assistant", parts, createdAt: new Date(at).toISOString() },
  ];
  const result = await storage.commitBuildPipelineTranscript({
    pipelineId: pipeline.id,
    sessionKey: session.sessionKey,
    sdkSessionId: session.sdkSessionId,
    messages,
    revision,
    fingerprint: transcriptFingerprint(messages),
  });
  if (result.status !== "staged") throw new Error("failed to stage");
  session.transcript = result.reference;
  session.messageRevision = revision;
  session.messagesFingerprint = result.fingerprint;
  await savePipeline(storage, pipeline);
  return {
    environmentId,
    logicalSessionKey: session.sessionKey,
    messageId: "row:text-block:1",
    path: file,
    pipelineImage: { messageId: "row", messageIndex: 1, partIndex: 0 },
    pipelineId: pipeline.id,
  };
}

async function pin(input: Record<string, unknown>) {
  const { pipelineId: _pipelineId, ...args } = input;
  return commands.get(TRANSCRIPT_MEDIA_PIN_COMMAND)!(args, context) as Promise<{
    status: string;
    dataBase64: string;
  }>;
}

type Input = Awaited<ReturnType<typeof checkpoint>>;
const at = (input: Input, hint: Partial<Input["pipelineImage"]>) => ({
  ...input,
  pipelineImage: { ...input.pipelineImage, ...hint },
});

test("a local pipeline can pin its exact image read and reopen it after the file is gone", async () => {
  const input = await checkpoint([viewed(file)], (await stat(file)).ctimeMs);
  await expect(
    commands.get("read_file_base64")!({ filePath: file }, context) as Promise<unknown>,
  ).rejects.toThrow("outside");
  await expect(pin({ ...input, pipelineImage: undefined })).rejects.toThrow("outside");
  await expect(pin(at(input, { messageId: "other" }))).rejects.toThrow("unavailable");
  await expect(pin(at(input, { messageIndex: 0 }))).rejects.toThrow("unavailable");
  await expect(pin(at(input, { partIndex: 1 }))).rejects.toThrow("unavailable");
  await expect(pin({ ...input, pipelineImage: { messageId: "row" } })).rejects.toThrow("outside");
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
  // The saved copy belongs to the stored row's part, not to the path: a
  // plain Markdown reference in the same message cannot reuse it.
  await expect(pin({ ...input, pipelineImage: undefined })).rejects.toThrow("outside");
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
  // Each candidate addressed at its own part (the Markdown text is part 0).
  const candidates = [attachment, attachment, alias, hard, fake] as const;
  for (const [partIndex, candidate] of candidates.entries()) {
    await expect(pin({ ...at(input, { partIndex }), path: candidate })).rejects.toThrow();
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

const pngBytes = Buffer.from(png, "base64");
/** A second, distinct raster with the same signature. */
const rewritten = Buffer.concat([pngBytes, Buffer.from("rewritten")]);
const iso = (ms: number) => new Date(ms).toISOString();
const decoded = (result: { dataBase64: string }) => Buffer.from(result.dataBase64, "base64");

async function rewrite(target: string, bytes: Buffer): Promise<number> {
  // A clock tick between the two versions, so their change times differ.
  await Bun.sleep(20);
  await writeFile(target, bytes);
  return (await stat(target)).ctimeMs;
}

test("two views of one rewritten scratch path in a row keep their own versions", async () => {
  const first = (await stat(file)).ctimeMs;
  // Opened while the stage streamed: only the first view was committed.
  const early = await checkpoint([{ ...viewed(file), createdAt: iso(first) }], first);
  expect(decoded(await pin(early))).toEqual(pngBytes);
  const changed = await rewrite(file, rewritten);
  // The completed row views the rewritten file again, two parts later.
  const input = await recommit(
    [
      { ...viewed(file), createdAt: iso(first) },
      { type: "text", content: "rewrote it" },
      { ...viewed(file), createdAt: iso(changed) },
    ],
    first,
  );
  const firstView = at(input, { partIndex: 0 });
  const secondView = at(input, { partIndex: 2 });
  // Concurrent reads of both views: each answers with its own version.
  const [a, b, c] = await Promise.all([pin(secondView), pin(firstView), pin(secondView)]);
  expect(decoded(a)).toEqual(rewritten);
  expect(decoded(b)).toEqual(pngBytes);
  expect(decoded(c)).toEqual(rewritten);
  await rm(file);
  expect(decoded(await pin(firstView))).toEqual(pngBytes);
  expect(decoded(await pin(secondView))).toEqual(rewritten);
});

test("a row first opened after a rewrite shows the later view and never gives it to the earlier one", async () => {
  const first = (await stat(file)).ctimeMs;
  const changed = await rewrite(file, rewritten);
  const input = await checkpoint(
    [
      { ...viewed(file), createdAt: iso(first) },
      { ...viewed(file), createdAt: iso(changed) },
    ],
    changed,
  );
  await expect(pin(at(input, { partIndex: 0 }))).rejects.toThrow("unavailable");
  expect(decoded(await pin(at(input, { partIndex: 1 })))).toEqual(rewritten);
  await expect(pin(at(input, { partIndex: 0 }))).rejects.toThrow("unavailable");
});

test("the part's own clock bounds the file, not the row's", async () => {
  const ctime = (await stat(file)).ctimeMs;
  const early = await checkpoint([{ ...viewed(file), createdAt: iso(ctime - 1000) }], ctime + 1000);
  await expect(pin(early)).rejects.toThrow("unavailable");
  const late = await checkpoint([{ ...viewed(file), createdAt: iso(ctime + 1000) }], ctime - 1000);
  expect(await pin(late)).toMatchObject({ status: "pinned", dataBase64: png });
});

test("a view clock after the commit is capped at the commit", async () => {
  const ctime = (await stat(file)).ctimeMs;
  // The provider claims a view an hour from now; the transcript was committed now.
  const input = await checkpoint(
    [{ ...viewed(file), createdAt: iso(Date.now() + 3_600_000) }],
    ctime,
  );
  await rewrite(file, rewritten);
  await expect(pin(input)).rejects.toThrow("unavailable");
});

/** The real store, with one answer altered. */
function alteredStorage(alter: {
  session?: (session: Record<string, unknown>) => void;
  substituted?: boolean;
}): CommandContext["storage"] {
  return {
    getBuildPipeline: async (id: string) => {
      const record = await storage.getBuildPipeline(id);
      if (!record) return record;
      const snapshot = structuredClone(record.snapshot) as { sessions: Record<string, unknown>[] };
      for (const session of snapshot.sessions) alter.session?.(session);
      return { ...record, snapshot };
    },
    readBuildPipelineTranscript: async (
      ...args: Parameters<StorageService["readBuildPipelineTranscript"]>
    ) => {
      const read = await storage.readBuildPipelineTranscript(...args);
      return read.status === "found" && alter.substituted ? { ...read, substituted: true } : read;
    },
  } as unknown as CommandContext["storage"];
}

function direct(input: Input) {
  return {
    environmentId: input.environmentId,
    logicalSessionKey: input.logicalSessionKey,
    messageId: input.pipelineImage.messageId,
    index: input.pipelineImage.messageIndex,
    partIndex: input.pipelineImage.partIndex,
    filePath: input.path,
  };
}

test("a stage whose transcript names another provider session grants nothing", async () => {
  const input = await checkpoint([viewed(file)], (await stat(file)).ctimeMs);
  expect((await readPipelineImage(alteredStorage({}), direct(input))).bytes).toEqual(pngBytes);
  const other = alteredStorage({
    session: (session) => {
      session.sdkSessionId = `${String(session.sdkSessionId)}-other`;
    },
  });
  await expect(readPipelineImage(other, direct(input))).rejects.toThrow("unavailable");
});

test("a substituted transcript cannot vouch for a read", async () => {
  const input = await checkpoint([viewed(file)], (await stat(file)).ctimeMs);
  await expect(
    readPipelineImage(alteredStorage({ substituted: true }), direct(input)),
  ).rejects.toThrow("unavailable");
});

test("a project-home environment never uses the temporary reader", async () => {
  const home = createEnvironment("project", { environmentType: "local" });
  home.projectHome = true;
  home.worktreePath = path.join(dir, "worktrees", "one");
  await storage.addEnvironment(home);
  environmentId = home.id;
  const input = await checkpoint([viewed(file)], (await stat(file)).ctimeMs);
  // The stored row would vouch for it; the environment kind refuses first.
  expect((await readPipelineImage(alteredStorage({}), direct(input))).bytes).toEqual(pngBytes);
  await expect(pin(input)).rejects.toThrow("outside");
});

test("a workspace hosted under /tmp keeps its existing pins and never falls through", async () => {
  const worktree = path.join(dir, "worktrees", "one");
  await mkdir(worktree, { recursive: true });
  const shot = path.join(worktree, "shot.png");
  await writeFile(shot, pngBytes);
  const input = await checkpoint([viewed(shot)], (await stat(shot)).ctimeMs);
  // Pinned before the row hint existed: the display message's host pin.
  const original = await pin({ ...input, path: shot, pipelineImage: undefined });
  expect(decoded(original)).toEqual(pngBytes);
  await rewrite(shot, rewritten);
  expect(decoded(await pin({ ...input, path: shot }))).toEqual(pngBytes);
  await rm(shot);
  expect(decoded(await pin({ ...input, path: shot }))).toEqual(pngBytes);
  // An in-root failure is the reader's own error, never the temporary fallback.
  const missing = path.join(worktree, "missing.png");
  const absent = await checkpoint([viewed(missing)], Date.now());
  await expect(pin({ ...absent, path: missing })).rejects.toThrow(/ENOENT|no such file|not found/i);
});
