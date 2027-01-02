import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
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
import { tmpdir } from "node:os";
import path from "node:path";
import { parseSync } from "oxc-parser";
import {
  FIXTURE_OUT_DIR_ENV,
  FIXTURE_PREVIEW_IDENTITY_ENV,
} from "../../e2e/fixture-server-identity";
import { FIXTURE_SERVER_ENV, fixtureServerMode } from "../../e2e/fixture-server-mode";

// The component suite builds its fixture page and serves the build, because
// the dev server's unbundled page loads were half the suite's time
// (docs/development/testing-guide.md, "The fixture server").

const root = path.resolve(import.meta.dir, "../..");
const configPath = path.join(root, "e2e/playwright.config.ts");
const { JEST_WORKER_ID: _jest, BUN_TEST_WORKER_ID: _worker, ...childEnv } = process.env;

interface WebServer {
  command: string;
  cwd: string;
  url: string;
  env?: Record<string, string>;
  reuseExistingServer: boolean;
}

/** Loads the real config in a child so its TMPDIR and handlers stay there. */
function loadConfig(env: Record<string, string>) {
  const { [FIXTURE_OUT_DIR_ENV]: _outDir, ...inherited } = childEnv;
  return spawnSync(
    process.execPath,
    [
      "-e",
      `const { default: config } = await import(${JSON.stringify(configPath)});
       process.stdout.write(JSON.stringify(config.webServer));`,
    ],
    { cwd: root, env: { ...inherited, ...env }, encoding: "utf8", timeout: 10_000 },
  );
}

/** The real config's `webServer`. */
function webServerFor(env: Record<string, string>): WebServer {
  const run = loadConfig(env);
  expect(run.status, run.stderr).toBe(0);
  return JSON.parse(run.stdout) as WebServer;
}

describe("fixtureServerMode", () => {
  test("builds by default and accepts the dev server on request", () => {
    expect(fixtureServerMode({})).toBe("build");
    expect(fixtureServerMode({ [FIXTURE_SERVER_ENV]: "" })).toBe("build");
    expect(fixtureServerMode({ [FIXTURE_SERVER_ENV]: "dev" })).toBe("dev");
  });

  test("accepts the mobile shell job's prebuilt mode", () => {
    expect(fixtureServerMode({ [FIXTURE_SERVER_ENV]: "prebuilt" })).toBe("prebuilt");
  });

  test("refuses an unknown mode rather than guessing", () => {
    expect(() => fixtureServerMode({ [FIXTURE_SERVER_ENV]: "static" })).toThrow(
      /Unsupported ORKESTRATOR_E2E_FIXTURE_SERVER/,
    );
  });
});

/** Loads the real Vite config in Node, whose resolver, unlike Bun's, adds no extensions. */
function loadViteConfig(
  configLoader: "bundle" | "native",
  { output = "config.plugins[0].name", cacheDir }: { output?: string; cacheDir?: string } = {},
) {
  const {
    VITE_CONFIG_NATIVE_IGNORE_WARNING: _ignore,
    ORKESTRATOR_VITE_CACHE_DIR: _cacheDir,
    ...env
  } = childEnv;
  if (cacheDir) env.ORKESTRATOR_VITE_CACHE_DIR = cacheDir;
  return spawnSync(
    "node",
    [
      "--input-type=module",
      "-e",
      `import { loadConfigFromFile } from "vite";
       const loaded = await loadConfigFromFile(
         { command: "serve", mode: "development" }, "vite.fixture.config.ts",
         process.cwd(), "warn", undefined, ${JSON.stringify(configLoader)},
       );
       const { config } = loaded;
       process.stdout.write(String(${output}));`,
    ],
    { cwd: path.join(root, "apps/web"), env, encoding: "utf8", timeout: 10_000 },
  );
}

describe("the fixture's Vite config", () => {
  test("loads without the native config loader compatibility warning", () => {
    const run = loadViteConfig("bundle");
    expect(run.status, run.stderr).toBe(0);
    expect(run.stdout).toBe("orkestrator-fixture-server-identity");
    expect(run.stderr).not.toContain("configLoader: 'native'");
  });

  test("resolves its local imports under Vite's native config loader", () => {
    const run = loadViteConfig("native");
    expect(run.status, run.stderr).toBe(0);
    expect(run.stdout).toBe("orkestrator-fixture-server-identity");
  });

  // Vite's lock against a second build or preview is a file in this directory.
  test.each([undefined, "/private/vite-cache"])("takes its cache directory from %p", (cacheDir) => {
    const run = loadViteConfig("bundle", { output: "config.cacheDir", cacheDir });
    expect(run.status, run.stderr).toBe(0);
    expect(run.stdout).toBe(String(cacheDir));
  });
});

describe("the CI build step", () => {
  const roots: string[] = [];
  afterEach(() => {
    for (const directory of roots.splice(0)) rmSync(directory, { recursive: true, force: true });
  });

  /** Runs the real script with a stand-in for the build, which takes seconds. */
  function buildWith(buildStatus: number) {
    const temp = mkdtempSync(path.join(tmpdir(), "ork-fixture-build-"));
    roots.push(temp);
    const bin = path.join(temp, "bin");
    mkdirSync(bin);
    writeFileSync(
      path.join(bin, "bun"),
      `#!/bin/bash
[ -d "$ORKESTRATOR_VITE_CACHE_DIR" ] || exit 9
printf %s "$ORKESTRATOR_VITE_CACHE_DIR" > "$RUNNER_TEMP/cache-path"
mkdir "$ORKESTRATOR_VITE_CACHE_DIR/lock"
echo page > "$${FIXTURE_OUT_DIR_ENV}/index.html"
exit ${buildStatus}
`,
      { mode: 0o755 },
    );
    const outputs = path.join(temp, "github-output");
    writeFileSync(outputs, "");
    const run = spawnSync("bash", [path.join(root, "scripts/build-component-fixture.sh")], {
      env: {
        ...childEnv,
        PATH: `${bin}${path.delimiter}${process.env.PATH}`,
        RUNNER_TEMP: temp,
        GITHUB_OUTPUT: outputs,
      },
      encoding: "utf8",
      timeout: 10_000,
    });
    return {
      run,
      temp,
      cache: readFileSync(path.join(temp, "cache-path"), "utf8"),
      published: readFileSync(outputs, "utf8"),
    };
  }

  test.each([0, 1])("gives a build that exits %p a private cache and removes it", (status) => {
    const { run, temp, cache, published } = buildWith(status);
    expect(run.status, run.stderr).toBe(status);
    expect(path.dirname(cache)).toBe(temp);
    expect(existsSync(cache)).toBe(false);
    // The cache is never the directory that the job serves.
    if (status === 0) expect(published).toMatch(/^directory=.+\ndigest=[0-9a-f]{64}\n$/);
    else expect(published).toBe("");
    expect(published).not.toContain(cache);
  });
});

describe("the component suite's fixture server", () => {
  test("fixture renderers mount through the helper that starts renderer logging", () => {
    const fixtures = path.join(root, "e2e/fixture");
    const mounts = readdirSync(fixtures, { recursive: true, encoding: "utf8" }).filter((file) => {
      if (!/\.[cm]?[jt]sx?$/.test(file)) return false;
      const source = readFileSync(path.join(fixtures, file), "utf8");
      if (!source.includes("react-dom/client")) return false;
      const { program, errors } = parseSync(file, source);
      expect(
        errors.map((error) => error.message),
        file,
      ).toEqual([]);
      return program.body.some(
        (node) => node.type === "ImportDeclaration" && node.source.value === "react-dom/client",
      );
    });
    expect(mounts).toEqual(["render-fixture-root.ts"]);
  });

  test("a run builds the fixture in development mode and never reuses a server", () => {
    const server = webServerFor({ [FIXTURE_SERVER_ENV]: "", CI: "" });
    expect(server.command).toMatch(
      /^bunx vite build \.\.\/\.\.\/e2e\/fixture --bypass-lock --config vite\.fixture\.config\.ts --emptyOutDir && bunx vite preview /,
    );
    expect(server.command).toContain("--strictPort");
    // A dev server would serve React's development build; so must the build.
    expect(server.env?.NODE_ENV).toBe("development");
    expect(server.env?.[FIXTURE_PREVIEW_IDENTITY_ENV]).toStartWith("build-");
    // Reusing a server could serve another checkout's build, or a stale one.
    expect(server.reuseExistingServer).toBe(false);
    // Built into the runner's private TMPDIR, never a directory runs share.
    const outDir = server.env![FIXTURE_OUT_DIR_ENV]!;
    expect(server.command).not.toContain(outDir);
    expect(path.basename(path.dirname(outDir))).toStartWith("ork-test-tmp-");
  });

  test("a prebuilt run only previews the job directory and keeps its own listener identity", () => {
    const env = {
      [FIXTURE_SERVER_ENV]: "prebuilt",
      [FIXTURE_OUT_DIR_ENV]: path.join(root, "job build"),
      ORKESTRATOR_E2E_PORT: "23456",
      CI: "1",
    };
    const server = webServerFor(env);
    expect(server.command).toStartWith("bunx vite preview ");
    expect(server.command).toContain("--port 23456 --strictPort");
    expect(server.command).not.toContain(env[FIXTURE_OUT_DIR_ENV]);
    expect(server.env?.[FIXTURE_OUT_DIR_ENV]).toBe(env[FIXTURE_OUT_DIR_ENV]);
    expect(server.reuseExistingServer).toBe(false);
    const identity = server.env?.[FIXTURE_PREVIEW_IDENTITY_ENV];
    expect(identity).toStartWith("build-");
    expect(webServerFor(env).env?.[FIXTURE_PREVIEW_IDENTITY_ENV]).not.toBe(identity);
  });

  test("a prebuilt run refuses a missing or relative job directory", () => {
    // Previewing a relative path would resolve against apps/web, not the job's
    // build, and a missing one would fall through to whatever is there.
    for (const outDir of [undefined, "", "job-build", "./job-build"]) {
      const run = loadConfig({
        [FIXTURE_SERVER_ENV]: "prebuilt",
        ...(outDir === undefined ? {} : { [FIXTURE_OUT_DIR_ENV]: outDir }),
      });
      expect({ outDir, status: run.status }).toEqual({ outDir, status: 1 });
      expect(run.stderr).toContain(
        `Expected an absolute ${FIXTURE_OUT_DIR_ENV} for the fixture preview`,
      );
    }
  });

  test("the dev server mode is reused outside CI, as before", () => {
    const server = webServerFor({ [FIXTURE_SERVER_ENV]: "dev", CI: "" });
    expect(server.command).toStartWith(
      "bunx vite ../../e2e/fixture --bypass-lock --config vite.fixture.config.ts --host 127.0.0.1",
    );
    expect(server.reuseExistingServer).toBe(true);
    expect(webServerFor({ [FIXTURE_SERVER_ENV]: "dev", CI: "1" }).reuseExistingServer).toBe(false);
  });

  test("component specs reach app modules through the fixture, not the dev server's /@fs/", () => {
    // Only Vite's dev server answers `/@fs/` paths. The build serves the same
    // modules through `window.__fixtureModules` (e2e/fixture/fixture-modules.ts).
    const excluded = new Set(["agent-testing", "preview", "public-site", "fixture", "fixtures"]);
    const offenders: string[] = [];
    const visit = (directory: string) => {
      for (const name of readdirSync(directory)) {
        const file = path.join(directory, name);
        if (statSync(file).isDirectory()) {
          if (!excluded.has(name)) visit(file);
        } else if (name.endsWith(".spec.ts") && readFileSync(file, "utf8").includes("/@fs")) {
          offenders.push(path.relative(root, file));
        }
      }
    };
    visit(path.join(root, "e2e"));
    expect(offenders).toEqual([]);
  });
});
