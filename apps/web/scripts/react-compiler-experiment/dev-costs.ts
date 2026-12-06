/**
 * Efficiency item 3002: one dev-server sample for `run.ts`, in the mode its
 * environment selects (`ORKESTRATOR_REACT_COMPILER`).
 *
 * - `listenMs`: `createServer` with `vite.config.ts` until the server listens
 *   on a free loopback port, with a fresh dependency cache (dependency
 *   pre-bundling then runs in the background, in both modes alike).
 * - `coldTargetTransformMs`: the first transform of the three target modules,
 *   which is when the compiler runs (they load with the native tab, not at
 *   startup).
 * - `hotUpdateMs`: five edits of `NativeComposeBar.tsx` (a trailing comment),
 *   each timed from the write (and the change event the watcher would emit;
 *   the watcher itself is off so no event is missed or merged) until Vite has
 *   sent the HMR update and the
 *   client's re-request of the module has been transformed. The file is
 *   restored byte for byte afterwards, also on failure.
 *
 * Prints one JSON line.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createServer, type ViteDevServer } from "vite";
import { REACT_COMPILER_TARGETS } from "../../react-compiler-experiment";

const WEB_ROOT = path.resolve(import.meta.dir, "../..");
const HOT_TARGET = "src/components/chat/NativeComposeBar.tsx";
const RESERVED_PORTS = new Set([34121, 34122, 45507]);

function freePort(): number {
  for (;;) {
    const server = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
    const port = server.port;
    server.stop(true);
    if (!RESERVED_PORTS.has(port)) return port;
  }
}

async function hotUpdate(server: ViteDevServer, file: string, original: string, edit: number) {
  const hot = server.environments.client.hot;
  const sent = new Promise<void>((resolve) => {
    const send = hot.send.bind(hot);
    hot.send = ((...payload: Parameters<typeof send>) => {
      const message = payload[0] as { type?: string } | string;
      if (
        typeof message === "object" &&
        (message.type === "update" || message.type === "full-reload")
      ) {
        hot.send = send;
        resolve();
      }
      return send(...payload);
    }) as typeof hot.send;
  });
  const started = performance.now();
  writeFileSync(file, `${original}// 3002 hot-update sample ${edit}\n`);
  // The file watcher is off (see createServer below), so announce the change
  // the way it would: a missed or coalesced watcher event must not stall a sample.
  server.watcher.emit("change", file);
  await Promise.race([
    sent,
    Bun.sleep(15_000).then(() => {
      throw new Error(`no HMR update within 15 s for edit ${edit}`);
    }),
  ]);
  await server.transformRequest(`/${HOT_TARGET}?t=${Date.now()}`);
  return performance.now() - started;
}

const cacheDir = mkdtempSync(path.join(tmpdir(), "rc-3002-vite-cache-"));
const port = freePort();
process.env.VITE_DEV_PORT = String(port);
const hotFile = path.join(WEB_ROOT, HOT_TARGET);
const original = readFileSync(hotFile, "utf8");
let server: ViteDevServer | undefined;
try {
  const started = performance.now();
  server = await createServer({
    configFile: path.join(WEB_ROOT, "vite.config.ts"),
    root: WEB_ROOT,
    cacheDir,
    logLevel: "silent",
    server: { port, strictPort: true, host: "127.0.0.1", watch: null },
  });
  await server.listen();
  const listenMs = performance.now() - started;

  const transformStarted = performance.now();
  for (const relative of Object.keys(REACT_COMPILER_TARGETS)) {
    await server.transformRequest(`/${relative}`);
  }
  const coldTargetTransformMs = performance.now() - transformStarted;

  const hotUpdateMs: number[] = [];
  for (let edit = 0; edit < 5; edit++) {
    hotUpdateMs.push(await hotUpdate(server, hotFile, original, edit));
  }
  process.stdout.write(
    `${JSON.stringify({ port, listenMs, coldTargetTransformMs, hotUpdateMs })}\n`,
  );
} finally {
  writeFileSync(hotFile, original);
  await server?.close();
  rmSync(cacheDir, { recursive: true, force: true });
}
