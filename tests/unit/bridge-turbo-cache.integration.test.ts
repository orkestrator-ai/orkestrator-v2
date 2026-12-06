import { expect, test } from "bun:test";
import {
  appendFileSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pruneTurboCache, summaryTaskHashes } from "../../scripts/ci-turbo-cache-prune";

const root = join(import.meta.dir, "../..");
const bridges = {
  "pi-bridge": [
    "@earendil-works/pi-coding-agent",
    "@earendil-works/pi-ai",
    "@earendil-works/pi-agent-core",
  ],
  "cursor-bridge": ["@cursor/sdk"],
} as const;

test("restores both bridge SDKs after a source edit and prunes obsolete real Turbo entries", () => {
  const dir = mkdtempSync(join(tmpdir(), "bridge-turbo-cache-"));
  const checkout = join(dir, "checkout");
  const runs = join(checkout, ".turbo/runs");
  const cache = join(checkout, ".turbo/cache");
  const env = {
    ...process.env,
    GIT_CONFIG_GLOBAL: join(dir, "empty-git-config"),
    GIT_CONFIG_NOSYSTEM: "1",
    TURBO_RUN_SUMMARY: "true",
    TURBO_TELEMETRY_DISABLED: "1",
  };
  function run(args: string[], cwd = checkout) {
    const child = Bun.spawnSync(args, { cwd, env, timeout: 90_000 });
    expect(child.exitCode, child.stdout.toString() + child.stderr.toString()).toBe(0);
  }
  function build() {
    run([
      "bun",
      join(root, "node_modules/turbo/bin/turbo"),
      "run",
      "build",
      "--filter=pi-bridge",
      "--filter=cursor-bridge",
      "--cache=local:rw",
      `--cache-dir=${cache}`,
    ]);
    const [name, ...others] = readdirSync(runs);
    expect(others).toEqual([]);
    const { tasks } = JSON.parse(readFileSync(join(runs, name!), "utf8")) as {
      tasks: { taskId: string; hash: string; cache: { status: string } }[];
    };
    return Object.fromEntries(tasks.map((task) => [task.taskId, task]));
  }
  try {
    mkdirSync(checkout);
    for (const file of [
      ".gitignore",
      "bun.lock",
      "bunfig.toml",
      "mise.toml",
      "package.json",
      "turbo.json",
      "patches",
      "test-fixtures/preview-app",
    ]) {
      cpSync(join(root, file), join(checkout, file), { recursive: true });
    }
    symlinkSync(join(root, "node_modules"), join(checkout, "node_modules"), "junction");
    for (const pkg of [
      "packages/protocol",
      ...Object.keys(bridges).map((bridge) => `bridges/${bridge}`),
    ]) {
      const target = join(checkout, pkg);
      mkdirSync(target, { recursive: true });
      for (const entry of readdirSync(join(root, pkg))) {
        if (["node_modules", "dist", ".turbo"].includes(entry)) continue;
        cpSync(join(root, pkg, entry), join(target, entry), { recursive: true });
      }
      symlinkSync(join(root, pkg, "node_modules"), join(target, "node_modules"), "junction");
    }
    run(["git", "init", "--quiet"]);
    const cold = build();
    rmSync(runs, { recursive: true });
    for (const bridge of Object.keys(bridges)) {
      const pkg = join(checkout, "bridges", bridge);
      appendFileSync(join(pkg, "src/index.ts"), "\n// Change the bundle inputs.\n");
      rmSync(join(pkg, "dist"), { recursive: true });
    }
    const warm = build();
    for (const bridge of Object.keys(bridges)) {
      expect(warm[`${bridge}#vendor`]?.cache.status).toBe("HIT");
      expect(warm[`${bridge}#vendor`]?.hash).toBe(cold[`${bridge}#vendor`]?.hash);
      expect(warm[`${bridge}#build`]?.cache.status).toBe("MISS");
    }
    const beforePrune = readdirSync(cache);
    const obsolete = Object.keys(bridges).map((bridge) => cold[`${bridge}#build`]!.hash);
    const staleFiles = beforePrune.filter((file) => obsolete.some((hash) => file.startsWith(hash)));
    expect(staleFiles.length).toBeGreaterThanOrEqual(2);
    const pruned = pruneTurboCache(cache, summaryTaskHashes(runs));
    expect(pruned.removed).toBe(obsolete.length);
    expect(pruned.kept).toBeGreaterThanOrEqual(4);
    expect(readdirSync(cache)).toEqual(beforePrune.filter((file) => !staleFiles.includes(file)));
    for (const [bridge, imports] of Object.entries(bridges)) {
      const resources = join(dir, "resources", bridge);
      const dist = join(resources, "dist");
      mkdirSync(resources, { recursive: true });
      // The desktop's extraResources copies this tree to resources/<bridge>/dist.
      // Move it outside the fixture workspace so imports cannot use its dependencies.
      renameSync(join(checkout, "bridges", bridge, "dist"), dist);
      writeFileSync(
        join(dist, "verify-sdk.mjs"),
        imports.map((specifier) => `import ${JSON.stringify(specifier)};\n`).join(""),
      );
      run(["bun", "--no-env-file", "verify-sdk.mjs"], dist);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 120_000);
