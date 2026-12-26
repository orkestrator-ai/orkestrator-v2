import { chmod, cp, mkdir, mkdtemp, realpath, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { RELEASE_RUNTIME_PATH } from "@orkestrator/protocol/node/standalone-service";
import {
  childEnvironment,
  isolatedBackendEnvironment,
} from "../../../tests/helpers/child-environment";
import { CLAUDE_AGENT_SDK, ON_DEMAND_BRIDGES, RUNTIME_SUBDIRECTORY } from "./bridges.js";

const packageRoot = path.resolve(import.meta.dir, "..");
const manifest = (await Bun.file(path.join(packageRoot, "package.json")).json()) as {
  version?: string;
};
if (typeof manifest.version !== "string") {
  throw new Error("CLI package version is missing");
}

/**
 * `--tarball <path>` tests that exact tarball instead of packing one. The npm
 * publish workflow packs once, tests that file and publishes it, so what users
 * install is what was tested.
 */
function tarballArgument(argv: string[]): string | null {
  const index = argv.indexOf("--tarball");
  if (index === -1) return null;
  const value = argv[index + 1];
  if (!value || value.startsWith("--")) throw new Error("--tarball needs the path of a tarball");
  return path.resolve(value);
}
const suppliedTarball = tarballArgument(process.argv.slice(2));

const READY_TIMEOUT_MS = 10_000;
const EXIT_TIMEOUT_MS = 10_000;

async function run(command: string[], cwd: string, env?: NodeJS.ProcessEnv): Promise<void> {
  const child = Bun.spawn(command, {
    cwd,
    env,
    stdout: "inherit",
    stderr: "inherit",
  });
  const exitCode = await child.exited;
  if (exitCode !== 0) {
    throw new Error(`${command.join(" ")} exited with ${exitCode}`);
  }
}

/**
 * Waits for the process to exit, escalating to SIGKILL if it ignores SIGTERM.
 * Without the escalation a wedged backend would hang this script forever.
 */
async function stop(child: Bun.Subprocess): Promise<number | undefined> {
  if (child.exitCode !== null || child.signalCode !== null) return child.exitCode ?? undefined;
  child.kill("SIGTERM");
  const escalation = setTimeout(() => child.kill("SIGKILL"), EXIT_TIMEOUT_MS);
  try {
    return await child.exited;
  } finally {
    clearTimeout(escalation);
  }
}

/** Execute the installed bundle and its real SDK imports, with only catalogue I/O stubbed. */
async function probePackedBridge(directory: string, name: string): Promise<void> {
  const probe = path.join(directory, "packed-probe.mjs");
  await writeFile(
    probe,
    `
    const bridge = await import("./dist/index.js");
    try {
      const cursor = ${JSON.stringify(name)} === "cursor-bridge";
      if (cursor) {
        bridge.useCursorModelsForTests({ list: async () => [{ id: "packed-model", displayName: "Packed model" }] });
      } else {
        bridge.setModelRuntimeFactoryForTests(async () => ({
          getAvailable: async () => [{
            id: "packed-model", name: "Packed model", provider: "packed", api: "openai-completions",
            baseUrl: "https://example.invalid", reasoning: false, input: ["text"],
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
            contextWindow: 8192, maxTokens: 1024,
          }],
          getProvider: () => ({ name: "Packed" }),
        }));
      }
      const address = bridge.server.address();
      if (!address || typeof address === "string") throw new Error("Packed bridge did not listen");
      const base = "http://127.0.0.1:" + address.port;
      const headers = { authorization: "Bearer packed-smoke-token" };
      const health = await fetch(base + "/global/health", { headers });
      if (!health.ok) throw new Error("Packed bridge health failed: " + health.status);
      const response = await fetch(base + "/global/models", { headers });
      const body = await response.json();
      const expected = cursor ? "packed-model" : "packed/packed-model";
      if (!response.ok || !body.models?.some((model) => model.id === expected)) {
        throw new Error("Packed bridge catalogue failed: " + JSON.stringify(body));
      }
      console.log(${JSON.stringify(name + ": packed runtime launch and catalogue passed")});
    } finally {
      await bridge.shutdown();
    }
  `,
  );
  const child = Bun.spawn([process.execPath, probe], {
    cwd: directory,
    env: {
      ...process.env,
      HOME: path.join(directory, "home"),
      XDG_CONFIG_HOME: path.join(directory, "home", ".config"),
      PORT: "0",
      HOSTNAME: "127.0.0.1",
      CWD: directory,
      ORKESTRATOR_PARENT_PID: String(process.pid),
      PI_BRIDGE_LIBRARY_ONLY: "0",
      PI_AGENT_DIR: path.join(directory, "pi-agent"),
      PI_BRIDGE_STATE_DIR: path.join(directory, "pi-state"),
      PI_BRIDGE_AUTH_FILE: path.join(directory, "pi-auth.json"),
      CURSOR_BRIDGE_STATE_DIR: path.join(directory, "cursor-state"),
      CURSOR_BRIDGE_AUTH_FILE: path.join(directory, "cursor-auth.json"),
      CURSOR_API_KEY: "packed-smoke-fake-key",
      PI_BRIDGE_TOKEN: "packed-smoke-token",
      CURSOR_BRIDGE_TOKEN: "packed-smoke-token",
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  const timeout = setTimeout(() => child.kill("SIGKILL"), READY_TIMEOUT_MS);
  try {
    const [code, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    if (code !== 0) throw new Error(`${name} packed probe exited ${code}: ${stderr.slice(-2000)}`);
    console.log(stdout.trim());
  } finally {
    clearTimeout(timeout);
    await stop(child);
  }
}

/** Every installed package directory under `root` whose name is `name` or starts with `name-`. */
async function installedPackagesNamed(root: string, name: string): Promise<string[]> {
  const [scope, base] = name.split("/") as [string, string];
  const found: string[] = [];
  for await (const match of new Bun.Glob(`**/node_modules/${scope}/${base}*`).scan({
    cwd: root,
    onlyFiles: false,
    dot: true,
    followSymlinks: false,
  })) {
    const leaf = path.basename(match);
    if (leaf === base || leaf.startsWith(`${base}-`)) found.push(match);
  }
  return found.sort();
}

async function assertNoClaudeAgentSdk(root: string, label: string): Promise<void> {
  const found = await installedPackagesNamed(root, CLAUDE_AGENT_SDK);
  if (found.length > 0) {
    throw new Error(`${label} pulled ${CLAUDE_AGENT_SDK}: ${found.join(", ")}`);
  }
  console.log(`${label} holds no ${CLAUDE_AGENT_SDK} package`);
}

/** Load the installed Claude bridge, whose bundle carries the Agent SDK, and ask for its health. */
async function probePackedClaudeBridge(installedRoot: string): Promise<void> {
  const probe = path.join(installedRoot, "claude-bridge-probe.mjs");
  await writeFile(
    probe,
    `
    const bridge = await import("./resources/claude-bridge/dist/index.js");
    const response = await bridge.app.fetch(new Request("http://127.0.0.1/global/health", {
      headers: { authorization: "Bearer packed-smoke-token" },
    }));
    if (!response.ok) throw new Error("Packed Claude bridge health failed: " + response.status);
    console.log("claude-bridge: packed bundle with the inlined SDK loaded");
    process.exit(0);
  `,
  );
  // `--no-install` so Bun cannot auto-install an SDK the bundle failed to inline.
  await run([process.execPath, "--no-install", probe], installedRoot, {
    ...process.env,
    HOME: path.join(installedRoot, "claude-probe-home"),
    CLAUDE_BRIDGE_NO_SERVER: "1",
    CLAUDE_BRIDGE_TOKEN: "packed-smoke-token",
  });
}

/** Render through the installed worker so its bundle paths and dependencies are exercised together. */
async function probePackedPreview(installedRoot: string): Promise<void> {
  const probe = path.join(installedRoot, "preview-probe.mjs");
  await writeFile(
    probe,
    `
    import { existsSync } from "node:fs";
    import { chromium } from "playwright-core";
    const executablePath = [
      process.env.ORKESTRATOR_DESIGN_CHROMIUM_PATH,
      chromium.executablePath(),
      "/usr/bin/chromium", "/usr/bin/chromium-browser",
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    ].find((candidate) => candidate && existsSync(candidate));
    if (!executablePath) throw new Error("Packed preview smoke requires Chromium");
    async function runJob(job, extra = {}) {
      const child = Bun.spawn([process.execPath, "./dist/artifact-runtime/preview-worker.js"], {
        cwd: import.meta.dirname,
        stdin: "pipe", stdout: "pipe", stderr: "pipe",
      });
      child.stdin.write(JSON.stringify({
        v: 1,
        job,
        ...extra,
        limits: { readinessMs: 10000, mermaidRenderMs: 10000, probeStepMs: 1000, workerWallMs: 30000 },
      }));
      child.stdin.end();
      const [code, stdout, stderr] = await Promise.all([
        child.exited, new Response(child.stdout).text(), new Response(child.stderr).text(),
      ]);
      if (code !== 0) throw new Error("Installed preview worker failed: " + stderr.slice(-2000));
      const events = stdout.trim().split("\\n").map((line) => JSON.parse(line));
      return { result: events.find((event) => event.t === "result")?.result, stderr };
    }
    // Diagrams need no browser, so this job is given none.
    const diagram = (await runJob({
      kind: "mermaid", source: 'flowchart LR\\n A[PackedAgent] --> B[PreviewWorker]', theme: "light",
    })).result;
    if (!diagram?.ok || diagram.kind !== "mermaid" ||
        !diagram.svg?.includes("<svg") || !diagram.svg.includes("PackedAgent") ||
        !diagram.svg.includes("PreviewWorker") || !(diagram.svgElements > 0) ||
        /<script\\b|<foreignObject\\b|\\son[a-z]+\\s*=/i.test(diagram.svg)) {
      throw new Error("Installed Mermaid preview did not return an SVG: " +
        JSON.stringify(diagram?.failure ?? { ok: diagram?.ok }));
    }
    const { result, stderr } = await runJob({ kind: "probe" }, { executablePath });
    if (!result?.ok) {
      // The worker reports every launch failure as one sandbox message, so
      // launch the same Chromium the same way here to show the real cause.
      let launchError = "launched without error";
      try {
        const browser = await chromium.launch({ headless: true, chromiumSandbox: true, executablePath, timeout: 15000 });
        await browser.close();
      } catch (error) {
        launchError = String(error?.message ?? error).slice(0, 4000);
      }
      throw new Error("Installed preview worker could not start Chromium: " +
        JSON.stringify(result?.failure ?? { ok: result?.ok }) +
        "\\nChromium: " + executablePath +
        "\\nDirect launch: " + launchError +
        "\\nWorker stderr (tail): " + stderr.slice(-2000));
    }
    console.log("installed preview worker rendered a Mermaid SVG and started Chromium");
  `,
  );
  await run([process.execPath, probe], installedRoot);
}

// Tracked outside the try so the cleanup below can never delete the installed
// package and its data directory out from under a still-running child.
let backend: Bun.Subprocess | undefined;
let lockedRelease: string | undefined;
const temporaryRoot = await mkdtemp(path.join(os.tmpdir(), "orkestrator-packed-smoke-"));
try {
  let tarball = suppliedTarball;
  if (tarball) {
    if (!(await Bun.file(tarball).exists())) throw new Error(`Tarball ${tarball} does not exist`);
  } else {
    await run(
      [process.execPath, "pm", "pack", "--cwd", packageRoot, "--destination", temporaryRoot],
      packageRoot,
    );
    tarball = path.join(temporaryRoot, `orkestrator-${manifest.version}.tgz`);
  }
  await run([process.execPath, "init", "-y"], temporaryRoot);
  await run([process.execPath, "add", tarball], temporaryRoot);

  // The bridges are spawned lazily by an environment, long after startup, so a
  // dependency the backend never touches would otherwise fail in front of a
  // user. Check resolution from the installed layout — the hoisting the registry
  // install produces is what a workspace checkout cannot reproduce.
  const installedRoot = path.join(temporaryRoot, "node_modules", "orkestrator");
  for (const [artifact, specifier] of [
    ["dist/main.js", "sharp"],
    // The preview worker renders every Mermaid fence and HTML artifact.
    ["dist/artifact-runtime/preview-worker.js", "playwright-core"],
  ] as const) {
    if (!(await Bun.file(path.join(installedRoot, artifact)).exists())) {
      throw new Error(`Installed package is missing ${artifact}`);
    }
    // Resolve from the real path, as Bun does when it loads the module: with
    // the isolated linker `node_modules/orkestrator` is a symlink into
    // `node_modules/.bun/`, and the package's dependencies sit beside its real
    // directory there, not beside the link.
    const directory = await realpath(path.join(installedRoot, path.dirname(artifact)));
    try {
      console.log(`resolved ${specifier} -> ${Bun.resolveSync(specifier, directory)}`);
    } catch (error) {
      throw new Error(
        `Installed package cannot resolve ${specifier} from ${directory}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }

  // The Claude bridge inlines the Agent SDK, so the install must hold no copy
  // of it, above all none of its platform packages (a Claude Code binary each).
  await assertNoClaudeAgentSdk(temporaryRoot, "The packed install");
  await probePackedClaudeBridge(installedRoot);

  await probePackedPreview(installedRoot);

  // On-demand bridges install their SDKs on first use. Do what the backend does
  // (`apps/backend/src/core/bridge-runtime-install.ts`) from the installed
  // package's own inputs, so a lockfile the registry no longer satisfies or a
  // patch that no longer applies fails here rather than on a user's machine.
  for (const bridge of ON_DEMAND_BRIDGES) {
    const source = path.join(installedRoot, "resources", bridge.name);
    const target = path.join(temporaryRoot, "bridge-runtimes", bridge.name);
    await cp(path.join(source, RUNTIME_SUBDIRECTORY), target, { recursive: true });
    await mkdir(path.join(target, "dist"), { recursive: true });
    await cp(path.join(source, "dist", "index.js"), path.join(target, "dist", "index.js"));
    await run(
      [
        process.execPath,
        "install",
        "--frozen-lockfile",
        "--production",
        "--linker=hoisted",
        "--ignore-scripts",
        "--no-progress",
        "--no-summary",
      ],
      target,
    );
    for (const specifier of bridge.external) {
      console.log(
        `${bridge.name}: resolved ${specifier} -> ${Bun.resolveSync(specifier, path.join(target, "dist"))}`,
      );
    }
    await probePackedBridge(target, bridge.name);
  }

  // The standalone updater installs a release's dependencies from its published
  // lockfile (`installRelease`). Do the same from the packed files, so a lockfile
  // the registry no longer satisfies fails here, and run the result.
  // Keep this outside the fresh install: upward resolution must never borrow
  // dependencies from temporaryRoot/node_modules.
  lockedRelease = await mkdtemp(path.join(os.tmpdir(), "orkestrator-locked-smoke-"));
  await cp(path.join(installedRoot, RELEASE_RUNTIME_PATH), lockedRelease, { recursive: true });
  await run(
    [
      process.execPath,
      "install",
      "--frozen-lockfile",
      "--cache-dir",
      path.join(lockedRelease, ".cache"),
      "--production",
      "--linker=hoisted",
      "--ignore-scripts",
      "--no-progress",
      "--no-summary",
    ],
    lockedRelease,
    { ...process.env, BUN_INSTALL_CACHE_DIR: path.join(lockedRelease, ".cache") },
  );
  await rm(path.join(lockedRelease, ".cache"), { recursive: true, force: true });
  await assertNoClaudeAgentSdk(lockedRelease, "The frozen release install");
  const lockedPackage = path.join(lockedRelease, "node_modules", "orkestrator");
  await cp(await realpath(installedRoot), lockedPackage, {
    recursive: true,
    filter: (source) => path.basename(source) !== "node_modules",
  });
  for (const specifier of ["sharp", "playwright-core"]) {
    const resolved = await realpath(Bun.resolveSync(specifier, lockedPackage));
    const relative = path.relative(await realpath(lockedRelease), resolved);
    if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
      throw new Error(`Frozen release resolved ${specifier} outside its own tree: ${resolved}`);
    }
  }
  const lockedProbe = path.join(lockedPackage, "locked-probe.mjs");
  await writeFile(
    lockedProbe,
    `
    const { default: sharp } = await import("sharp");
    await sharp({ create: { width: 1, height: 1, channels: 3, background: "red" } }).png().toBuffer();
    await import("playwright-core");
  `,
  );
  await run([process.execPath, lockedProbe], lockedRelease);
  const lockedEntry = path.join(lockedPackage, "bin", "orkestrator.js");
  const lockedVersion = Bun.spawnSync([process.execPath, lockedEntry, "version"], {
    cwd: lockedRelease,
    env: childEnvironment({ ORKESTRATOR_CLI_CONFIG_DIR: path.join(temporaryRoot, "cli-config") }),
  });
  if (!lockedVersion.stdout.toString().includes(manifest.version)) {
    throw new Error("The release installed from its lockfile did not report its version");
  }
  console.log("release installed from its published lockfile and ran");

  const dataDir = path.join(temporaryRoot, "data");
  const executable = path.join(temporaryRoot, "node_modules", ".bin", "orkestrator");
  const clientEnv = childEnvironment({
    ORKESTRATOR_CLI_CONFIG_DIR: path.join(temporaryRoot, "cli-config"),
    ORKESTRATOR_CONTROL_MCP_DISABLED: "1",
  });
  const client = async (
    argv: string[],
    expected = 0,
    env: Record<string, string | undefined> = clientEnv,
  ): Promise<string> => {
    const run = Bun.spawn([executable, ...argv], {
      cwd: temporaryRoot,
      env,
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, code] = await Promise.all([
      new Response(run.stdout).text(),
      new Response(run.stderr).text(),
      run.exited,
    ]);
    if (code !== expected) {
      throw new Error(
        `orkestrator ${argv.slice(0, 3).join(" ")} exited ${code}: ${stderr.slice(-2000)}`,
      );
    }
    return stdout;
  };

  // Help, version and client errors run without any backend and never create
  // its data directory.
  await client(["--help"]);
  await client(["help", "environment", "start"]);
  if (!(await client(["version"])).includes(manifest.version)) {
    throw new Error("version did not report the package version");
  }
  await client(["--json", "project", "list"], 4);
  if (await Bun.file(path.join(dataDir, "config.json")).exists()) {
    throw new Error("A client command created backend state");
  }
  console.log("client help/version/errors ran without a backend");

  // `child` keeps the piped-stdio type the spawn options imply; `backend` is the
  // widened handle the cleanup below reaches for.
  const child = Bun.spawn(
    [
      executable,
      "--host",
      "127.0.0.1",
      "--port",
      "0",
      "--allow-non-tailscale-bind",
      "--data-dir",
      dataDir,
      "--worktree-dir",
      path.join(temporaryRoot, "worktrees"),
    ],
    {
      cwd: temporaryRoot,
      stdout: "pipe",
      stderr: "pipe",
      // Its own home: a booting backend runs the agent CLIs, which write to the
      // account of whoever runs this script.
      env: isolatedBackendEnvironment(path.join(temporaryRoot, "backend-home"), {
        ORKESTRATOR_CONTROL_MCP_DISABLED: "1",
      }),
    },
  );
  backend = child;

  // Killing the child is what unblocks the read below: `reader.read()` never
  // resolves on its own if the backend stalls without writing or exiting.
  const timeout = setTimeout(() => child.kill("SIGTERM"), READY_TIMEOUT_MS);
  const reader = child.stdout.getReader();
  const decoder = new TextDecoder();
  let pending = "";
  let ready = false;
  try {
    while (!ready) {
      const { done, value } = await reader.read();
      if (done) break;
      pending += decoder.decode(value, { stream: true });
      const lines = pending.split("\n");
      pending = lines.pop() ?? "";
      for (const line of lines) {
        try {
          if (JSON.parse(line).type === "orkestrator-backend-ready") ready = true;
        } catch {
          // Human-readable startup logs precede the readiness contract.
        }
      }
    }
  } finally {
    clearTimeout(timeout);
    reader.releaseLock();
  }

  if (!ready) {
    await stop(child);
    const stderr = await new Response(child.stderr).text();
    throw new Error(`Installed package did not become ready: ${stderr}`);
  }

  // Drain stdout so the service never blocks on a full pipe.
  const drain = child.stdout.getReader();
  void (async () => {
    try {
      for (;;) if ((await drain.read()).done) break;
    } catch {
      // Exited.
    }
  })();

  // Without ORKESTRATOR_CLI_CONFIG_DIR the client keeps its configuration in
  // the platform's per-user directory (macOS: Application Support), private
  // to the user, and refuses a configuration other users could rewrite. A
  // disposable HOME keeps the operator's own configuration out of reach.
  const home = path.join(temporaryRoot, "home");
  const platformEnv: Record<string, string | undefined> = {
    ...clientEnv,
    HOME: home,
    XDG_CONFIG_HOME: path.join(home, ".config"),
  };
  delete platformEnv.ORKESTRATOR_CLI_CONFIG_DIR;
  const platformConfigDir =
    process.platform === "darwin"
      ? path.join(home, "Library", "Application Support", "orkestrator-cli")
      : path.join(home, ".config", "orkestrator-cli");
  const platformConfig = path.join(platformConfigDir, "connections.json");
  await client(
    ["connection", "add", "platform", "--data-dir", dataDir, "--default"],
    0,
    platformEnv,
  );
  const modeOf = async (target: string) => (await stat(target)).mode & 0o777;
  if ((await modeOf(platformConfigDir)) !== 0o700 || (await modeOf(platformConfig)) !== 0o600) {
    throw new Error(
      `${platformConfigDir} is not private (directory ${(await modeOf(platformConfigDir)).toString(8)}, file ${(await modeOf(platformConfig)).toString(8)})`,
    );
  }
  await client(["--json", "project", "list"], 0, platformEnv);
  await chmod(platformConfig, 0o664);
  const refused = JSON.parse(await client(["--json", "project", "list"], 4, platformEnv)) as {
    ok: boolean;
    error?: { code?: string };
  };
  if (refused.ok || refused.error?.code !== "connection-not-configured") {
    throw new Error("A group-writable client configuration was not refused");
  }
  await chmod(platformConfig, 0o600);
  await client(["--json", "project", "list"], 0, platformEnv);
  console.log(`platform config directory ${platformConfigDir} is private and enforced`);

  // The installed client drives the installed service end to end.
  await client(["connection", "add", "smoke", "--data-dir", dataDir, "--default"]);
  const listed = (await client(["--json", "project", "list"])).trim().split("\n");
  if (listed.length !== 1 || JSON.parse(listed[0]!).ok !== true) {
    throw new Error("project list did not print exactly one successful JSON envelope");
  }
  const fixture = path.join(temporaryRoot, "fixture");
  const origin = path.join(temporaryRoot, "fixture-origin.git");
  const git = (args: string[], cwd?: string) => {
    const result = Bun.spawnSync(["git", ...args], {
      cwd,
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: "Smoke",
        GIT_AUTHOR_EMAIL: "smoke@example.invalid",
        GIT_COMMITTER_NAME: "Smoke",
        GIT_COMMITTER_EMAIL: "smoke@example.invalid",
      },
    });
    if (result.exitCode !== 0) throw new Error(`git ${args[0]} failed`);
  };
  git(["init", "--bare", "-b", "main", origin]);
  git(["init", "-b", "main", fixture]);
  await Bun.write(path.join(fixture, "README.md"), "# smoke\n");
  git(["add", "."], fixture);
  git(["commit", "-m", "smoke"], fixture);
  git(["remote", "add", "origin", origin], fixture);
  git(["push", "-u", "origin", "main"], fixture);
  const projectId = (await client(["project", "add", "--path", fixture, "--output", "id"])).trim();
  const environmentId = (
    await client([
      "environment",
      "create",
      "--project",
      projectId,
      "--type",
      "local",
      "--output",
      "id",
    ])
  ).trim();
  await client([
    "environment",
    "start",
    environmentId,
    "--wait",
    "ready",
    "--timeout",
    "2m",
    "--json",
  ]);
  await client([
    "environment",
    "delete",
    environmentId,
    "--wait",
    "deleted",
    "--timeout",
    "2m",
    "--json",
  ]);
  await client(["project", "remove", projectId, "--json"]);
  const services = Bun.spawnSync(["ps", "-eo", "args"])
    .stdout.toString()
    .split("\n")
    .filter((line) => line.includes(`--data-dir ${dataDir}`));
  if (services.length !== 1) {
    throw new Error(`Expected exactly one backend for the data dir, found ${services.length}`);
  }
  console.log("installed client drove a fixture lifecycle against the installed service");

  const exitCode = await stop(child);
  if (exitCode !== 0) {
    throw new Error(`Installed package exited with ${exitCode}`);
  }
  if (await Bun.file(path.join(dataDir, "backend-instance.json")).exists()) {
    throw new Error("The instance descriptor survived a graceful shutdown");
  }
  console.log("Installed tarball started and stopped cleanly");
} finally {
  if (backend) await stop(backend);
  await rm(temporaryRoot, { recursive: true, force: true });
  if (lockedRelease) await rm(lockedRelease, { recursive: true, force: true });
}
