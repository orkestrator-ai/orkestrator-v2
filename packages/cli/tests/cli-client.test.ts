import { afterAll, describe, expect, jest, test } from "bun:test";
import { chmod, mkdtemp, readdir, readFile, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { isPublicActionResponse } from "@orkestrator/protocol/public-api";
import { childEnvironment } from "../../../tests/helpers/child-environment";
import { SCENARIOS } from "../scenarios/cases.js";
import {
  CliDriver,
  newScenarioRoot,
  removeTree,
  RunManifest,
  startIsolatedBackend,
  type IsolatedBackend,
  type ScenarioContext,
} from "../scenarios/harness.js";

/**
 * The distributed executable, exercised as a subprocess. These prove the
 * packaged launcher takes the right branch — client commands never start or
 * initialise a backend — and that the packaged client drives a real backend.
 */

/*
 * A real-backend scenario must fail by name inside this file's test timeout.
 * Its stages, then its cleanup commands, each get a deadline measured from
 * the moment its backend was ready. Measured from the test's start instead, a
 * busy host's 40 to 50 s backend start left the stages 15 s, and commands
 * that were all making progress were killed at limits as short as 437 ms
 * (flake 1001, 2026-12-30).
 */
const SCENARIO_STAGES_BUDGET_MS = 65_000;
const SCENARIO_CLEANUP_BUDGET_MS = 80_000;

/*
 * The sum of a scenario's bounds, so that Bun's own "timed out" never hides
 * the stage that stalled (flake 1001, 2026-12-07): the backend's start (at
 * most 65 s), the stages and cleanup commands above, the driver's 5 s settle
 * grace, the backend's stop (at most 25 s) and 5 s of margin.
 */
const TEST_TIMEOUT_MS = 65_000 + SCENARIO_CLEANUP_BUDGET_MS + 5_000 + 25_000 + 5_000;
jest.setTimeout(TEST_TIMEOUT_MS);

const packageRoot = path.resolve(import.meta.dir, "..");
const bin = path.join(packageRoot, "bin", "orkestrator.js");
const directories: string[] = [];

afterAll(async () => {
  await Promise.all(
    directories.map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

async function scratch(): Promise<string> {
  const directory = await mkdtemp(path.join(os.tmpdir(), "ork-cli-client-proc-"));
  directories.push(directory);
  return directory;
}

async function runBin(argv: string[], env: Record<string, string>, timeoutMs = 20_000) {
  const child = Bun.spawn([process.execPath, bin, ...argv], {
    env: childEnvironment(env),
    stdout: "pipe",
    stderr: "pipe",
    stdin: "ignore",
  });
  const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  clearTimeout(timer);
  return { stdout, stderr, code };
}

describe("packaged client entrypoint", () => {
  test("toolchain dry runs parse repeated and comma-separated tools and reject empty selections", async () => {
    const root = await scratch();
    const env = {
      ORKESTRATOR_DATA_DIR: path.join(root, "from-env"),
      XDG_CONFIG_HOME: path.join(root, "xdg"),
      HOME: root,
    };
    // Each invocation is an independent dry run or refusal, so start them together.
    const [named, fromEnv, fromDefault, ...invalidRuns] = await Promise.all([
      runBin(
        [
          "toolchain",
          "install",
          "--dry-run",
          "--json",
          "--tool",
          "claude,codex",
          "--tool",
          "pi",
          "--data-dir",
          path.join(root, "from-flag"),
        ],
        env,
      ),
      runBin(["toolchain", "install", "--dry-run", "--json"], env),
      runBin(["toolchain", "install", "--dry-run", "--json"], {
        XDG_CONFIG_HOME: path.join(root, "xdg"),
        HOME: root,
      }),
      ...[",", ",,", "unknown"].map((value) =>
        runBin(["toolchain", "install", "--json", "--tool", value], env),
      ),
    ]);
    expect(named.code).toBe(0);
    expect(JSON.parse(named.stdout).result).toMatchObject({
      dryRun: true,
      dataDir: path.join(root, "from-flag"),
      source: "explicit",
    });
    expect(
      JSON.parse(named.stdout)
        .result.tools.map((tool: { tool: string }) => tool.tool)
        .sort(),
    ).toEqual(["claude", "codex", "gh", "pi"]);
    expect(JSON.parse(fromEnv.stdout).result.dataDir).toBe(path.join(root, "from-env"));
    expect(JSON.parse(fromDefault.stdout).result.dataDir).toBe(
      process.platform === "darwin"
        ? path.join(root, "Library", "Application Support", "orkestrator-v2")
        : path.join(root, "xdg", "orkestrator-v2"),
    );
    for (const invalid of invalidRuns) {
      expect(invalid.code).toBe(2);
      expect(JSON.parse(invalid.stdout).error.code).toBe("invalid-input");
    }
    await expect(stat(path.join(root, "from-flag"))).rejects.toThrow();
    await expect(stat(path.join(root, "from-env"))).rejects.toThrow();
  });

  test("help, version and client errors never initialise a backend", async () => {
    const root = await scratch();
    const dataDir = path.join(root, "would-be-data");
    const env = {
      ORKESTRATOR_DATA_DIR: dataDir,
      ORKESTRATOR_CLI_CONFIG_DIR: path.join(root, "cli"),
      XDG_CONFIG_HOME: path.join(root, "xdg"),
      HOME: root,
    };
    const argvs = [
      ["--help"],
      ["help", "environment", "start"],
      ["version"],
      ["--version", "--json"],
      ["serve", "--help"],
    ];
    const [list, ...results] = await Promise.all([
      runBin(["--json", "project", "list"], env),
      ...argvs.map((argv) => runBin(argv, env)),
    ]);
    for (const [index, result] of results.entries()) {
      const argv = argvs[index];
      expect({ argv, code: result.code }).toEqual({ argv, code: 0 });
      expect(result.stdout).not.toContain("orkestrator-backend-ready");
    }
    expect(list.code).toBe(4);
    expect(isPublicActionResponse(JSON.parse(list.stdout))).toBe(true);
    // No data directory, no XDG config, no listener output: nothing started.
    await expect(stat(dataDir)).rejects.toThrow();
    await expect(stat(path.join(root, "xdg"))).rejects.toThrow();
    expect(list.stdout.trim().split("\n")).toHaveLength(1);
  });

  test("unknown commands and typoed service flags are refused without echoing values", async () => {
    const root = await scratch();
    const env = { ORKESTRATOR_DATA_DIR: path.join(root, "data"), HOME: root };
    const [typo, prompt, mixed] = await Promise.all([
      runBin(["--prot", "34121"], env),
      runBin(["implement the secret feature"], env),
      runBin(["--data-dir", path.join(root, "data"), "--json"], env),
    ]);
    expect(typo.code).toBe(2);
    expect(typo.stderr).toContain("--prot");
    expect(prompt.code).toBe(2);
    expect(prompt.stderr).not.toContain("secret feature");
    expect(mixed.code).toBe(2);
    expect(JSON.parse(mixed.stdout).error.code).toBe("invalid-input");
    await expect(stat(path.join(root, "data"))).rejects.toThrow();
  });
});

/*
 * Each real-backend test owns its root, data directory and `--port 0` backend and
 * only waits on subprocesses, so they run concurrently: the file then costs its
 * slowest scenario (`setup-failure`) instead of the sum of all of them.
 */
/**
 * Appends when the backend became ready and each stage's exit code and
 * duration, so a failure shows which stage was slow. Stage labels are fixed
 * strings; no argv, output or identifier is included.
 */
function withStageTimeline(error: unknown, readyAfterMs: number, manifest: RunManifest): unknown {
  if (!(error instanceof Error)) return error;
  const stages = manifest.entries
    .map((entry) => `${entry.stage} (exit ${entry.code}, ${entry.durationMs} ms)`)
    .join("; ");
  error.message += `\nbackend ready after ${readyAfterMs} ms; stages: ${stages || "none"}`;
  return error;
}

async function expectCleanStop(backend: IsolatedBackend): Promise<void> {
  const code = await backend.stop();
  expect(
    code,
    `Backend pid ${backend.process.pid} stopped with signal ${backend.process.signalCode}`,
  ).toBe(0);
}

describe("packaged client against a real backend", () => {
  test.concurrent(
    "publishes a private instance descriptor without the credential and removes it on shutdown",
    async () => {
      const root = await newScenarioRoot("descriptor");
      directories.push(root);
      const backend = await startIsolatedBackend({ root });
      try {
        const file = path.join(backend.dataDir, "backend-instance.json");
        const mode = (await stat(file)).mode & 0o777;
        expect(mode).toBe(0o600);
        const text = await readFile(file, "utf8");
        const token = JSON.parse(await readFile(backend.descriptor.authFile, "utf8"))
          .token as string;
        expect(text).not.toContain(token);
        expect(backend.descriptor.pid).toBe(backend.process.pid);
      } finally {
        await expectCleanStop(backend);
      }
      await expect(stat(path.join(backend.dataDir, "backend-instance.json"))).rejects.toThrow();
    },
  );

  for (const name of ["read-only", "local-lifecycle", "retry-and-retention", "setup-failure"]) {
    test.concurrent(`scenario: ${name}`, () => runPackagedScenario(name));
  }

  test.concurrent(
    "a stalled fixture Git stage fails by name and leaves time for backend cleanup",
    async () => {
      const shims = await scratch();
      const stalledGit = path.join(shims, "git");
      const executable = "'" + process.execPath.replaceAll("'", "'\\''") + "'";
      await Bun.write(
        stalledGit,
        `#!/bin/sh
: > "$0.started"
exec ${executable} -e 'setInterval(() => {}, 1000)'
`,
      );
      await chmod(stalledGit, 0o700);
      // Model a slow host by spending most of the budget once the first
      // packaged command has completed. Git itself still runs with a real timer.
      const failure = await runPackagedScenario("retry-and-retention", {
        env: { PATH: `${shims}${path.delimiter}${process.env.PATH ?? ""}` },
        clock: (readyAt, manifest) => () =>
          manifest.entries.some((entry) => entry.stage === "connection add")
            ? readyAt + SCENARIO_STAGES_BUDGET_MS - 2_000
            : Date.now(),
      }).catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(Error);
      expect((failure as Error).message).toContain(
        "[fixture git init] killed at its 2000 ms limit",
      );
      expect(await readFile(`${stalledGit}.started`, "utf8")).toBe("");
    },
  );
});

async function runPackagedScenario(
  name: string,
  options: {
    env?: Record<string, string>;
    clock?: (readyAt: number, manifest: RunManifest) => () => number;
  } = {},
): Promise<void> {
  const startedAt = Date.now();
  const definition = SCENARIOS.find((scenario) => scenario.name === name)!;
  const root = await newScenarioRoot(name);
  directories.push(root);
  const backend = await startIsolatedBackend({ root });
  const readyAt = Date.now();
  const manifest = new RunManifest(null);
  const context: ScenarioContext = {
    name,
    root,
    backend,
    cli: new CliDriver(
      name,
      {
        ORKESTRATOR_CLI_CONFIG_DIR: path.join(root, "cli-config"),
        ORKESTRATOR_DEV_ROOT: path.join(root, "dev-root"),
        ORKESTRATOR_SCENARIO_CWD: root,
        ...options.env,
      },
      manifest,
      // Below this file's test timeout, so a command that hangs fails as
      // its own stage. Every stage takes well under a second.
      60_000,
      options.clock?.(readyAt, manifest),
    ),
    manifest,
    cleanup: [],
    environmentType: "local",
  };
  context.cli.stopCommandsAt(readyAt + SCENARIO_STAGES_BUDGET_MS);
  try {
    await definition.run(context);
  } catch (error) {
    throw withStageTimeline(error, readyAt - startedAt, manifest);
  } finally {
    context.cli.stopCommandsAt(readyAt + SCENARIO_CLEANUP_BUDGET_MS);
    for (const step of context.cleanup) await step.run().catch(() => undefined);
    await expectCleanStop(backend);
    expect(await readdir(backend.worktreeDir).catch(() => [])).toEqual([]);
    await removeTree(root);
  }
}

test.concurrent(
  "packaged scenario backend receives the sanitized isolated environment",
  async () => {
    const root = await scratch();
    const shell = path.join(root, "fixture-shell");
    const capture = path.join(root, "startup-env.json");
    // The login shell is the first child. Write only fixture paths and presence
    // bits, never inherited credential contents.
    await Bun.write(
      shell,
      `#!/bin/sh
exec "$ORKESTRATOR_SCENARIO_BUN" -e '
  await Bun.write(process.env.ORKESTRATOR_SCENARIO_CAPTURE, JSON.stringify({
    credentialSource: Object.hasOwn(process.env, "ORKESTRATOR_CREDENTIAL_SOURCE"),
    hostHome: Object.hasOwn(process.env, "ORKESTRATOR_AGENT_TEST_HOST_HOME"),
    hostClaude: Object.hasOwn(process.env, "ORKESTRATOR_AGENT_TEST_HOST_CLAUDE_CONFIG_DIR"),
    hostPi: Object.hasOwn(process.env, "ORKESTRATOR_AGENT_TEST_HOST_PI_AGENT_DIR"),
    claude: process.env.CLAUDE_CONFIG_DIR,
    codex: process.env.CODEX_HOME,
    xdg: process.env.XDG_DATA_HOME,
    mcpUrl: Object.hasOwn(process.env, "ORKESTRATOR_AGENT_MCP_URL"),
    mcpToken: Object.hasOwn(process.env, "ORKESTRATOR_AGENT_MCP_TOKEN"),
  }));
  process.stdout.write(process.env.PATH);
'
`,
    );
    const { chmod } = await import("node:fs/promises");
    await chmod(shell, 0o700);
    const backend = await startIsolatedBackend({
      root,
      env: {
        SHELL: shell,
        ORKESTRATOR_SCENARIO_BUN: process.execPath,
        ORKESTRATOR_SCENARIO_CAPTURE: capture,
        ORKESTRATOR_CREDENTIAL_SOURCE: "claude",
        ORKESTRATOR_AGENT_TEST_HOST_HOME: "host-home-must-not-survive",
        ORKESTRATOR_AGENT_TEST_HOST_CLAUDE_CONFIG_DIR: "host-claude-must-not-survive",
        ORKESTRATOR_AGENT_TEST_HOST_PI_AGENT_DIR: "host-pi-must-not-survive",
        CLAUDE_CONFIG_DIR: "host-claude",
        CODEX_HOME: "host-codex",
        XDG_DATA_HOME: "host-data",
        ORKESTRATOR_AGENT_MCP_URL: "parent-url",
        ORKESTRATOR_AGENT_MCP_TOKEN: "parent-token",
      },
    });
    try {
      expect(JSON.parse(await readFile(capture, "utf8"))).toEqual({
        credentialSource: false,
        hostHome: false,
        hostClaude: false,
        hostPi: false,
        claude: path.join(root, "provider-homes", "claude"),
        codex: path.join(root, "provider-homes", "codex"),
        xdg: path.join(root, "provider-homes", "xdg-data"),
        mcpUrl: false,
        mcpToken: false,
      });
    } finally {
      await expectCleanStop(backend);
    }
  },
);
