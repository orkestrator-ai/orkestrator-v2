/**
 * A coordinator showing pictures of a real container environment, through the
 * real command and the real `docker exec` path.
 *
 * Opt-in: `ORKESTRATOR_TEST_DOCKER_IMAGE=orkestrator-v2:latest`. The container
 * runs that image with no network and is removed afterwards. Everything else
 * about containers is covered by `registry-shown-images.test.ts`.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { promises as fs } from "node:fs";
import sharp from "sharp";
import { MailWorld } from "../agent-mail-world-test-support.js";
import type { Environment } from "../models.js";
import { NOT_A_PICTURE } from "../picture-read.js";
import type { CommandContext } from "./context.js";
import { createCommandRegistry } from "./registry.js";

const image = process.env.ORKESTRATOR_TEST_DOCKER_IMAGE;
const dockerAvailable =
  Boolean(image) && spawnSync("docker", ["version"], { stdio: "ignore" }).status === 0;

describe.skipIf(!dockerAvailable)("show_coordinator_images from a real container", () => {
  let containerId = "";
  let world: MailWorld;
  let large: Buffer;

  const exec = (args: string[], input?: Buffer) => {
    const run = spawnSync("docker", ["exec", "-i", containerId, ...args], { input });
    expect(run.status).toBe(0);
  };
  const put = (file: string, bytes: Buffer) =>
    exec(["sh", "-c", 'mkdir -p "$(dirname "$1")" && cat > "$1"', "sh", file], bytes);

  beforeAll(async () => {
    const run = spawnSync(
      "docker",
      [
        "run",
        "-d",
        "--rm",
        "--network",
        "none",
        "--label",
        `orkestrator.agent-session=${randomUUID()}`,
        "--entrypoint",
        "sleep",
        image!,
        "300",
      ],
      { encoding: "utf8" },
    );
    expect(run.status).toBe(0);
    containerId = run.stdout.trim();
    world = await MailWorld.create();
    const small = sharp({ create: { width: 64, height: 32, channels: 3, background: "teal" } });
    put("/workspace/.orkestrator/previews/small.png", await small.png().toBuffer());
    // Past the 10 MiB every other container read stops at.
    const pixels = Buffer.alloc(2200 * 2200 * 3);
    for (let at = 0; at < pixels.length; at += 65_536)
      crypto.getRandomValues(pixels.subarray(at, Math.min(at + 65_536, pixels.length)));
    large = await sharp(pixels, { raw: { width: 2200, height: 2200, channels: 3 } })
      .png()
      .toBuffer();
    put("/workspace/large.png", large);
    put("/workspace/notes.png", Buffer.from("SECRET_TOKEN=abc123"));
    exec(["ln", "-s", "/etc/hostname", "/workspace/link.png"]);
    // A second name inside the workspace for a picture outside it.
    put("/tmp/outside.png", await small.png().toBuffer());
    exec(["ln", "/tmp/outside.png", "/workspace/hard.png"]);
  }, 60_000);

  afterAll(async () => {
    if (containerId) spawnSync("docker", ["rm", "-f", "-v", containerId], { stdio: "ignore" });
    await world?.close();
  });

  test("shows a preview and a reduced large picture, and refuses the rest", async () => {
    const main = await world.main();
    const worker = await world.addEnvironment("boxed", { launched: true });
    await world.storage.updateEnvironment(worker.environmentId, {
      environmentType: "containerized",
      containerId,
      status: "running",
    } as Partial<Environment>);
    const of = (path: string) => ({ path, environmentId: worker.environmentId });
    const shown = (await createCommandRegistry().get("show_coordinator_images")!(
      {
        scope: {
          projectId: world.projectId,
          coordinatorId: world.coordinatorId,
          conversationId: main.conversationId!,
        },
        images: [
          of(".orkestrator/previews/small.png"),
          of("/workspace/large.png"),
          of("notes.png"),
          of("link.png"),
          of("hard.png"),
          of("missing.png"),
        ],
      },
      { storage: world.storage } as unknown as CommandContext,
    )) as {
      images: Array<{ path: string; file: string; note?: string }>;
      refused: Array<{ path: string; reason: string }>;
    };
    expect(shown.images.map((entry) => entry.path)).toEqual([
      ".orkestrator/previews/small.png",
      "/workspace/large.png",
    ]);
    expect(large.length).toBeGreaterThan(10 * 1024 * 1024);
    expect(shown.images[1]!.note).toContain("Reduced to fit the size limit");
    expect(shown.refused.map((entry) => entry.reason)).toEqual([
      NOT_A_PICTURE,
      expect.stringContaining("Links are not followed"),
      expect.stringContaining("one name"),
      expect.stringContaining("no picture file that can be read"),
    ]);
    // The copies outlive the container.
    spawnSync("docker", ["rm", "-f", "-v", containerId], { stdio: "ignore" });
    for (const { file } of shown.images)
      expect((await sharp(await fs.readFile(file)).metadata()).width).toBeGreaterThan(0);
  }, 60_000);
});
