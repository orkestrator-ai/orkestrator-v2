/**
 * How fast file transfers between machines are, and what they cost
 * (docs/architecture/file-transfers.md, "Measurements").
 *
 *     bun scripts/benchmark-file-transfers.ts [runs…] [options]
 *
 * Starts a command node and two leaves of this checkout on this machine, each
 * with throwaway data, a free port and no credentials
 * (`two-node/harness.ts`), and puts a simulated link in front of each leaf.
 * Runs (all but `container` when none is named):
 *
 * - `gigabit`, `slow`: one large file between the leaves, directly and through
 *   the command node, against a plain HTTP download over the same link
 *   (1 Gbit/s with 1 ms, 100 Mbit/s with 30 ms), in turns.
 * - `unlimited`: the same with no limit on the link.
 * - `small`: many small files.
 * - `cuts`: the connection cut and each of the three machines killed part-way.
 * - `container`: into and out of a container (`--image <Orkestrator image>`,
 *   which has to be on this machine).
 *
 * Options: `--repeat <n>`, `--size <MiB>` for the large file, `--source-root
 * <checkout>` to measure the backends of another checkout (one from before
 * the transfer engine, say).
 *
 * Between real machines: `serve --address <host or IP the others reach>
 * --secrets <folder>` starts a throwaway leaf on each, and writes its address
 * and token to `<folder>/<name>.json`; the folder's first use makes a throwaway
 * certificate authority, so copy the same folder to every machine first. Then
 * `--secrets <folder> --leaf <name> --leaf <name>` runs here, with this machine
 * as the command node. The links are then the real ones.
 *
 * Only processes and containers started here are stopped, and everything
 * written is removed.
 */
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { createReadStream, existsSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, open, rm, statfs, writeFile } from "node:fs/promises";
import { hostname, networkInterfaces, tmpdir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs } from "node:util";

import {
  ContainerDestination,
  ContainerSource,
} from "../apps/backend/src/core/file-transfers/container-files.ts";
import {
  fixtureGitEnvironment,
  freePort,
  makeNode,
  runSetup,
  type PeerNode,
} from "./two-node/harness.ts";

const MIB = 1024 * 1024;
const RUNS = ["gigabit", "slow", "unlimited", "small", "cuts", "container"] as const;
type Run = (typeof RUNS)[number];

const { values: options, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    repeat: { type: "string", default: "2" },
    size: { type: "string" },
    "source-root": { type: "string" },
    image: { type: "string" },
    address: { type: "string" },
    secrets: { type: "string" },
    name: { type: "string", default: hostname() },
    leaf: { type: "string", multiple: true, default: [] },
  },
});

const root = await mkdtemp(path.join(tmpdir(), "ork-transfer-bench-"));
const started: Array<() => Promise<unknown>> = [];
process.on("SIGINT", () => void finish(130));
process.on("SIGTERM", () => void finish(143));

async function finish(code: number): Promise<never> {
  for (const stop of started.reverse().splice(0)) await stop().catch(() => undefined);
  await rm(root, { recursive: true, force: true });
  process.exit(code);
}

/*
 * Certificates and helper processes
 */

function openssl(...args: string[]): void {
  runSetup("openssl", args, root);
}

/** A throwaway certificate authority, and with it a certificate for `address`. */
async function certificate(folder: string, name: string, address: string): Promise<string> {
  await mkdir(folder, { recursive: true, mode: 0o700 });
  const ca = path.join(folder, "ca");
  const days = ["-days", "2"];
  if (!existsSync(`${ca}.crt`)) {
    openssl(
      "req",
      "-x509",
      "-newkey",
      "ec",
      "-pkeyopt",
      "ec_paramgen_curve:P-256",
      "-nodes",
      "-subj",
      "/CN=throwaway transfer benchmark",
      ...days,
      "-keyout",
      `${ca}.key`,
      "-out",
      `${ca}.crt`,
    );
  }
  const own = path.join(folder, name);
  const extension = `${own}.ext`;
  const kind = /^[\d.]+$/u.test(address) || address.includes(":") ? "IP" : "DNS";
  await writeFile(extension, `subjectAltName=${kind}:${address}\n`);
  openssl(
    "req",
    "-newkey",
    "ec",
    "-pkeyopt",
    "ec_paramgen_curve:P-256",
    "-nodes",
    "-subj",
    `/CN=${name}`,
    "-keyout",
    `${own}.key`,
    "-out",
    `${own}.csr`,
  );
  openssl(
    "x509",
    "-req",
    "-in",
    `${own}.csr`,
    "-CA",
    `${ca}.crt`,
    "-CAkey",
    `${ca}.key`,
    "-set_serial",
    String(Date.now()),
    ...days,
    "-extfile",
    extension,
    "-out",
    `${own}.crt`,
  );
  return own;
}

class Helper {
  private waiting: ((line: string) => void) | null = null;

  private constructor(
    private readonly child: ChildProcess,
    readonly port: number,
  ) {}

  static async start(...args: string[]): Promise<Helper> {
    const child = spawn(
      process.execPath,
      [path.join(import.meta.dir, "two-node", "link-process.ts"), ...args],
      { stdio: ["pipe", "pipe", "inherit"] },
    );
    started.push(async () => {
      child.stdin!.end();
      if (child.exitCode === null) await new Promise((resolve) => child.once("exit", resolve));
    });
    const lines = createInterface({ input: child.stdout! });
    const port = await new Promise<number>((resolve, reject) => {
      child.once("exit", () => reject(new Error("A helper process ended at once.")));
      lines.once("line", (line) => resolve(Number(line.split(" ")[1])));
    });
    const helper = new Helper(child, port);
    lines.on("line", (line) => helper.waiting?.(line));
    return helper;
  }

  /** Gives an order; answers the bytes carried so far. */
  async order(line: string): Promise<number> {
    const answer = new Promise<string>((resolve) => {
      this.waiting = resolve;
    });
    this.child.stdin!.write(`${line}\n`);
    return Number((await answer).split(" ")[1]);
  }
}

/*
 * Machines
 */

interface Leaf {
  name: string;
  id: string;
  projectId: string;
  /** Local runs only. */
  local?: {
    node: PeerNode;
    folder: string;
    /** What the command node uses to reach it, and what the other leaf does. */
    commandLink: Helper;
    leafLink: Helper;
    direct: string;
  };
}

/** Random bytes, so that nothing is gained by compression. */
async function randomFile(file: string, bytes: number): Promise<void> {
  const handle = await open(file, "w");
  for (let left = bytes; left > 0; left -= 8 * MIB)
    await handle.write(randomBytes(Math.min(left, 8 * MIB)));
  await handle.close();
}

async function project(node: PeerNode, folder: string): Promise<string> {
  await mkdir(folder, { recursive: true });
  await writeFile(path.join(folder, "README.md"), "# transfer benchmark\n");
  const git = (...args: string[]) =>
    runSetup(
      "git",
      ["-c", "user.email=benchmark@invalid.local", "-c", "user.name=Benchmark", ...args],
      folder,
      fixtureGitEnvironment(root),
    );
  git("init", "-q", "-b", "main");
  git("remote", "add", "origin", "https://github.com/orkestrator-qualification/transfers.git");
  git("add", "README.md");
  git("commit", "-q", "-m", "first");
  return (
    await node.invoke<{ id: string }>("add_project", {
      gitUrl: "https://github.com/orkestrator-qualification/transfers.git",
      localPath: folder,
    })
  ).id;
}

async function backend(name: string, role: "command" | "leaf", ca?: string): Promise<PeerNode> {
  const node = await makeNode({
    name,
    role,
    root,
    ...(options["source-root"] ? { sourceRoot: path.resolve(options["source-root"]) } : {}),
    ...(ca ? { env: { NODE_EXTRA_CA_CERTS: ca } } : {}),
  });
  started.push(() => node.stop());
  await node.start();
  return node;
}

/** The files the runs send, on a leaf. */
async function samples(folder: string, large: number): Promise<void> {
  const needed = large * MIB * 3;
  const disk = await statfs(folder);
  if (disk.bavail * disk.bsize < needed + 2048 * MIB)
    throw new Error("Too little free disk space for this benchmark.");
  await randomFile(path.join(folder, "large.bin"), large * MIB);
  await mkdir(path.join(folder, "small"), { recursive: true });
  await Promise.all(
    Array.from({ length: 1000 }, (_, index) =>
      writeFile(path.join(folder, "small", `${index}.txt`), randomBytes(3000).toString("base64")),
    ),
  );
}

/** An address of this machine that a node does not take for "this machine only". */
function benchAddress(): string {
  if (process.platform === "linux") return "127.0.0.2";
  const own = Object.values(networkInterfaces())
    .flat()
    .find((entry) => entry && entry.family === "IPv4" && !entry.internal);
  if (!own) throw new Error("This machine has no network address to use between the two leaves.");
  return own.address;
}

async function localLeaf(name: string, secrets: string, large: number): Promise<Leaf> {
  const node = await backend(name, "leaf", path.join(secrets, "ca.crt"));
  const address = benchAddress();
  const folder = path.join(root, `${name}-project`);
  const projectId = await project(node, folder);
  await samples(folder, large);
  const tls = await certificate(secrets, name, address);
  const commandLink = await Helper.start("link", String(node.port));
  const leafLink = await Helper.start("link", String(node.port), address, "0", tls);
  return {
    name,
    id: node.id,
    projectId,
    local: { node, folder, commandLink, leafLink, direct: `https://${address}:${leafLink.port}` },
  };
}

async function attach(command: PeerNode, id: string, origins: string[], token: string) {
  const routes = origins.map((origin, index) => ({
    id: `route-${index}`,
    kind: "https",
    enabled: true,
    origin,
  }));
  const { nodes } = await command.invoke<{ nodes: Array<{ nodeId: string }> }>("list_nodes");
  if (nodes.some((node) => node.nodeId === id))
    await command.invoke("update_node", { nodeId: id, routes, token });
  else await command.invoke("add_node", { routes, token });
  await connected(command, id);
}

async function connected(command: PeerNode, id: string): Promise<void> {
  for (let attempt = 0; attempt < 300; attempt++) {
    const { nodes } = await command
      .invoke<{
        nodes: Array<{ nodeId: string; connection: { state: string } }>;
      }>("list_nodes")
      .catch(() => ({ nodes: [] }));
    if (nodes.find((node) => node.nodeId === id)?.connection.state === "connected") return;
    await delay(200);
  }
  throw new Error("The command node did not connect to a leaf.");
}

/*
 * What a run costs
 */

/** Processor seconds and memory in MiB of a process now. */
function usage(pid: number): { seconds: number; memory: number } {
  if (process.platform === "linux") {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    return {
      seconds: (Number(fields[11]) + Number(fields[12])) / 100,
      memory: (Number(fields[21]) * 4096) / MIB,
    };
  }
  const [memory = "0", time = "0"] = spawnSync("ps", ["-o", "rss=,time=", "-p", String(pid)], {
    encoding: "utf8",
  })
    .stdout.trim()
    .split(/\s+/u);
  const seconds = time.split(":").reduce((sum, part) => sum * 60 + Number(part), 0);
  return { seconds, memory: Number(memory) / 1024 };
}

/** Watches the nodes while `run` works: processor time, peak memory, response times. */
async function watched<T>(nodes: Array<[string, PeerNode]>, run: () => Promise<T>) {
  const before = nodes.map(([, node]) => usage(node.child!.pid!).seconds);
  const peaks = nodes.map(() => 0);
  const answers: number[] = [];
  let watching = true;
  const memory = setInterval(() => {
    nodes.forEach(([, node], index) => {
      try {
        peaks[index] = Math.max(peaks[index]!, usage(node.child!.pid!).memory);
      } catch {
        // Restarting.
      }
    });
  }, 100);
  const asking = nodes.map(async ([, node]) => {
    while (watching) {
      const asked = performance.now();
      await node.invoke("get_node_status").catch(() => undefined);
      answers.push(performance.now() - asked);
      await delay(50);
    }
  });
  const from = performance.now();
  try {
    const value = await run();
    const seconds = (performance.now() - from) / 1000;
    const cores = nodes.map(
      ([, node], index) => (usage(node.child!.pid!).seconds - before[index]!) / seconds,
    );
    return { value, seconds, cores, peaks, answers };
  } finally {
    watching = false;
    clearInterval(memory);
    await Promise.all(asking);
  }
}

const middle = (values: number[]) => values.toSorted((a, b) => a - b)[values.length >> 1] ?? 0;
const percentile = (values: number[], part: number) =>
  values.toSorted((a, b) => a - b)[Math.min(values.length - 1, Math.floor(values.length * part))] ??
  0;

function print(cells: Array<string | number>): void {
  const widths = [34, 12, 9, 24, 24, 11, 20];
  console.log(
    cells
      .map((cell, index) => String(cell).padEnd(widths[index] ?? 10))
      .join(" ")
      .trimEnd(),
  );
}

/*
 * Transfers
 */

interface Receipt {
  transferId: string;
  status: string;
  bytes: number;
  message?: string;
  error?: unknown;
  route?: string;
}

let sent = 0;

class Bench {
  constructor(
    readonly command: PeerNode,
    readonly from: Leaf,
    readonly to: Leaf,
  ) {}

  get nodes(): Array<[string, PeerNode]> {
    return [
      ["command", this.command],
      ...(this.from.local ? [["from", this.from.local.node] as [string, PeerNode]] : []),
      ...(this.to.local ? [["to", this.to.local.node] as [string, PeerNode]] : []),
    ];
  }

  /** Sends to a new folder; the destination's copy is checked and removed. */
  async send(paths: string[], waitMs?: number): Promise<{ receipt: Receipt; folder: string }> {
    const folder = `received-${++sent}`;
    const receipt = await this.command.invoke<Receipt>("transfer_node_files", {
      from: { nodeId: this.from.id, scope: { projectId: this.from.projectId } },
      to: { nodeId: this.to.id, scope: { projectId: this.to.projectId } },
      files: paths,
      toDirectory: folder,
      overwrite: false,
      actor: "benchmark",
      ...(waitMs === undefined ? {} : { waitMs }),
    });
    return { receipt, folder };
  }

  async remove(folder: string): Promise<void> {
    if (this.to.local) await rm(path.join(this.to.local.folder, folder), { recursive: true });
  }

  async same(folder: string): Promise<boolean> {
    if (!this.from.local || !this.to.local) return true;
    const [a, b] = await Promise.all([
      sha256(path.join(this.from.local.folder, "large.bin")),
      sha256(path.join(this.to.local.folder, folder, "large.bin")),
    ]);
    return a === b;
  }

  /** Lets the leaves reach each other, or only the command node reach them. */
  async route(direct: boolean): Promise<void> {
    for (const leaf of [this.from, this.to]) {
      if (!leaf.local) continue;
      const { commandLink, node } = leaf.local;
      await attach(
        this.command,
        leaf.id,
        [`http://127.0.0.1:${commandLink.port}`, ...(direct ? [leaf.local.direct] : [])],
        node.token,
      );
    }
  }

  async links(order: string): Promise<number> {
    let bytes = 0;
    for (const { local } of [this.from, this.to]) {
      await local?.leafLink.order(order);
      bytes += (await local?.commandLink.order(order)) ?? 0;
    }
    return bytes;
  }

  /** One measured transfer, or several one after another, as a row. */
  async measure(label: string, ...calls: string[][]): Promise<number> {
    const carried = await this.links("bytes");
    const run = await watched(this.nodes, async () => {
      const ended: Awaited<ReturnType<Bench["send"]>>[] = [];
      for (const paths of calls) ended.push(await this.send(paths));
      return ended;
    });
    const through = ((await this.links("bytes")) - carried) / MIB;
    const [{ receipt }] = run.value as [{ receipt: Receipt }];
    let bytes = 0;
    for (const { receipt: ended } of run.value) {
      if (ended.status !== "completed")
        throw new Error(`${label}: ${ended.status} ${JSON.stringify(ended.error ?? "")}`);
      bytes += ended.bytes;
    }
    const speed = bytes / MIB / run.seconds;
    print([
      `${label}${receipt.route ? ` (${receipt.route.split(/[ :]/u)[0]!.toLowerCase()})` : ""}`,
      `${speed.toFixed(1)} MiB/s`,
      `${run.seconds.toFixed(2)} s`,
      run.cores.map((cores) => cores.toFixed(2)).join(" / "),
      `${run.peaks.map((peak) => peak.toFixed(0)).join(" / ")} MiB`,
      `${through.toFixed(1)} MiB`,
      `${middle(run.answers).toFixed(0)} / ${percentile(run.answers, 0.95).toFixed(0)} / ${Math.max(...run.answers).toFixed(0)} ms`,
    ]);
    for (const { folder } of run.value) await this.remove(folder);
    return speed;
  }
}

function sha256(file: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash("sha256");
    createReadStream(file, { highWaterMark: 4 * MIB })
      .on("data", (chunk) => hash.update(chunk))
      .on("end", () => resolve(hash.digest("hex")))
      .on("error", reject);
  });
}

/** A plain HTTP download of the large file over a link like the leaves'. */
async function plainDownload(link: Helper, bytes: number): Promise<number> {
  const target = path.join(root, "plain.bin");
  const from = performance.now();
  const child = spawn("curl", [
    "--silent",
    "--fail",
    "--output",
    target,
    `http://127.0.0.1:${link.port}/large.bin`,
  ]);
  const code = await new Promise((resolve) => child.once("close", resolve));
  const seconds = (performance.now() - from) / 1000;
  if (code !== 0) throw new Error("The plain download failed.");
  await rm(target);
  const speed = bytes / MIB / seconds;
  print(["  plain HTTP download", `${speed.toFixed(1)} MiB/s`, `${seconds.toFixed(2)} s`]);
  return speed;
}

/*
 * Runs
 */

async function compare(bench: Bench, title: string, mbit: number, roundTrip: number, size: number) {
  console.log(`\n${title}`);
  const folder = bench.from.local?.folder;
  const speeds = { plain: [] as number[], direct: [] as number[], relayed: [] as number[] };
  let plain: Helper | null = null;
  if (folder) {
    const files = await Helper.start("file", folder);
    plain = await Helper.start("link", String(files.port));
    await plain.order(`speed ${mbit} ${roundTrip}`);
  }
  await bench.links(`speed ${mbit} ${roundTrip}`);
  for (let round = 0; round < Number(options.repeat); round++) {
    if (plain) speeds.plain.push(await plainDownload(plain, size * MIB));
    if (folder) await bench.route(true);
    speeds.direct.push(await bench.measure("  between the leaves", ["large.bin"]));
    if (folder) {
      await bench.route(false);
      speeds.relayed.push(await bench.measure("  leaves cannot connect", ["large.bin"]));
    }
  }
  if (plain) {
    const share = (values: number[]) =>
      `${((middle(values) / middle(speeds.plain)) * 100).toFixed(0)}%`;
    console.log(
      `  of the plain download: ${share(speeds.direct)} direct, ${share(speeds.relayed)} relayed`,
    );
  }
}

async function cuts(bench: Bench, size: number): Promise<void> {
  const from = bench.from.local;
  const to = bench.to.local;
  if (!from || !to) return console.log("\nInterruptions: only between nodes on this machine.");
  console.log("\nInterruptions, 1 Gbit/s with 1 ms: carried for the file / taken / intact");
  await bench.links("speed 1000 1");
  await bench.route(true);
  const all = [from.leafLink, to.leafLink, from.commandLink, to.commandLink];
  const interruptions: Array<[string, () => Promise<void>]> = [
    [
      "every connection cut for 2 s",
      async () => {
        for (const link of all) await link.order("cut");
        await delay(2_000);
        for (const link of all) await link.order("restore");
      },
    ],
    ["source killed", () => restart(from.node)],
    ["destination killed", () => restart(to.node)],
    ["command node killed", () => restart(bench.command)],
  ];
  for (const [label, interrupt] of interruptions) {
    const carried = async () => {
      let bytes = 0;
      for (const link of all) bytes += await link.order("bytes");
      return bytes;
    };
    const before = await carried();
    const begun = performance.now();
    const { receipt, folder } = await bench.send(["large.bin"], 0);
    while ((await carried()) - before < (size * MIB) / 3) await delay(20);
    await interrupt();
    let view: { status: string; message?: string } | undefined;
    for (;;) {
      view = await bench.command
        .invoke<{ transfers: Array<{ status: string; message?: string }> }>("list_file_transfers", {
          transferId: receipt.transferId,
        })
        .then(({ transfers }) => transfers[0])
        .catch(() => undefined);
      if (view && ["completed", "failed", "cancelled"].includes(view.status)) break;
      await delay(100);
    }
    const seconds = (performance.now() - begun) / 1000;
    const bytes = ((await carried()) - before) / MIB;
    const intact = view.status === "completed" && (await bench.same(folder));
    console.log(
      `  ${label.padEnd(32)} ${bytes.toFixed(0)} MiB for ${size} MiB / ${seconds.toFixed(1)} s / ${
        intact ? "yes" : `no: ${view.status} ${view.message ?? ""}`
      }`,
    );
    await bench.remove(folder);
  }

  async function restart(node: PeerNode): Promise<void> {
    await node.crash();
    await node.start();
  }
}

/** The container helper alone, eight blocks at a time, as the engine drives it. */
async function container(image: string): Promise<void> {
  const session = randomBytes(16).toString("hex");
  const docker = (...args: string[]) => runSetup("docker", args, root).trim();
  const id = docker(
    "run",
    "--detach",
    "--network",
    "none",
    "--label",
    `orkestrator.agent-session=${session}`,
    "--entrypoint",
    "sleep",
    image,
    "600",
  );
  started.push(async () => docker("rm", "-f", "-v", id));
  console.log("\nContainer, 512 MiB");
  const block = 2 * MIB;
  const blocks = 256;
  const data = randomBytes(block);
  const lanes = async (run: (index: number) => Promise<unknown>): Promise<string> => {
    let next = 0;
    const from = performance.now();
    await Promise.all(
      Array.from({ length: 8 }, async () => {
        while (next < blocks) await run(next++);
      }),
    );
    const seconds = (performance.now() - from) / 1000;
    return `${((blocks * block) / MIB / seconds).toFixed(0)} MiB/s`;
  };
  const workspace = { container: async () => id };
  const rules = { overwrite: true, executable: false };
  for (let round = 0; round < Number(options.repeat); round++) {
    const destination = new ContainerDestination(workspace);
    const temporary = `.orkestrator-upload-${randomUUID()}-0`;
    await destination.prepare("bench.bin", temporary, block * blocks, rules);
    const into = await lanes((index) => destination.write("bench.bin", index * block, data));
    await destination.sync("bench.bin");
    await destination.publish("bench.bin", block * blocks, rules);
    await destination.close();
    const source = new ContainerSource(workspace);
    const { version } = await source.open("bench.bin");
    const out = await lanes((index) => source.read("bench.bin", version, index * block, block));
    await source.close();
    print(["  into / out of the container", `${into} / ${out}`]);
  }
}

/*
 * Main
 */

function header(): void {
  print(["", "speed", "time", "cores", "peak memory", "through", "answers 50/95/max %"]);
  print(["", "", "", "command / from / to", "command / from / to", "command"]);
}

async function serve(): Promise<never> {
  const { address, secrets, name } = options;
  if (!address || !secrets) throw new Error("serve needs --address and --secrets.");
  const folder = path.resolve(secrets);
  const tls = await certificate(folder, name, address);
  const node = await backend(name, "leaf", path.join(folder, "ca.crt"));
  const files = path.join(root, "project");
  const projectId = await project(node, files);
  const size = Number(options.size ?? 512);
  await samples(files, size);
  const link = await Helper.start(
    "link",
    String(node.port),
    address,
    String(await freePort()),
    tls,
  );
  const joining = path.join(folder, `${name}.json`);
  await writeFile(
    joining,
    JSON.stringify({
      id: node.id,
      projectId,
      size,
      origin: `https://${address}:${link.port}`,
      token: node.token,
    }),
    { mode: 0o600 },
  );
  started.push(() => rm(joining, { force: true }));
  console.log(`${name} is ready: copy ${joining} to the machine that runs the benchmark.`);
  console.log("Ctrl-C stops it and removes what it wrote.");
  await new Promise(() => undefined);
  return finish(0);
}

async function main(): Promise<void> {
  if (positionals[0] === "serve") return serve();
  const named = positionals.map((name) => {
    if (!RUNS.includes(name as Run)) throw new Error(`Runs: ${RUNS.join(", ")}.`);
    return name as Run;
  });
  const runs = new Set<Run>(named.length > 0 ? named : RUNS.filter((run) => run !== "container"));
  console.log(`load average ${loadAverage()}`);

  if (runs.delete("container")) {
    if (!options.image) throw new Error("container needs --image.");
    await container(options.image);
  }
  if (runs.size === 0) return;

  const secrets = path.resolve(options.secrets ?? path.join(root, "secrets"));
  let size = Number(options.size ?? 512);
  let leaves: Leaf[];
  let command: PeerNode;
  if (options.leaf.length > 0) {
    command = await backend("Command", "command", path.join(secrets, "ca.crt"));
    leaves = [];
    for (const name of options.leaf) {
      const file = path.join(secrets, `${name}.json`);
      const leaf = JSON.parse(readFileSync(file, "utf8")) as {
        id: string;
        projectId: string;
        size: number;
        origin: string;
        token: string;
      };
      await attach(command, leaf.id, [leaf.origin], leaf.token);
      leaves.push({ name, id: leaf.id, projectId: leaf.projectId });
      size = leaf.size;
    }
  } else {
    await certificate(secrets, "command", "127.0.0.1");
    [command, ...leaves] = (await Promise.all([
      backend("Command", "command", path.join(secrets, "ca.crt")),
      localLeaf("LeafA", secrets, size),
      localLeaf("LeafB", secrets, size),
    ])) as unknown as [PeerNode, Leaf, Leaf];
  }
  const [from, to] = leaves;
  if (!from || !to) throw new Error("Name two leaves.");
  const bench = new Bench(command, from, to);
  header();
  if (!from.local) {
    await compare(bench, "Between the real machines", 0, 0, size);
    await bench.measure("  1,000 small files", ["small"]);
    return;
  }
  if (runs.has("unlimited")) await compare(bench, "No limit on the link", 0, 0, size);
  if (runs.has("gigabit")) await compare(bench, "1 Gbit/s, 1 ms", 1000, 1, size);
  if (runs.has("slow")) await compare(bench, "100 Mbit/s, 30 ms", 100, 30, size);
  if (runs.has("small")) {
    console.log("\n100 named files of 4 KB, and 1,000 as a folder");
    const files = Array.from({ length: 1000 }, (_, index) => `small/${index}.txt`);
    // An older version takes no folders, and no more than 100 names at a time.
    const all = options["source-root"]
      ? Array.from({ length: 10 }, (_, call) => files.slice(call * 100, (call + 1) * 100))
      : [["small"]];
    for (const [title, mbit, roundTrip] of [
      ["1 Gbit/s, 1 ms", 1000, 1],
      ["100 Mbit/s, 30 ms", 100, 30],
    ] as const) {
      await bench.links(`speed ${mbit} ${roundTrip}`);
      for (const direct of [true, false]) {
        await bench.route(direct);
        for (const [count, calls] of [
          ["100", [files.slice(0, 100)]],
          ["1,000", all],
        ] as const)
          for (let round = 0; round < Number(options.repeat); round++)
            await bench.measure(`  ${count}: ${title}`, ...calls);
      }
    }
  }
  if (runs.has("cuts")) await cuts(bench, size);
  console.log(`\nload average ${loadAverage()}`);
}

function loadAverage(): string {
  return spawnSync("uptime", { encoding: "utf8" })
    .stdout.replace(/.*load averages?: /u, "")
    .trim();
}

try {
  await main();
  await finish(0);
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  await finish(1);
}
