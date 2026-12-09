import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import { PREVIEW_VITE_WATCH, writePreviewViteConfig } from "./preview-vite-fixture.js";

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
