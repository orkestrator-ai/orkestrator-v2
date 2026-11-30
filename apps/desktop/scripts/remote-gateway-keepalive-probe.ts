/**
 * Whether Electron main's requests to a remote gateway reuse their connection
 * after an idle pause (`electron/remote-gateway-dispatcher.ts`):
 *
 *   mise exec -- bun apps/desktop/scripts/remote-gateway-keepalive-probe.ts [--idle-ms 10000]
 *
 * Bundles `remote-gateway-keepalive-probe-runtime.ts` and runs it in this
 * checkout's Electron as Node (its own undici, not Bun's fetch), against a
 * loopback HTTP server that keeps idle connections and sends no keep-alive
 * hint, as Tailscale Serve in front of a gateway does. Reports how many
 * TCP connections two requests `--idle-ms` apart opened with `fetch`'s default
 * dispatcher and with the pool: 2 means the client dropped the idle connection
 * and paid a new handshake, 1 that it reused it. Prints JSON; exits 1 unless
 * the pool reused the connection.
 */
import { spawnSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";

const { values } = parseArgs({ options: { "idle-ms": { type: "string", default: "10000" } } });
const idleMs = Number(values["idle-ms"]);
if (!Number.isFinite(idleMs) || idleMs < 0) throw new Error("--idle-ms must be >= 0");

const directory = await mkdtemp(path.join(os.tmpdir(), "ork-keepalive-probe-"));
try {
  const built = await Bun.build({
    entrypoints: [path.join(import.meta.dir, "remote-gateway-keepalive-probe-runtime.ts")],
    target: "node",
    format: "esm",
    outdir: directory,
    naming: "runtime.mjs",
  });
  if (!built.success) throw new Error(built.logs.map(String).join("\n"));
  const run = spawnSync(
    path.join(import.meta.dir, "../node_modules/.bin/electron"),
    [path.join(directory, "runtime.mjs"), String(idleMs)],
    {
      env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
      encoding: "utf8",
      timeout: idleMs + 60_000,
      maxBuffer: 64 * 1024,
    },
  );
  if (run.status !== 0) throw new Error(`Electron exited with ${run.status}: ${run.stderr}`);
  const line = run.stdout.trim().split("\n").at(-1) ?? "";
  console.log(line);
  const result = JSON.parse(line) as { connections: { pool: number } };
  process.exitCode = result.connections.pool === 1 ? 0 : 1;
} finally {
  await rm(directory, { recursive: true, force: true });
}
