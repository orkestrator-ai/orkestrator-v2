import { afterEach, describe, expect, jest, mock, spyOn, test } from "bun:test";
import * as fs from "node:fs/promises";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import {
  PREVIEW_VITE_READY_ENV,
  PREVIEW_VITE_READY_HEADER,
  PREVIEW_VITE_READY_PATH,
  PREVIEW_VITE_WATCH,
  startPreviewVite,
  writePreviewViteConfig,
} from "./preview-vite-fixture.js";

type Config = { server?: { port?: number; watch?: Record<string, unknown> }; base?: string };
type ConfigFactory = (env: { command: string; mode: string }) => Promise<Config>;

const fixtureDir = resolve(import.meta.dir, "../../../test-fixtures/preview-vite");
const env = { command: "serve", mode: "development" };
const temporary: string[] = [];

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "ork-preview-vite-fixture-test-"));
  temporary.push(dir);
  return dir;
}

async function load(configFile: string): Promise<ConfigFactory> {
  const module = (await import(pathToFileURL(configFile).href)) as { default: ConfigFactory };
  return module.default;
}

afterEach(async () => {
  jest.useRealTimers();
  mock.restore();
  for (const dir of temporary.splice(0)) await rm(dir, { recursive: true, force: true });
});

describe("writePreviewViteConfig", () => {
  test("loads the pinned fixture's own config and only switches its watcher to polling", async () => {
    const outDir = await tempDir();
    const file = await writePreviewViteConfig(fixtureDir, outDir);
    expect(file.startsWith(outDir)).toBe(true);
    const config = await (await load(file))(env);
    expect(config).toEqual({ server: { watch: { usePolling: true, interval: 100 } } });
    expect(PREVIEW_VITE_WATCH).toEqual({ usePolling: true, interval: 100 });
  });

  test("keeps the rest of a function config, including other server and watch options", async () => {
    const appDir = await tempDir();
    await writeFile(
      join(appDir, "vite.config.js"),
      [
        "export default async ({ command }) => ({",
        "  base: `/${command}/`,",
        '  server: { port: 4321, watch: { ignored: ["**/tmp/**"], usePolling: false } },',
        "});",
        "",
      ].join("\n"),
    );
    const config = await (await load(await writePreviewViteConfig(appDir, await tempDir())))(env);
    expect(config).toEqual({
      base: "/serve/",
      server: {
        port: 4321,
        watch: { ignored: ["**/tmp/**"], usePolling: true, interval: 100 },
      },
    });
  });
});

describe("startPreviewVite", () => {
  test("waits for readiness and joins concurrent stops through forced exit", async () => {
    jest.useFakeTimers();
    const exit = Promise.withResolvers<number>();
    const child = {
      exitCode: null,
      signalCode: null,
      exited: exit.promise,
      kill: mock(),
    };
    const spawn = spyOn(Bun, "spawn").mockReturnValue(child as unknown as Bun.Subprocess);
    const token = "222f254b-afca-4114-8ce3-16a60efa60a4";
    spyOn(crypto, "randomUUID").mockReturnValue(token);
    spyOn(Bun, "sleep").mockResolvedValue(undefined);
    const fetch = spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response(null))
      .mockResolvedValueOnce(
        new Response(null, { headers: { [PREVIEW_VITE_READY_HEADER]: token } }),
      );

    const server = await startPreviewVite(fixtureDir, 4321);
    const [argv, options] = spawn.mock.calls[0]!;
    const config = (argv as string[])[3]!;
    try {
      expect(argv).toEqual([
        process.execPath,
        join(fixtureDir, "node_modules/vite/bin/vite.js"),
        "--config",
        config,
        "--host",
        "127.0.0.1",
        "--port",
        "4321",
        "--strictPort",
      ]);
      expect(options?.cwd).toBe(fixtureDir);
      expect(options?.env).toMatchObject({
        CHOKIDAR_USEPOLLING: "true",
        CHOKIDAR_INTERVAL: "100",
        [PREVIEW_VITE_READY_ENV]: token,
      });
      expect(await (await load(config))(env)).toEqual({ server: { watch: PREVIEW_VITE_WATCH } });
      expect(fetch).toHaveBeenCalledTimes(2);
      expect(fetch).toHaveBeenLastCalledWith(`http://127.0.0.1:4321${PREVIEW_VITE_READY_PATH}`, {
        signal: expect.any(AbortSignal),
        redirect: "manual",
      });

      const stopped = server.stop();
      expect(server.stop()).toBe(stopped);
      expect(child.kill.mock.calls).toEqual([["SIGTERM"]]);
      jest.advanceTimersByTime(5_000);
      expect(child.kill.mock.calls).toEqual([["SIGTERM"], ["SIGKILL"]]);
      // The mock child has received SIGKILL but has yet to report its exit.
      expect(await fs.stat(config)).toBeDefined();
    } finally {
      exit.resolve(137);
      await server.stop();
    }
    await expect(fs.stat(join(config, ".."))).rejects.toHaveProperty("code", "ENOENT");
  });

  test("removes the generated directory when writing the config fails", async () => {
    const configWriteError = new Error("config write failed");
    const writeFile = fs.writeFile;
    const write = spyOn(fs, "writeFile").mockImplementationOnce(async (path, ...args) => {
      await writeFile(path, ...args);
      throw configWriteError;
    });
    const spawn = spyOn(Bun, "spawn").mockImplementation(() => {
      throw new Error("unexpected spawn");
    });

    await expect(startPreviewVite(fixtureDir, 4321)).rejects.toBe(configWriteError);
    expect(spawn).not.toHaveBeenCalled();
    const config = write.mock.calls[0]![0] as string;
    await expect(fs.stat(join(config, ".."))).rejects.toHaveProperty("code", "ENOENT");
  });

  test("rejects startup and removes the config when the child exits before readiness", async () => {
    const spawn = spyOn(Bun, "spawn").mockReturnValue({
      exitCode: 1,
      signalCode: null,
    } as unknown as Bun.Subprocess);
    const fetch = spyOn(globalThis, "fetch");

    await expect(startPreviewVite(fixtureDir, 4321)).rejects.toThrow("exited before readiness (1)");
    expect(fetch).not.toHaveBeenCalled();
    const config = (spawn.mock.calls[0]![0] as string[])[3]!;
    await expect(fs.stat(join(config, ".."))).rejects.toHaveProperty("code", "ENOENT");
  });

  test.each([
    [
      "Vite's --strictPort refusal",
      "error when starting dev server:\nError: Port 4321 is already in use\n",
    ],
    ["Bun.serve's refusal", "error: Failed to start server. Is port 4321 in use?\n"],
    ["a raw EADDRINUSE", "Error: listen EADDRINUSE: address already in use 127.0.0.1:4321\n"],
  ])("reports %s as EADDRINUSE so the caller can retry on another port", async (_, stderr) => {
    const spawn = spyOn(Bun, "spawn").mockReturnValue({
      exitCode: 1,
      signalCode: null,
      stderr: new Response(stderr).body,
    } as unknown as Bun.Subprocess);

    const error = await startPreviewVite(fixtureDir, 4321).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(Error);
    expect(error).toMatchObject({
      code: "EADDRINUSE",
      message: "Vite fixture could not bind port 4321: address already in use",
    });
    expect(spawn.mock.calls[0]![1]).toMatchObject({ stderr: "pipe" });
    const config = (spawn.mock.calls[0]![0] as string[])[3]!;
    await expect(fs.stat(join(config, ".."))).rejects.toHaveProperty("code", "ENOENT");
  });

  test("keeps any other early exit a plain startup failure", async () => {
    spyOn(Bun, "spawn").mockReturnValue({
      exitCode: 1,
      signalCode: null,
      stderr: new Response("SyntaxError: Unexpected token in vite.config.js\n").body,
    } as unknown as Bun.Subprocess);

    const error = await startPreviewVite(fixtureDir, 4321).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe("Vite fixture exited before readiness (1)");
    expect(error).not.toHaveProperty("code");
  });
});
