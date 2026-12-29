/**
 * Real-stack QA for pictures in a coordinator's reply
 * (docs/architecture/coordinator.md, "Showing pictures").
 *
 * Starts two isolated backends from source (`qa-command-nodes-support.ts`):
 * Desk, a command node, and Leaf, which Desk attaches over its real gateway
 * route. No agent runs and no provider turn is made: the command the
 * `show_images` tool calls is invoked with a coordinator conversation's scope,
 * and each answer is checked against the copies on Desk's disk. Each node's
 * home folder is its temporary directory. On Linux Desk is also blind to
 * Leaf's files, so a picture from there came over the link.
 *
 * Only processes this script started are stopped; their data directories are
 * removed at the end.
 *
 * Run: bun scripts/qa-coordinator-show-images.ts
 */
import { randomBytes } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import { mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { crc32, deflateSync } from "node:zlib";
import type { ResultOf } from "@orkestrator/protocol/contract/command";
import type { showCoordinatorImagesCommand } from "@orkestrator/protocol/contract/domains/coordinator";

import {
  addNode,
  children,
  invoke,
  makeNode,
  project,
  qaRun,
  run,
  start,
  stop,
  until,
  type Node,
} from "./qa-command-nodes-support.js";

const { check, results, log } = qaRun("show-images-qa");

type Shown = ResultOf<typeof showCoordinatorImagesCommand>;
type Asked = { path: string; environmentId?: string; nodeId?: string; alt?: string };

async function put(file: string, data: Buffer | string): Promise<string> {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, data);
  return file;
}

/** A PNG of these RGB pixels, encoded here: `sharp` belongs to the backend's package. */
function png(width: number, height: number, pixels: Buffer): Buffer {
  const chunk = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
    const frame = Buffer.alloc(body.length + 8);
    frame.writeUInt32BE(data.length, 0);
    body.copy(frame, 4);
    frame.writeUInt32BE(crc32(body), body.length + 4);
    return frame;
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.set([8, 2, 0, 0, 0], 8);
  // Each row starts with its filter type, 0 for none.
  const rows = Buffer.alloc((width * 3 + 1) * height);
  for (let row = 0; row < height; row += 1)
    pixels.copy(rows, row * (width * 3 + 1) + 1, row * width * 3, (row + 1) * width * 3);
  return Buffer.concat([
    Buffer.from("89504e470d0a1a0a", "hex"),
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(rows)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

/** A small picture of one colour, given as six hex digits. */
const plain = (color: string) => png(64, 48, Buffer.alloc(64 * 48 * 3, Buffer.from(color, "hex")));

/** A local bare clone as the checkout's `origin`, which a worktree branches from. */
async function withOrigin(checkout: string): Promise<void> {
  const bare = `${checkout}.git`;
  await run("git", ["clone", "-q", "--bare", checkout, bare], path.dirname(checkout));
  await run("git", ["remote", "add", "origin", bare], checkout);
  await run("git", ["fetch", "-q", "origin"], checkout);
}

/** A worktree environment of the node's project. */
async function environment(node: Node, projectId: string): Promise<{ id: string; dir: string }> {
  const created = await invoke<{ id: string }>(node, "create_environment", {
    projectId,
    name: "pictures",
    environmentType: "local",
    networkAccessMode: "restricted",
  });
  await invoke(node, "start_environment", { environmentId: created.id });
  const ready = await until(
    `${node.name}'s worktree`,
    async () =>
      (
        await invoke<Array<{ id: string; worktreePath?: string }>>(node, "get_environments", {
          projectId,
        })
      ).find((item) => item.id === created.id),
    (item) => Boolean(item?.worktreePath),
  );
  return { id: created.id, dir: ready!.worktreePath! };
}

const started = Date.now();
const desk = await makeNode("Desk", true);
const leaf = await makeNode("Leaf", false);
try {
  const blind = process.platform === "linux";
  await Promise.all([
    start(desk, { isolateHome: true, ...(blind ? { hide: [leaf.dir] } : {}) }),
    start(leaf, { isolateHome: true }),
  ]);
  const deskProject = await project(desk, { "README.md": "# Site\n" });
  const leafProject = await project(leaf, { "README.md": "# Site\n" });
  await Promise.all([withOrigin(deskProject.dir), withOrigin(leafProject.dir)]);
  const nodeId = (await addNode(desk, leaf)).nodeId;
  await until(
    "Leaf to be connected",
    () =>
      invoke<{ nodes: Array<{ nodeId: string; connection: { state: string } }> }>(
        desk,
        "list_nodes",
      ),
    ({ nodes }) =>
      nodes.some((item) => item.nodeId === nodeId && item.connection.state === "connected"),
  );
  const deskEnvironment = await environment(desk, deskProject.id);
  const leafEnvironment = await environment(leaf, leafProject.id);

  const snapshot = await invoke<{
    workspace: { id: string; conversations: Array<{ id: string; role: string }> };
  }>(desk, "ensure_project_coordinator", { projectId: deskProject.id });
  const main = snapshot.workspace.conversations.find((item) => item.role === "main")!;
  const scope = {
    projectId: deskProject.id,
    coordinatorId: snapshot.workspace.id,
    conversationId: main.id,
  };
  const copies = realpathSync(path.join(desk.dir, "data"));
  const show = (images: Asked[]) =>
    invoke<Shown>(desk, "show_coordinator_images", { scope, images });
  const home = realpathSync(desk.dir);

  // Where a picture may come from.
  const sources: Array<{ label: string; file: string; data: Buffer; asked: Asked }> = [
    {
      label: "an environment here",
      file: path.join(deskEnvironment.dir, ".orkestrator/previews/a.png"),
      data: plain("aa0000"),
      asked: { path: ".orkestrator/previews/a.png", environmentId: deskEnvironment.id },
    },
    {
      label: "the checkout here",
      file: path.join(deskProject.dir, "b.png"),
      data: plain("00aa00"),
      asked: { path: "b.png" },
    },
    {
      label: "another folder in the home folder",
      file: path.join(home, "Pictures", "c.png"),
      data: plain("0000aa"),
      asked: { path: path.join(home, "Pictures", "c.png") },
    },
    {
      label: "an environment on the connected node",
      file: path.join(leafEnvironment.dir, "shots/d.png"),
      data: plain("aaaa00"),
      asked: { path: "shots/d.png", environmentId: leafEnvironment.id, nodeId },
    },
    {
      label: "the checkout on the connected node",
      file: path.join(leafProject.dir, "e.png"),
      data: plain("00aaaa"),
      asked: { path: "e.png", nodeId },
    },
  ];
  for (const source of sources) await put(source.file, source.data);
  const shown = await show(sources.map((source) => source.asked));
  check(
    "SI-01",
    "every allowed place is shown in one call",
    shown.images.length === sources.length && shown.refused.length === 0,
    JSON.stringify(shown.refused),
  );
  for (const [index, source] of sources.entries()) {
    const copy = shown.images[index]!.file;
    check(
      "SI-02",
      `${source.label}: the copy is the same picture, in the conversation's own folder`,
      realpathSync(copy).startsWith(
        path.join(copies, "coordinator-attachments", scope.coordinatorId, main.id),
      ) && (await readFile(copy)).equals(source.data),
      copy,
    );
  }

  // Refusals, each beside a good picture that is still shown.
  await put(path.join(deskEnvironment.dir, "secret.png"), "TOP-SECRET-TEXT");
  await symlink(path.join(deskProject.dir, "b.png"), path.join(deskEnvironment.dir, "out.png"));
  await put(path.join(leafEnvironment.dir, "fake.png"), "TOP-SECRET-TEXT");
  await symlink(path.join(leafProject.dir, "e.png"), path.join(leafEnvironment.dir, "out.png"));
  const ordinary = plain("123456");
  const hidden = await put(path.join(home, ".hidden", "h.png"), ordinary);
  await put(path.join(home, ".ssh", "k.png"), ordinary);
  await put(path.join(desk.dir, "data", "d.png"), ordinary);
  await symlink(hidden, path.join(home, "Pictures", "link.png"));
  const refusedAsks: Asked[] = [
    { path: "secret.png", environmentId: deskEnvironment.id },
    { path: "out.png", environmentId: deskEnvironment.id },
    { path: "fake.png", environmentId: leafEnvironment.id, nodeId },
    { path: "out.png", environmentId: leafEnvironment.id, nodeId },
    { path: hidden },
    { path: path.join(home, ".ssh", "k.png") },
    { path: path.join(home, "data", "d.png") },
    { path: path.join(home, "Pictures", "link.png") },
    { path: path.join(home, "Pictures", "c.png"), nodeId },
  ];
  const mixed = await show([sources[0]!.asked, ...refusedAsks]);
  check(
    "SI-03",
    "the good picture is shown and every other one is named with a reason",
    mixed.images.length === 1 &&
      mixed.refused.length === refusedAsks.length &&
      mixed.refused.every((item) => item.reason.length > 0),
    JSON.stringify(mixed),
  );
  check(
    "SI-04",
    "no refusal repeats what a file holds",
    !JSON.stringify(mixed).includes("TOP-SECRET"),
  );
  for (const item of mixed.refused) log(`refused ${path.basename(item.path)}: ${item.reason}`);

  // A picture over the limit is made smaller on the node that holds it.
  const large = png(2200, 2000, randomBytes(2200 * 2000 * 3));
  await put(path.join(leafEnvironment.dir, "large.png"), large);
  const [reduced] = (await show([{ path: "large.png", environmentId: leafEnvironment.id, nodeId }]))
    .images;
  check(
    "SI-05",
    "a picture over the limit crosses the link as a smaller copy, and the answer says so",
    Boolean(reduced?.note) &&
      large.length > 5 * 1024 * 1024 &&
      (await readFile(reduced!.file)).length <= 5 * 1024 * 1024,
    JSON.stringify(reduced),
  );
  log(`note: ${reduced!.note}`);

  // The copies outlive their sources.
  await invoke(desk, "delete_environment", { environmentId: deskEnvironment.id });
  await invoke(leaf, "delete_environment", { environmentId: leafEnvironment.id });
  for (const source of sources) await rm(source.file, { force: true });
  await stop(leaf);
  check(
    "SI-06",
    "every copy is still there once its source, environment and node are gone",
    shown.images.every((image) => existsSync(image.file)) &&
      sources.every((source) => !existsSync(source.file)),
  );
  log(`${results.length} checks passed in ${Math.round((Date.now() - started) / 1000)} s`);
} catch (error) {
  for (const node of [desk, leaf])
    log(
      `${node.name} output (tail)`,
      node.output.join("").replaceAll(node.token, "***").slice(-1500),
    );
  throw error;
} finally {
  await Promise.all([stop(desk), stop(leaf)]);
  for (const child of children) if (child.exitCode === null) child.kill("SIGKILL");
  await Promise.all([desk, leaf].map((node) => rm(node.dir, { recursive: true, force: true })));
}
