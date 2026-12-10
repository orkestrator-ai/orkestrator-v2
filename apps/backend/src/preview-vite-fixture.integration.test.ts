import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

import { retryOnAddressInUse } from "@orkestrator/protocol/testing/ports";

import { startPreviewVite, type PreviewViteServer } from "./preview-vite-fixture.js";

const viteDir = process.env.ORKESTRATOR_TEST_PREVIEW_VITE_DIR;

/**
 * Starts the fixture at `appDir`. Vite must be told its port up front, so the
 * gap between probing a port and Vite binding it cannot be closed: a port
 * another process takes in between makes the start reject with EADDRINUSE,
 * and it is retried on a freshly probed port.
 */
function startOnProbedPort(appDir: string): Promise<PreviewViteServer> {
  return retryOnAddressInUse(async () => {
    const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response(null) });
    const port = probe.port!;
    await probe.stop();
    return startPreviewVite(appDir, port);
  });
}

test.skipIf(!viteDir)(
  "the launched Vite watcher polls every 100 ms despite inherited settings",
  async () => {
    const appDir = await mkdtemp(join(tmpdir(), "ork-preview-vite-watcher-"));
    const watcherOptions = join(appDir, "watcher.json");
    const polling = process.env.CHOKIDAR_USEPOLLING;
    const interval = process.env.CHOKIDAR_INTERVAL;
    let vite: PreviewViteServer | undefined;
    try {
      await symlink(resolve(viteDir!, "node_modules"), join(appDir, "node_modules"), "junction");
      await writeFile(join(appDir, "index.html"), "<!doctype html><title>Watcher check</title>");
      await writeFile(
        join(appDir, "vite.config.js"),
        `import { writeFileSync } from "node:fs";
      export default {
        plugins: [{
          name: "record-effective-watcher-options",
          configureServer(server) {
            const { usePolling, interval } = server.watcher.options;
            writeFileSync(${JSON.stringify(watcherOptions)}, JSON.stringify({ usePolling, interval }));
          },
        }],
      };`,
      );

      process.env.CHOKIDAR_USEPOLLING = "0";
      process.env.CHOKIDAR_INTERVAL = "5000";
      vite = await startOnProbedPort(appDir);
      expect(JSON.parse(await readFile(watcherOptions, "utf8"))).toEqual({
        usePolling: true,
        interval: 100,
      });
    } finally {
      if (polling === undefined) delete process.env.CHOKIDAR_USEPOLLING;
      else process.env.CHOKIDAR_USEPOLLING = polling;
      if (interval === undefined) delete process.env.CHOKIDAR_INTERVAL;
      else process.env.CHOKIDAR_INTERVAL = interval;
      await vite?.stop();
      await rm(appDir, { recursive: true, force: true });
    }
  },
  20_000,
);

test.skipIf(process.platform === "win32")(
  "kills and reaps a fixture child that ignores SIGTERM",
  async () => {
    const appDir = await mkdtemp(join(tmpdir(), "ork-preview-vite-stubborn-"));
    const binDir = join(appDir, "node_modules/vite/bin");
    let vite: PreviewViteServer | undefined;
    try {
      await mkdir(binDir, { recursive: true });
      await writeFile(
        join(binDir, "vite.js"),
        `process.on("SIGTERM", () => {});
      const arg = (name) => process.argv[process.argv.indexOf(name) + 1];
      Bun.serve({
        hostname: arg("--host"),
        port: Number(arg("--port")),
        fetch: () => new Response(arg("--config")),
      });`,
      );
      vite = await startOnProbedPort(appDir);
      const config = await (await fetch(`http://127.0.0.1:${vite.port}/`)).text();
      expect(await stat(config)).toBeDefined();
      await vite.stop();
      expect(vite.process.signalCode).toBe("SIGKILL");
      await expect(stat(dirname(config))).rejects.toHaveProperty("code", "ENOENT");
    } finally {
      await vite?.stop();
      await rm(appDir, { recursive: true, force: true });
    }
  },
  20_000,
);
