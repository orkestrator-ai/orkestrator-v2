/**
 * Every bridge this repository builds has to reach every place that runs one.
 *
 * A bridge is resolved at runtime by `getBridgePath`, which falls back to
 * `resourceRoot/<name>` outside development, and inside a container by an
 * absolute `/opt/<name>` path. Neither lookup fails loudly at build time: a
 * bridge missing from electron-builder's `extraResources` builds, ships, and
 * then reports "bridge directory not found" the first time a user selects it,
 * while container environments carry on working — which reads as an arbitrary
 * failure rather than a missing file.
 *
 * `bridges/cursor-bridge` shipped exactly that way. This enumerates the
 * bridges rather than listing them, so the next one cannot.
 */
import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { LOCAL_BRIDGES } from "../../apps/desktop/scripts/dev/bridge-builds";

const root = path.resolve(import.meta.dir, "../..");
const read = (relativePath: string) => readFileSync(path.join(root, relativePath), "utf8");
const miseTasks = (
  Bun.TOML.parse(read("mise.toml")) as {
    tasks: Record<string, { run?: string | string[] }>;
  }
).tasks;
const taskCommands = (name: string) => {
  const run = miseTasks[name]?.run;
  return Array.isArray(run) ? run.join("\n") : (run ?? "");
};

/**
 * Workspace packages under `bridges/`, excluding agent-harness directories and
 * anything that is not a package with a build script. Discovery and review
 * agents create `bridges/.claude/` (and similar) in this workspace; those are
 * not bridges and must not be read as `package.json`.
 */
function listBuildableBridges(bridgesRoot: string): string[] {
  return readdirSync(bridgesRoot, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && !entry.name.startsWith("."))
    .map((entry) => entry.name)
    .filter((name) => {
      const manifestPath = path.join(bridgesRoot, name, "package.json");
      if (!existsSync(manifestPath)) return false;
      try {
        const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as {
          scripts?: Record<string, string>;
        };
        return typeof manifest.scripts?.build === "string";
      } catch {
        return false;
      }
    })
    .sort();
}

/** Every workspace bridge that produces a `dist/index.js` a runtime can start. */
const buildableBridges = listBuildableBridges(path.join(root, "bridges"));

describe("bridge packaging", () => {
  test("every buildable bridge is built and checked for agent-test freshness", () => {
    expect(Array.from<string>(LOCAL_BRIDGES).sort()).toEqual(buildableBridges);
  });

  test("there is at least one buildable bridge to check", () => {
    // Guards the enumeration itself: a discovery bug that found nothing would
    // otherwise make every assertion below vacuously pass.
    expect(buildableBridges.length).toBeGreaterThanOrEqual(4);
    expect(buildableBridges).toContain("cursor-bridge");
  });

  test("every buildable bridge is packaged into the desktop app's resources", () => {
    const manifest = JSON.parse(read("package.json")) as {
      build?: { extraResources?: Array<{ from?: string; to?: string; filter?: string[] }> };
    };
    const resources = manifest.build?.extraResources ?? [];

    for (const bridge of buildableBridges) {
      const entry = resources.find((resource) => resource.from === `bridges/${bridge}`);
      // `getBridgePath` resolves `resourceRoot/<name>` in a packaged app, so
      // the `to` has to be the bare bridge name.
      expect(entry, `bridges/${bridge} is missing from build.extraResources`).toBeDefined();
      expect(entry!.to).toBe(bridge);
      // The built bundle and its manifest are what a runtime needs; the SDK
      // closure a bridge vendors lives under `dist/` and travels with it.
      expect(entry!.filter).toContain("dist/**");
      expect(entry!.filter).toContain("package.json");
    }
  });

  test("the desktop app never packs the Claude Agent SDK's platform binary", () => {
    // The vendor step leaves the SDK's platform packages out
    // (bridges/claude-bridge/src/vendor.test.ts); this filter keeps a stale
    // `dist/` from shipping one anyway. Each holds a ~320 MB Claude Code binary
    // that no host path runs: the bridge always passes CLAUDE_CLI_PATH as
    // `pathToClaudeCodeExecutable` (docs/development/upgrade-agents.md,
    // "The SDK's own Claude binary is not vendored").
    const manifest = JSON.parse(read("package.json")) as {
      build?: { extraResources?: Array<{ from?: string; filter?: string[] }> };
    };
    const entry = manifest.build?.extraResources?.find(
      (resource) => resource.from === "bridges/claude-bridge",
    );
    const filter = entry?.filter ?? [];
    // Checked against a local `electron-builder --mac --dir` package on
    // 2026-11-16: with a `dist/` still holding the platform package, the packed
    // `claude-bridge` resource held only the main SDK package.
    expect(filter).toContain("!dist/node_modules/@anthropic-ai/claude-agent-sdk-*{,/**}");
  });

  test("every buildable bridge is built by `setup` and by the container image", () => {
    const dockerfile = read("docker/Dockerfile");
    expect(taskCommands("setup")).toContain("mise run build:bridges");
    expect(taskCommands("build:bridges").split("\n")).toHaveLength(1);
    expect(taskCommands("build:bridges")).toStartWith("bunx turbo --cwd . run build ");

    for (const bridge of buildableBridges) {
      // A bridge nobody builds is a bridge nobody can start, whichever lookup
      // finds its directory.
      // In one Turbo call, so the five builds are scheduled together.
      expect(taskCommands("build:bridges"), `setup does not build ${bridge}`).toContain(
        `--filter=${bridge}`,
      );
      expect(taskCommands(`build:${bridge}`)).toContain(`--filter=${bridge}`);
      expect(dockerfile, `the image does not install ${bridge}`).toContain(`--filter ${bridge}`);
      expect(dockerfile, `the image does not stage /opt/${bridge}`).toContain(`/opt/${bridge}`);
    }
  });

  test("Pi and Cursor vendor in their own cached Turbo task, and still package the modules", () => {
    const manifest = JSON.parse(read("package.json")) as {
      build?: { extraResources?: Array<{ from?: string; filter?: string[] }> };
    };
    const dockerfile = read("docker/Dockerfile");
    for (const bridge of ["pi-bridge", "cursor-bridge"]) {
      const scripts = (
        JSON.parse(read(`bridges/${bridge}/package.json`)) as { scripts: Record<string, string> }
      ).scripts;
      const turbo = JSON.parse(read(`bridges/${bridge}/turbo.json`)) as {
        extends: string[];
        tasks: Record<string, { dependsOn?: string[]; inputs?: string[]; outputs?: string[] }>;
      };
      // A source-only edit re-bundles without re-copying the SDK closure
      // (efficiency item 2007, V-5): vendoring is keyed on the manifests,
      // the lockfile and its own script, and the build depends on it.
      expect(scripts.build, bridge).not.toContain("vendor");
      expect(scripts.vendor, bridge).toBe("bun scripts/vendor.ts");
      expect(turbo.extends).toEqual(["//"]);
      expect(turbo.tasks.build?.dependsOn).toEqual(["^build", "vendor"]);
      // The bundle's cache entry leaves the vendored tree to the vendor task.
      expect(turbo.tasks.build?.outputs).toEqual(["dist/**", "!dist/node_modules/**"]);
      expect(turbo.tasks.vendor?.outputs).toEqual(["dist/node_modules/**"]);
      for (const input of ["package.json", "scripts/vendor.ts", "$TURBO_ROOT$/bun.lock"])
        expect(turbo.tasks.vendor?.inputs, `${bridge} vendor input ${input}`).toContain(input);
      expect(turbo.tasks.vendor?.inputs?.some((input) => input.startsWith("src"))).toBe(false);
      // The vendored modules still land under dist/, which the desktop app
      // packs, and the container image still runs the vendor step.
      const entry = manifest.build?.extraResources?.find(
        (resource) => resource.from === `bridges/${bridge}`,
      );
      expect(entry?.filter).toContain("dist/**");
      expect(entry?.filter?.some((pattern) => pattern.startsWith("!dist/node_modules"))).toBe(
        false,
      );
      expect(dockerfile).toContain(
        `RUN cd bridges/${bridge} && bun run build && bun run vendor && rm -rf node_modules`,
      );
    }
    // Releases build every package through Turbo, so `vendor` runs first.
    expect(read("scripts/release-desktop.ts")).toContain('run(["mise", "run", "build:all"]');
    expect(taskCommands("build:all")).toContain("bunx turbo --cwd . run build");
  });

  test("third-party source maps and type declarations stay out of the package (network-bytes 1003)", () => {
    // Nothing loads them at run time. Checked against a packaged-test build on
    // 2026-12-12: 4,932 maps (36.4 MB) and 6,481 declarations (30.0 MB) left,
    // every bridge still started. The backend's own `main.js.map` stays: Bun
    // reads it to put source positions in stack traces.
    const manifest = JSON.parse(read("package.json")) as {
      build?: { extraResources?: Array<{ from?: string; filter?: string[] }> };
    };
    const resources = manifest.build?.extraResources ?? [];
    /** electron-builder's rule: the last pattern that matches decides. */
    const packs = (filter: string[], file: string) => {
      let included = false;
      for (const pattern of filter) {
        const negated = pattern.startsWith("!");
        if (new Bun.Glob(negated ? pattern.slice(1) : pattern).match(file)) included = !negated;
      }
      return included;
    };
    const vendored = [
      "dist/node_modules/.bun/pkg@1.0.0/node_modules/pkg/index.js",
      "node_modules/pkg/dist/index.js",
    ];
    for (const bridge of buildableBridges) {
      const filter = resources.find((entry) => entry.from === `bridges/${bridge}`)?.filter ?? [];
      for (const file of vendored) {
        expect(packs(filter, file), `${bridge} ${file}`).toBe(true);
        for (const suffix of [".map", ".d.ts", ".d.mts", ".d.cts"]) {
          const excluded = file.replace(/\.js$/, suffix === ".map" ? ".js.map" : suffix);
          expect(packs(filter, excluded), `${bridge} ${excluded}`).toBe(false);
        }
      }
      expect(packs(filter, "dist/index.js"), bridge).toBe(true);
      expect(packs(filter, "package.json"), bridge).toBe(true);
    }
    const backend = resources.find((entry) => entry.from === "apps/backend/dist")?.filter ?? [];
    expect(packs(backend, "main.js")).toBe(true);
    expect(packs(backend, "main.js.map")).toBe(true);
    expect(packs(backend, "node_modules/sharp/lib/index.js")).toBe(true);
    expect(packs(backend, "node_modules/sharp/lib/index.d.ts")).toBe(false);
    const backendModules =
      resources.find((entry) => entry.from === "apps/backend/dist/node_modules")?.filter ?? [];
    expect(packs(backendModules, "sharp/lib/index.js")).toBe(true);
    expect(packs(backendModules, "sharp/lib/index.d.ts")).toBe(false);
    expect(packs(backendModules, "semver/index.js.map")).toBe(false);
  });

  test("ignores hidden agent directories and folders without a package manifest", async () => {
    const fixture = await realpath(await mkdtemp(path.join(tmpdir(), "ork-bridge-enum-")));
    try {
      mkdirSync(path.join(fixture, ".claude"), { recursive: true });
      writeFileSync(path.join(fixture, ".claude", "settings.json"), "{}\n");
      mkdirSync(path.join(fixture, "not-a-package"), { recursive: true });
      writeFileSync(path.join(fixture, "not-a-package", "README.md"), "no manifest\n");
      mkdirSync(path.join(fixture, "broken-json"), { recursive: true });
      writeFileSync(path.join(fixture, "broken-json", "package.json"), "{not json");
      mkdirSync(path.join(fixture, "real-bridge"), { recursive: true });
      writeFileSync(
        path.join(fixture, "real-bridge", "package.json"),
        `${JSON.stringify({ scripts: { build: "bun build" } })}\n`,
      );

      expect(listBuildableBridges(fixture)).toEqual(["real-bridge"]);
    } finally {
      await rm(fixture, { recursive: true, force: true });
    }
  });
});
