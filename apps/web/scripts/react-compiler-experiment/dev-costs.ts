/**
 * Efficiency item 3002: one dev-server sample per child process.
 * Measures config load through listen, the first transform of the three
 * compiler targets, and five compose-bar edits through HMR and re-transform.
 * The edits live in a Vite load hook for this server only.
 */
import { randomInt } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createServer, normalizePath, type HotPayload, type ViteDevServer } from "vite";
import { REACT_COMPILER_TARGETS } from "../../react-compiler-experiment";

const WEB_ROOT = path.resolve(import.meta.dirname, "../..");
const HOT_URL = "/src/components/chat/NativeComposeBar.tsx";
const HOT_FILE = normalizePath(path.join(WEB_ROOT, HOT_URL));
const LOOPBACK = "127.0.0.1";

interface HotSample {
  source: string;
  timestamp?: number;
}

async function listen(cacheDir: string, hotSample: HotSample) {
  // Vite 8 probes and releases a port internally when passed port 0. Try
  // strict binds in the dynamic range and retry only a bind collision.
  for (let attempt = 1; ; attempt++) {
    const port = randomInt(49152, 65536);
    const started = performance.now();
    const server = await createServer({
      configFile: path.join(WEB_ROOT, "vite.config.ts"),
      root: WEB_ROOT,
      cacheDir,
      logLevel: "silent",
      server: { port, strictPort: true, host: LOOPBACK, watch: null },
      plugins: [
        {
          name: "orkestrator-react-compiler-hmr-sample",
          enforce: "pre",
          load(id) {
            if (id === HOT_FILE) return hotSample.source;
          },
          hotUpdate: {
            order: "pre",
            handler(context) {
              if (this.environment.name !== "client" || context.file !== HOT_FILE) return;
              hotSample.timestamp = context.timestamp;
              context.read = () => hotSample.source;
            },
          },
        },
      ],
    });
    try {
      await server.listen();
      return { server, port, listenMs: performance.now() - started };
    } catch (error) {
      await server.close();
      const collision =
        error instanceof Error &&
        (("code" in error && error.code === "EADDRINUSE") ||
          error.message === `Port ${port} is already in use`);
      if (attempt === 5 || !collision) throw error;
    }
  }
}

async function hotUpdate(server: ViteDevServer, hotSample: HotSample, source: string) {
  const hot = server.environments.client.hot;
  const send = hot.send;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  const notification = new Promise<{ kind: "hmr" | "full-reload"; timestamp: number }>(
    (resolve, reject) => {
      timeout = setTimeout(
        () => reject(new Error(`no HMR update within 15 s for ${HOT_URL}`)),
        15_000,
      );
      hot.send = ((...args: Parameters<typeof send>) => {
        const message = args[0] as HotPayload | string;
        if (typeof message === "object") {
          if (message.type === "update") {
            const update = message.updates.find(
              ({ acceptedPath, timestamp }) =>
                acceptedPath === HOT_URL && timestamp === hotSample.timestamp,
            );
            if (update) resolve({ kind: "hmr", timestamp: update.timestamp });
          } else if (
            message.type === "full-reload" &&
            message.triggeredBy === HOT_FILE &&
            hotSample.timestamp !== undefined
          ) {
            resolve({ kind: "full-reload", timestamp: hotSample.timestamp });
          }
        }
        return Reflect.apply(send, hot, args);
      }) as typeof send;
    },
  );

  const started = performance.now();
  try {
    hotSample.source = source;
    hotSample.timestamp = undefined;
    // Feed the precise change to Vite with the real watcher disabled.
    server.watcher.emit("change", HOT_FILE);
    const { kind, timestamp } = await notification;
    if (!(await server.transformRequest(`${HOT_URL}?t=${timestamp}`))) {
      throw new Error(`HMR request did not transform ${HOT_URL}`);
    }
    return { kind, ms: performance.now() - started };
  } finally {
    hot.send = send;
    clearTimeout(timeout);
  }
}

const cacheDir = mkdtempSync(path.join(tmpdir(), "rc-3002-vite-cache-"));
let server: ViteDevServer | undefined;
try {
  // Use React Fast Refresh even when launched from a packaged app's shell.
  process.env.NODE_ENV = "development";
  process.env.VITE_DEV_HOST = "";
  const original = readFileSync(HOT_FILE, "utf8");
  const hotSample = { source: original };
  const sample = await listen(cacheDir, hotSample);
  server = sample.server;

  const transformStarted = performance.now();
  for (const relative of Object.keys(REACT_COMPILER_TARGETS)) {
    if (!(await server.transformRequest(`/${relative}`))) {
      throw new Error(`No transform result for ${relative}`);
    }
  }
  const coldTargetTransformMs = performance.now() - transformStarted;

  const updates: Awaited<ReturnType<typeof hotUpdate>>[] = [];
  for (let edit = 0; edit < 5; edit++) {
    updates.push(await hotUpdate(server, hotSample, `${original}\n// 3002 HMR sample ${edit}\n`));
  }
  process.stdout.write(
    `${JSON.stringify({ port: sample.port, listenMs: sample.listenMs, coldTargetTransformMs, updates })}\n`,
  );
} finally {
  try {
    await server?.close();
  } finally {
    rmSync(cacheDir, { recursive: true, force: true });
  }
}
