import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { freeLoopbackPort, releaseLoopbackPorts } from "@orkestrator/protocol/testing/ports";
import {
  FIXTURE_IDENTITY_HEADER,
  FIXTURE_IDENTITY_PATH,
  FIXTURE_OUT_DIR_ENV,
} from "../../e2e/fixture-server-identity";
import { FIXTURE_SERVER_ENV } from "../../e2e/fixture-server-mode";
import { KEEP_PRIVATE_TMPDIR_ENV, PRIVATE_TMPDIR_ENV } from "../private-tmpdir";
import { PARENT_TMPDIR_ENV } from "../temp-sweep";

const repository = path.resolve(import.meta.dir, "../..");
const configPath = path.join(repository, "e2e/playwright.config.ts");
const setupPath = path.join(repository, "e2e/fixture-server-setup.ts");
const playwrightTest = path.join(path.dirname(require.resolve("@playwright/test")), "index.mjs");
const roots: string[] = [];
const servers: Server[] = [];

afterEach(async () => {
  for (const server of servers.splice(0)) await close(server);
  await releaseLoopbackPorts();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function listen(server: Server, port = 0): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => {
      server.removeListener("error", reject);
      resolve((server.address() as AddressInfo).port);
    });
  });
}

function close(server: Server): Promise<void> {
  return new Promise((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections();
  });
}

function tempRoot(): string {
  const root = mkdtempSync(path.join(process.env[PARENT_TMPDIR_ENV] || tmpdir(), "ork-pw-start-"));
  roots.push(root);
  return root;
}

async function run(command: string[], env = process.env) {
  const runner = Bun.spawn(command, { cwd: repository, env, stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(runner.stdout).text(),
    new Response(runner.stderr).text(),
    runner.exited,
  ]);
  return { output: `${stdout}\n${stderr}`, exitCode };
}

/**
 * Runs the mobile shell CI job's own build step as a job does. `locked` tells
 * whether Vite put its lock against a second build in this build's own cache
 * directory, which the script removes when it ends.
 */
async function runBuildStep(job: string) {
  const runnerTemp = path.join(job, "runner temp");
  mkdirSync(runnerTemp, { recursive: true });
  const outputs = path.join(job, "github-output");
  writeFileSync(outputs, "previous=step\n");
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    RUNNER_TEMP: runnerTemp,
    GITHUB_OUTPUT: outputs,
    NODE_ENV: "production",
  };
  delete env[FIXTURE_OUT_DIR_ENV];
  let ended = false;
  const build = run(["bash", "scripts/build-component-fixture.sh"], env).finally(() => {
    ended = true;
  });
  let locked = false;
  while (!ended && !locked) {
    locked = readdirSync(runnerTemp).some(
      (name) =>
        name.startsWith("component-fixture-cache.") &&
        existsSync(path.join(runnerTemp, name, "lock")),
    );
    await Bun.sleep(20);
  }
  return { ...(await build), locked, runnerTemp, outputs };
}

const specMarker = "FIXTURE_STARTUP_SPEC_RAN";

async function runPlaywright({
  root,
  port,
  mode = "build",
  prebuilt,
  temp = root,
  webServer = "actual.webServer",
  spec = "",
}: {
  root: string;
  port: number;
  mode?: "build" | "dev" | "prebuilt";
  prebuilt?: { directory: string; digest: string };
  temp?: string;
  webServer?: string;
  spec?: string;
}) {
  writeFileSync(path.join(root, "package.json"), '{"type":"module"}');
  writeFileSync(
    path.join(root, "playwright.config.ts"),
    `
    import actual from ${JSON.stringify(configPath)};
    export default { ...actual, globalSetup: ${JSON.stringify(setupPath)},
      webServer: ${webServer},
      testDir: ".", testMatch: "startup.spec.ts", testIgnore: [], workers: 1, retries: 0,
      outputDir: "./results", projects: [{ name: "fixture-startup" }], reporter: "line" };
    `,
  );
  writeFileSync(
    path.join(root, "startup.spec.ts"),
    `
    import { expect, test } from ${JSON.stringify(playwrightTest)};
    import { existsSync } from "node:fs";
    import path from "node:path";
    test("${specMarker}", async ({ baseURL }) => {
      ${spec}
    });
    `,
  );
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    TMPDIR: temp,
    ORKESTRATOR_E2E_PORT: String(port),
    ORKESTRATOR_FIXTURE_TEST_DOLLAR: "expanded-by-shell",
    [FIXTURE_SERVER_ENV]: mode,
    [FIXTURE_OUT_DIR_ENV]: prebuilt?.directory,
    ORKESTRATOR_E2E_FIXTURE_DIGEST: prebuilt?.digest,
  };
  for (const key of [
    PRIVATE_TMPDIR_ENV,
    PARENT_TMPDIR_ENV,
    KEEP_PRIVATE_TMPDIR_ENV,
    "JEST_WORKER_ID",
    "BUN_TEST_WORKER_ID",
    "TEST_WORKER_INDEX",
    "CI",
    "ORKESTRATOR_REVIEW_VALIDATION",
    "ORKESTRATOR_VALIDATION_GRANTED_WORKERS",
  ]) {
    delete env[key];
  }
  return run(
    [
      "bunx",
      "playwright",
      "test",
      "--config",
      path.join(root, "playwright.config.ts"),
      "--global-timeout=90000",
    ],
    env,
  );
}

describe.skipIf(process.platform === "win32")("component fixture startup", () => {
  test("fresh previews share a job build and reject a changed entry before specs run", async () => {
    const root = tempRoot();
    const directory = path.join(root, "job build");
    mkdirSync(directory);
    const page = "<!doctype html><title>Job fixture</title>";
    const entry = path.join(directory, "index.html");
    writeFileSync(entry, page);
    const prebuilt = { directory, digest: createHash("sha256").update(page).digest("hex") };
    const preview = async () =>
      runPlaywright({
        root,
        port: await freeLoopbackPort(),
        mode: "prebuilt",
        prebuilt,
      });
    for (let attempt = 0; attempt < 2; attempt++) {
      const result = await preview();
      expect(result.exitCode, result.output).toBe(0);
      expect(result.output).toContain("1 passed");
    }
    writeFileSync(entry, "<!doctype html><title>Another build</title>");
    const changed = await preview();
    expect(changed.exitCode, changed.output).toBe(1);
    expect(changed.output).toContain("does not match this job's component build");
    expect(changed.output).not.toContain(specMarker);
    // A job that lost the build step's digest output must not preview at all.
    const unverified = await runPlaywright({
      root,
      port: await freeLoopbackPort(),
      mode: "prebuilt",
      prebuilt: { directory, digest: "" },
    });
    expect(unverified.exitCode, unverified.output).toBe(1);
    expect(unverified.output).toContain("Missing ORKESTRATOR_E2E_FIXTURE_DIGEST");
    expect(unverified.output).not.toContain(specMarker);
  }, 120_000);

  // The mobile shell CI job's own build step (scripts/build-component-fixture.sh),
  // run twice at once in this checkout, then previewed in prebuilt mode by the
  // real config.
  test.skipIf(process.platform === "darwin")(
    "two CI build steps run at once and a real build passes the preview's digest check",
    async () => {
      const root = tempRoot();
      const builds = await Promise.all(
        ["job", "other job"].map((job) => runBuildStep(path.join(root, job))),
      );
      for (const build of builds) {
        expect(build.exitCode, build.output).toBe(0);
        // Two builds can start so close together that Vite misses a lock they
        // share, so a passing pair alone does not show that they have their own.
        expect(build.locked, build.output).toBe(true);
      }
      const { runnerTemp, outputs } = builds[0]!;
      const published = Object.fromEntries(
        readFileSync(outputs, "utf8")
          .trim()
          .split("\n")
          .map((line) => line.split(/=(.*)/s, 2) as [string, string]),
      );
      expect(Object.keys(published)).toEqual(["previous", "directory", "digest"]);
      const directory = published.directory!;
      expect(path.dirname(directory)).toBe(runnerTemp);
      expect(path.basename(directory)).toMatch(/^component-fixture\.[A-Za-z0-9]{8}$/);
      const entry = path.join(directory, "index.html");
      const html = readFileSync(entry);
      expect(published.digest).toBe(createHash("sha256").update(html).digest("hex"));
      const text = html.toString("utf8");
      expect(text).toEndWith(`\n<!-- fixture ${path.basename(directory)} -->\n`);
      expect(text).toMatch(/src="\/assets\/[^"]+-[A-Za-z0-9_-]{8}\.js"/);
      // The build is shared by three checks, so none of them may change it.
      expect(statSync(entry).mode & 0o222).toBe(0);
      const result = await runPlaywright({
        root,
        port: await freeLoopbackPort(),
        mode: "prebuilt",
        prebuilt: { directory, digest: published.digest! },
        spec: `
        const page = await fetch(baseURL);
        expect(page.ok).toBe(true);
        const html = await page.text();
        expect(html).toContain("Orkestrator browser fixtures");
        expect(html).toContain(${JSON.stringify(`<!-- fixture ${path.basename(directory)} -->`)});
        const script = html.match(/src="(\\/assets\\/[^"]+\\.js)"/)?.[1];
        expect(script).toBeTruthy();
        const asset = await fetch(new URL(script, baseURL));
        expect(asset.ok).toBe(true);
      `,
      });
      expect(result.exitCode, result.output).toBe(0);
      expect(result.output).toContain("1 passed");
    },
    180_000,
  );

  test("dev mode refuses to reuse one of two Vite previews that serve the SPA fallback", async () => {
    const root = tempRoot();
    const dist = path.join(root, "dist");
    mkdirSync(dist);
    writeFileSync(path.join(dist, "index.html"), "<!doctype html><title>Static fixture</title>");
    const port = await freeLoopbackPort();
    // Playwright starts its servers in order. The second preview starts beside
    // the first, as in another run of this file, and Vite refuses it unless
    // each has its own cache directory, where Vite keeps its lock. The actual
    // dev webServer then sees an occupied URL and takes the reuse path.
    const preview = (previewPort: number) => `{
        ...actual.webServer,
        command: "bunx vite preview --config vite.fixture.config.ts --host 127.0.0.1 --port ${previewPort} --strictPort",
        url: "http://127.0.0.1:${previewPort}",
        env: {
          ${FIXTURE_OUT_DIR_ENV}: ${JSON.stringify(dist)},
          ORKESTRATOR_VITE_CACHE_DIR: ${JSON.stringify(path.join(root, `vite-cache-${previewPort}`))},
        },
        reuseExistingServer: false,
      }`;
    const result = await runPlaywright({
      root,
      port,
      mode: "dev",
      webServer: `[${preview(port)}, ${preview(await freeLoopbackPort())}, actual.webServer]`,
    });
    expect(result.exitCode, result.output).toBe(1);
    expect(result.output).toContain("Expected the fixture dev server for this checkout.");
    expect(result.output).not.toContain(specMarker);
  }, 120_000);

  // What flake 11155 was: another program's server on the port that the test had
  // picked. The port is taken here on purpose, between the pick and the start.
  test("a port taken before the run starts is named in the error", async () => {
    const root = tempRoot();
    const port = await freeLoopbackPort();
    const other = createServer((_request, response) => response.end("another program"));
    servers.push(other);
    await listen(other, port);
    const result = await runPlaywright({ root, port });
    expect(result.exitCode, result.output).toBe(1);
    expect(result.output).toContain(`http://127.0.0.1:${port} is already used`);
    expect(result.output).not.toContain(specMarker);
  }, 120_000);

  test("a listener that binds after the build command starts cannot release any specs", async () => {
    const root = tempRoot();
    const port = await freeLoopbackPort();
    let foreignPort: number | undefined;
    const foreign = createServer((request, response) => {
      if (request.url === FIXTURE_IDENTITY_PATH) {
        response.writeHead(204, { [FIXTURE_IDENTITY_HEADER]: "build-another-run" }).end();
        return;
      }
      response.end("foreign fixture");
    });
    servers.push(foreign);
    const control = createServer(async (_request, response) => {
      try {
        foreignPort = await listen(foreign, port);
        response.end("bound");
      } catch {
        response.writeHead(500).end();
      }
    });
    servers.push(control);
    const controlPort = await listen(control);
    writeFileSync(
      path.join(root, "hold-build.ts"),
      `
      const response = await fetch("http://127.0.0.1:${controlPort}");
      if (!response.ok) throw new Error("Could not bind the foreign listener");
      setInterval(() => {}, 1000);
      `,
    );
    // Stand in for the build step so the bind always occurs after Playwright's
    // initial probe and before our preview can bind.
    const result = await runPlaywright({
      root,
      port,
      webServer: `{ ...actual.webServer,
        command: "bun hold-build.ts && " + actual.webServer.command,
        cwd: ${JSON.stringify(root)},
      }`,
    });
    expect(foreignPort, result.output).toBe(port);
    expect(result.exitCode, result.output).toBe(1);
    expect(result.output).toContain(`Port ${port} is already in use`);
    expect(result.output).toContain("Expected the fixture preview for this run.");
    expect(result.output).not.toContain(specMarker);
  }, 120_000);

  // macOS deliberately replaces long custom temp roots with /private/tmp.
  test.skipIf(process.platform === "darwin")(
    "build and preview share the owned output directory with a literal dollar sign",
    async () => {
      const root = tempRoot();
      const temp = path.join(root, "$ORKESTRATOR_FIXTURE_TEST_DOLLAR");
      mkdirSync(temp);
      const result = await runPlaywright({
        root,
        port: await freeLoopbackPort(),
        temp,
        spec: `
        const tmp = process.env[${JSON.stringify(PRIVATE_TMPDIR_ENV)}];
        expect(tmp).toContain("$ORKESTRATOR_FIXTURE_TEST_DOLLAR");
        expect(existsSync(path.join(tmp, "component-fixture/index.html"))).toBe(true);
        const response = await fetch(baseURL);
        expect(response.ok).toBe(true);
        expect(await response.text()).toContain("Orkestrator browser fixtures");
      `,
      });
      expect(result.exitCode, result.output).toBe(0);
      expect(result.output).toContain("1 passed");
    },
    120_000,
  );
});

const legacyRevision = "6e072c3cf";
const hasLegacyRevision =
  Bun.spawnSync(["git", "cat-file", "-e", `${legacyRevision}^{commit}`], { cwd: repository })
    .exitCode === 0;

test.skipIf(!hasLegacyRevision || process.platform === "win32")(
  "the design benchmark builds a fresh archive that predates the fixture registry",
  async () => {
    const dist = path.join(tempRoot(), "dist");
    const result = await run([
      process.execPath,
      "e2e/perf/design-canvas-perf.ts",
      "--rev",
      legacyRevision,
      "--dist",
      dist,
      "--port",
      String(await freeLoopbackPort()),
      "--skip-canvas",
      "--skip-library",
    ]);
    expect(result.exitCode, result.output).toBe(0);
    expect(result.output).toContain(`web code from ${legacyRevision}`);
    expect(await Bun.file(path.join(dist, "index.html")).exists()).toBe(true);
  },
  180_000,
);
