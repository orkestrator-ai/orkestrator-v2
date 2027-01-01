import { afterEach, describe, expect, spyOn, test } from "bun:test";
import * as childProcess from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { runtimeProfileStatusPath } from "@orkestrator/protocol/node/runtime-profile-status";
import { fakePid } from "@orkestrator/protocol/testing/fake-pids";

import { resolveRuntimeProfile, statusManifestPath } from "../../electron/runtime-profile.js";
import { parseAgentTestArguments } from "./arguments.js";
import {
  ALLOW_STALE_BRIDGES_ENV,
  BRIDGE_BUILDS_FILE,
  LOCAL_BRIDGES,
  bridgeBuildLockDirectory,
  checkProfileBridgeBuilds,
  compareBridgeBuilds,
  bridgeInputHashes,
  parseBridgeInputHashes,
  prepareProfileBridgeBuilds,
  readBridgeBuildRecord,
  runTurbo,
  snapshotBridgeBuilds,
  withBridgeBuildLock,
  writeBridgeBuildRecord,
  type BridgeBuildRecord,
  type LocalBridge,
  type TurboRunner,
} from "./bridge-builds.js";
import { startDevelopment } from "./lifecycle.js";
import * as profileIo from "./profile-io.js";
import * as bridgeBuilds from "./bridge-builds.js";
import { waitForPublishedPid } from "../../../../tests/helpers/published-pid.js";
import { waitForFileSource } from "../../../../tests/helpers/fake-script-wait.js";

const directories: string[] = [];

afterEach(async () => {
  await Promise.all(
    directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

async function temporaryDirectory(prefix: string): Promise<string> {
  const directory = await mkdtemp(path.join(os.tmpdir(), prefix));
  directories.push(directory);
  return directory;
}

function plan(hashes: Partial<Record<LocalBridge, string>>): string {
  return JSON.stringify({
    tasks: [
      { taskId: "@orkestrator/protocol#build", hash: "protocol" },
      ...Object.entries(hashes).map(([bridge, hash]) => ({ taskId: `${bridge}#build`, hash })),
    ],
  });
}

const allInputs = Object.fromEntries(
  LOCAL_BRIDGES.map((bridge) => [bridge, `${bridge}-1`]),
) as Record<LocalBridge, string>;

/** A Turbo stand-in: `build` writes each bundle from `bundles`, `--dry` prints `inputs`. */
function fakeTurbo(
  root: string,
  state: {
    inputs: Partial<Record<LocalBridge, string>>;
    bundles: Partial<Record<LocalBridge, string>>;
  },
  calls: string[][] = [],
  buildStatus = 0,
): TurboRunner {
  return (args, cwd) => {
    calls.push(args);
    expect(cwd).toBe(root);
    if (args.includes("--dry=json")) {
      return { status: 0, stdout: `turbo 2.11.7\n${plan(state.inputs)}` };
    }
    if (buildStatus !== 0) return { status: buildStatus, stderr: "pi-bridge#build: error TS1005" };
    for (const [bridge, content] of Object.entries(state.bundles)) {
      const dist = path.join(root, "bridges", bridge, "dist");
      mkdirSync(dist, { recursive: true });
      writeFileSync(path.join(dist, "index.js"), content);
    }
    return { status: 0, stdout: "Tasks: 6 successful, 6 total\n" };
  };
}

function record(
  bridges: Partial<Record<LocalBridge, { inputs: string | null; bundle: string | null }>>,
) {
  return {
    version: 1,
    repositoryRoot: "/repo",
    recordedAt: "2026-10-26T00:00:00.000Z",
    bridges: Object.fromEntries(
      LOCAL_BRIDGES.map((bridge) => [bridge, bridges[bridge] ?? { inputs: "i", bundle: "b" }]),
    ),
  } as BridgeBuildRecord;
}

describe("bridge build freshness", () => {
  test("reads each bridge's build hash from a dry-run plan, after any banner", () => {
    expect(parseBridgeInputHashes(`• turbo 2.11.7\n${plan(allInputs)}`)).toEqual(allInputs);
    expect(() => parseBridgeInputHashes("no plan")).toThrow("printed no plan");
    expect(() => parseBridgeInputHashes("{}")).toThrow("has no tasks");
  });

  test("reads all bridge hashes from the installed Turbo's actual dry-run output", () => {
    const root = path.resolve(import.meta.dir, "../../../..");
    const hashes = bridgeInputHashes(root, runTurbo);
    expect(Object.keys(hashes).sort()).toEqual([...LOCAL_BRIDGES].sort());
    for (const bridge of LOCAL_BRIDGES) expect(hashes[bridge]).toMatch(/^[0-9a-f]+$/);
  });

  test.each([undefined, null, 42, ""])("rejects an absent or invalid task hash (%s)", (hash) => {
    const tasks = LOCAL_BRIDGES.map((bridge) => ({
      taskId: `${bridge}#build`,
      hash: bridge === "pi-bridge" ? hash : "valid",
    }));
    expect(() => parseBridgeInputHashes(JSON.stringify({ tasks }))).toThrow(
      "missing build input hashes for pi-bridge",
    );
  });

  test("legacy records with missing input hashes cannot compare as current", () => {
    const legacy = record({ "pi-bridge": { inputs: null, bundle: "b" } });
    expect(compareBridgeBuilds(legacy, legacy)).toEqual([
      "pi-bridge: its build input hash is missing",
    ]);
  });

  test("names every bridge whose source or bundle moved on", () => {
    const before = record({});
    expect(compareBridgeBuilds(before, record({}))).toEqual([]);
    expect(
      compareBridgeBuilds(
        record({ "codex-bridge": { inputs: "i", bundle: null } }),
        record({
          "pi-bridge": { inputs: "changed", bundle: "b" },
          "claude-bridge": { inputs: "i", bundle: "rebuilt" },
          "acp-bridge": { inputs: "i", bundle: null },
        }),
      ),
    ).toEqual([
      "acp-bridge: dist/index.js is missing",
      "claude-bridge: dist/index.js changed since the profile started",
      "codex-bridge: the profile started without a build",
      "pi-bridge: its sources changed since the profile started",
    ]);
  });

  test("a profile start builds every bridge and records what it launched with", async () => {
    const root = await temporaryDirectory("ork-bridge-builds-");
    const statusPath = path.join(root, "profile", "runtime", "status.json");
    const calls: string[][] = [];
    const bundles = Object.fromEntries(LOCAL_BRIDGES.map((bridge) => [bridge, `// ${bridge}`]));
    const run = fakeTurbo(root, { inputs: allInputs, bundles }, calls);
    const logged: string[] = [];
    const written = await prepareProfileBridgeBuilds({
      repositoryRoot: root,
      statusPath,
      logPath: "bridge-build.log",
      writeLog: async (text) => void logged.push(text),
      run,
    });
    expect(calls[0]).toContain("--dry=json");
    expect(calls[1]).toEqual([
      "run",
      "build",
      ...LOCAL_BRIDGES.map((bridge) => `--filter=${bridge}`),
      "--output-logs=errors-only",
    ]);
    expect(calls[2]).toContain("--dry=json");
    expect(logged.join("")).toContain("6 successful");
    expect(written.bridges["pi-bridge"].inputs).toBe("pi-bridge-1");
    expect(written.bridges["pi-bridge"].bundle).toMatch(/^[0-9a-f]{64}$/);
    expect(await readBridgeBuildRecord(statusPath)).toEqual(written);
    expect(path.basename(path.dirname(statusPath))).toBe("runtime");
    expect(
      await readFile(path.join(path.dirname(statusPath), BRIDGE_BUILDS_FILE), "utf8"),
    ).toContain('"version": 1');
    // The same build again is the same record, so a restart is not flagged.
    expect(compareBridgeBuilds(written, snapshotBridgeBuilds(root, { run }))).toEqual([]);
  });

  test.each(["build", "log write"])("rejects inputs changed during the %s", async (stage) => {
    const root = await temporaryDirectory("ork-bridge-build-race-");
    const statusPath = path.join(root, "runtime", "status.json");
    const state = {
      inputs: { ...allInputs },
      bundles: Object.fromEntries(LOCAL_BRIDGES.map((bridge) => [bridge, "// built for A"])),
    };
    const build = fakeTurbo(root, state);
    const changeInputs = () => {
      state.inputs["pi-bridge"] = "input-B";
    };
    // Retain an earlier record unchanged when preparation of a restart fails.
    const previous = record({});
    await writeBridgeBuildRecord(statusPath, previous);
    await expect(
      prepareProfileBridgeBuilds({
        repositoryRoot: root,
        statusPath,
        logPath: "bridge-build.log",
        run: (args, cwd) => {
          const result = build(args, cwd);
          if (stage === "build" && !args.includes("--dry=json")) changeInputs();
          return result;
        },
        writeLog: async () => {
          if (stage === "log write") changeInputs();
        },
      }),
    ).rejects.toThrow("Bridge inputs changed during the build for pi-bridge");
    expect(await readBridgeBuildRecord(statusPath)).toEqual(previous);
    expect(await readFile(path.join(root, "bridges/pi-bridge/dist/index.js"), "utf8")).toBe(
      "// built for A",
    );
  });

  test.each([
    { label: "missing bridge", stdout: plan({ ...allInputs, "pi-bridge": undefined }) },
    {
      label: "renamed task",
      stdout: plan(allInputs).replace("pi-bridge#build", "pi-bridge#bundle"),
    },
    { label: "no JSON", stdout: "Turbo produced no plan" },
    { label: "invalid JSON", stdout: "{bad json" },
    { label: "no tasks", stdout: "{}" },
    { label: "failed command", status: 1, stdout: "", stderr: "plan failed" },
  ])(
    "fails closed on $label in preparation and the guard, even with the override",
    async (failure) => {
      const root = await temporaryDirectory("ork-bridge-plan-fail-");
      const { statusPath } = runtimeProfileStatusPath(root, "qa");
      const run: TurboRunner = () => ({ status: 0, ...failure });
      await expect(
        prepareProfileBridgeBuilds({
          repositoryRoot: root,
          statusPath,
          run,
          logPath: "log",
          writeLog: async () => {},
        }),
      ).rejects.toThrow("Turbo could not plan the bridge builds");
      expect(await readBridgeBuildRecord(statusPath)).toBeNull();
      await mkdir(path.dirname(statusPath), { recursive: true });
      await writeFile(statusPath, "{}");
      await writeBridgeBuildRecord(statusPath, { ...record({}), repositoryRoot: root });
      for (const env of [{}, { [ALLOW_STALE_BRIDGES_ENV]: "1" }]) {
        await expect(
          checkProfileBridgeBuilds({ profile: "qa", developmentRoot: root, env, run }),
        ).rejects.toThrow("Turbo could not plan the bridge builds");
      }
    },
  );

  test("reports missing hashes with Turbo's diagnostic output", () => {
    expect(() =>
      bridgeInputHashes("/repo", () => ({
        status: 0,
        stdout: plan({ "pi-bridge": "only-pi" }),
        stderr: "diagnostic from Turbo",
      })),
    ).toThrow("diagnostic from Turbo");
  });

  test("a failed or empty bridge build stops the profile and keeps no new record", async () => {
    const root = await temporaryDirectory("ork-bridge-builds-fail-");
    const statusPath = path.join(root, "runtime", "status.json");
    const logged: string[] = [];
    await expect(
      prepareProfileBridgeBuilds({
        repositoryRoot: root,
        statusPath,
        logPath: "/logs/bridge-build.log",
        writeLog: async (text) => void logged.push(text),
        run: fakeTurbo(root, { inputs: allInputs, bundles: {} }, [], 1),
      }),
    ).rejects.toThrow("Bridge build failed; see /logs/bridge-build.log");
    expect(logged.join("")).toContain("error TS1005");
    await expect(
      prepareProfileBridgeBuilds({
        repositoryRoot: root,
        statusPath,
        logPath: "/logs/bridge-build.log",
        writeLog: async () => {},
        run: fakeTurbo(root, { inputs: allInputs, bundles: { "pi-bridge": "// pi" } }),
      }),
    ).rejects.toThrow(
      "Bridge build left no dist/index.js for acp-bridge, claude-bridge, codex-bridge, cursor-bridge",
    );
    expect(await readBridgeBuildRecord(statusPath)).toBeNull();
  });

  test("the live-suite guard fails on a stale profile unless explicitly allowed", async () => {
    const root = await temporaryDirectory("ork-bridge-guard-");
    const developmentRoot = path.join(root, "dev");
    const repository = path.join(root, "repo");
    const state = {
      inputs: { ...allInputs },
      bundles: Object.fromEntries(LOCAL_BRIDGES.map((bridge) => [bridge, `// ${bridge}`])),
    };
    const run = fakeTurbo(repository, state);
    const check = (env: NodeJS.ProcessEnv = {}) =>
      checkProfileBridgeBuilds({ profile: "QA Live", env, developmentRoot, run });

    expect(await check()).toEqual({ state: "no-profile" });
    const { statusPath } = runtimeProfileStatusPath(developmentRoot, "qa-live");
    await mkdir(path.dirname(statusPath), { recursive: true });
    await writeFile(statusPath, "{}");
    expect(await check()).toEqual({ state: "unrecorded" });

    await prepareProfileBridgeBuilds({
      repositoryRoot: repository,
      statusPath,
      logPath: "log",
      writeLog: async () => {},
      run,
    });
    expect(await check()).toEqual({ state: "current" });

    // A bridge edited after the profile started, without a rebuild.
    state.inputs["pi-bridge"] = "pi-bridge-2";
    const failure = await check().catch((error: Error) => error.message);
    expect(failure).toContain(
      `Profile qa-live is running bridge builds that no longer match ${repository}`,
    );
    expect(failure).toContain("pi-bridge: its sources changed since the profile started");
    expect(failure).toContain("mise run dev:stop --profile qa-live");
    expect(failure).toContain(`${ALLOW_STALE_BRIDGES_ENV}=1`);
    expect(await check({ [ALLOW_STALE_BRIDGES_ENV]: "1" })).toEqual({
      state: "allowed",
      problems: ["pi-bridge: its sources changed since the profile started"],
    });

    // Rebuilt by hand under the running profile: its processes may be older.
    state.inputs["pi-bridge"] = "pi-bridge-1";
    await writeFile(
      path.join(repository, "bridges", "claude-bridge", "dist", "index.js"),
      "// other",
    );
    await expect(check()).rejects.toThrow(
      "claude-bridge: dist/index.js changed since the profile started",
    );
  });

  test("a stored record survives a round trip and garbage reads as none", async () => {
    const root = await temporaryDirectory("ork-bridge-record-");
    const statusPath = path.join(root, "runtime", "status.json");
    await writeBridgeBuildRecord(statusPath, record({}));
    expect(await readBridgeBuildRecord(statusPath)).toEqual(record({}));
    await writeFile(path.join(root, "runtime", BRIDGE_BUILDS_FILE), "not json");
    expect(await readBridgeBuildRecord(statusPath)).toBeNull();
    await writeFile(path.join(root, "runtime", BRIDGE_BUILDS_FILE), '{"version":2}');
    expect(await readBridgeBuildRecord(statusPath)).toBeNull();
  });
});

describe("bridge build lock", () => {
  const bundles = Object.fromEntries(LOCAL_BRIDGES.map((bridge) => [bridge, `// ${bridge}`]));

  test("a second profile starting during a build waits for it, then reuses its result", async () => {
    const root = await temporaryDirectory("ork-bridge-lock-concurrent-");
    const order: string[] = [];
    const run =
      (name: string): TurboRunner =>
      (args, cwd) => {
        order.push(`${name}:${args.includes("--dry=json") ? "plan" : "build"}`);
        // Without the lock the leaf would build now; let the first finish so
        // the order below fails instead of the test hanging.
        if (name === "leaf") finishFirstLog();
        return fakeTurbo(root, { inputs: allInputs, bundles })(args, cwd);
      };
    let finishFirstLog!: () => void;
    const firstLogPending = new Promise<void>((resolve) => {
      finishFirstLog = resolve;
    });
    const waits: string[] = [];
    const first = prepareProfileBridgeBuilds({
      repositoryRoot: root,
      statusPath: path.join(root, "command", "runtime", "status.json"),
      logPath: "command.log",
      // Holds the first build open (inside the lock) until the second has had to wait.
      writeLog: () => firstLogPending,
      run: run("command"),
    });
    const second = prepareProfileBridgeBuilds({
      repositoryRoot: root,
      statusPath: path.join(root, "leaf", "runtime", "status.json"),
      logPath: "leaf.log",
      writeLog: async () => {},
      run: run("leaf"),
      lock: {
        pollMs: 1,
        onWait: (message) => {
          waits.push(message);
          finishFirstLog();
        },
      },
    });
    const [command, leaf] = await Promise.all([first, second]);
    expect(waits).toHaveLength(1);
    expect(waits[0]).toContain(`building the bridges in ${root}`);
    expect(order).toEqual([
      "command:plan",
      "command:build",
      "command:plan",
      "leaf:plan",
      "leaf:build",
      "leaf:plan",
    ]);
    expect(compareBridgeBuilds(command, leaf)).toEqual([]);
    // Released: a third start acquires at once.
    await withBridgeBuildLock(root, async () => {}, {
      onWait: () => {
        throw new Error("the lock was not released");
      },
    });
  });

  test("a failed build releases the lock", async () => {
    const root = await temporaryDirectory("ork-bridge-lock-failed-");
    await expect(
      prepareProfileBridgeBuilds({
        repositoryRoot: root,
        statusPath: path.join(root, "runtime", "status.json"),
        logPath: "bridge-build.log",
        writeLog: async () => {},
        run: fakeTurbo(root, { inputs: allInputs, bundles }, [], 1),
      }),
    ).rejects.toThrow("Bridge build failed");
    const waits: string[] = [];
    const record = await prepareProfileBridgeBuilds({
      repositoryRoot: root,
      statusPath: path.join(root, "runtime", "status.json"),
      logPath: "bridge-build.log",
      writeLog: async () => {},
      run: fakeTurbo(root, { inputs: allInputs, bundles }),
      lock: { onWait: (message) => void waits.push(message) },
    });
    expect(waits).toEqual([]);
    expect(record.bridges["pi-bridge"].bundle).toMatch(/^[0-9a-f]{64}$/);
  });

  test("a lock left by a launcher that died is reclaimed", async () => {
    const root = await temporaryDirectory("ork-bridge-lock-dead-");
    const lock = path.join(bridgeBuildLockDirectory(root), ".bridge-build-lock");
    await mkdir(path.join(lock, `${fakePid(1)}-00000000-0000-4000-8000-000000000000`), {
      recursive: true,
    });
    let ran = false;
    await withBridgeBuildLock(
      root,
      async () => {
        ran = true;
      },
      { pollMs: 1, timeoutMs: 5_000 },
    );
    expect(ran).toBe(true);
  });

  test("waiting on a live holder times out with the lock's path", async () => {
    const root = await temporaryDirectory("ork-bridge-lock-timeout-");
    let releaseHolder!: () => void;
    const holding = new Promise<void>((resolve) => {
      releaseHolder = resolve;
    });
    const holder = withBridgeBuildLock(root, () => holding);
    let clock = 0;
    const waiter = withBridgeBuildLock(root, async () => "ran", {
      timeoutMs: 1_000,
      now: () => clock,
      sleep: async (milliseconds) => {
        clock += milliseconds;
      },
      onWait: () => {},
    });
    await expect(waiter).rejects.toThrow(
      `waiting for the bridge build lock ${path.join(bridgeBuildLockDirectory(root), ".bridge-build-lock")}`,
    );
    releaseHolder();
    await holder;
    expect(await withBridgeBuildLock(root, async () => "ran")).toBe("ran");
  });

  test("a holder releasing after the deadline cannot admit a waiting build", async () => {
    const root = await temporaryDirectory("ork-bridge-lock-deadline-");
    const holding = Promise.withResolvers<void>();
    const holder = withBridgeBuildLock(root, () => holding.promise);
    let clock = 0;
    let ran = false;
    try {
      await expect(
        withBridgeBuildLock(root, async () => void (ran = true), {
          timeoutMs: 100,
          pollMs: 250,
          now: () => clock,
          sleep: async (milliseconds) => {
            expect(milliseconds).toBe(100);
            clock += milliseconds + 1;
            holding.resolve();
            await holder;
          },
          onWait: () => {},
        }),
      ).rejects.toThrow("waiting for the bridge build lock");
      expect(ran).toBe(false);
      expect(await withBridgeBuildLock(root, async () => "ran")).toBe("ran");
    } finally {
      holding.resolve();
      await holder;
    }
  });

  test.skipIf(process.platform === "win32")(
    "two launcher processes serialize even after the holder dies with a surviving writer",
    async () => {
      const root = await temporaryDirectory("ork-bridge-lock-processes-");
      const launcher = path.join(root, "launcher.ts");
      const turbo = path.join(root, "turbo.ts");
      const writer = path.join(root, "writer.ts");
      const bridgeBuildsModule = new URL("./bridge-builds.ts", import.meta.url).href;
      await writeFile(
        launcher,
        `
        import { prepareProfileBridgeBuilds } from ${JSON.stringify(bridgeBuildsModule)};
        const [root, profile] = process.argv.slice(2);
        await prepareProfileBridgeBuilds({
          repositoryRoot: root,
          statusPath: root + "/" + profile + "/status.json",
          logPath: root + "/" + profile + ".log",
        });
      `,
      );
      await writeFile(path.join(root, "bunx"), '#!/bin/sh\nexec "$TEST_BUN" "$TEST_TURBO" "$@"\n', {
        mode: 0o700,
      });
      await writeFile(
        writer,
        `
        import { writeFileSync } from "node:fs";
        writeFileSync("writer-ready", "");
        const deadline = performance.now() + 12_000;
        while (!(await Bun.file("release-writer").exists())) {
          if (performance.now() >= deadline) process.exit(2);
          await Bun.sleep(10);
        }
        writeFileSync("writer-finished", "");
      `,
      );
      await writeFile(
        turbo,
        `
        import { mkdirSync, writeFileSync } from "node:fs";
        import { spawn } from "node:child_process";
        if (process.argv.includes("--dry=json")) {
          console.log(${JSON.stringify(plan(allInputs))});
        } else if (process.env.TEST_PROFILE === "holder") {
          spawn(process.execPath, [${JSON.stringify(writer)}], { stdio: "ignore" }).unref();
          writeFileSync("turbo-pid", String(process.pid));
          const deadline = performance.now() + 12_000;
          while (!(await Bun.file("release-turbo").exists())) {
            if (performance.now() >= deadline) process.exit(2);
            await Bun.sleep(10);
          }
          process.exit(1);
        } else {
          writeFileSync("contender-entered", "");
          if (!(await Bun.file("writer-finished").exists())) process.exit(3);
          for (const bridge of ${JSON.stringify(LOCAL_BRIDGES)}) {
            mkdirSync("bridges/" + bridge + "/dist", { recursive: true });
            writeFileSync("bridges/" + bridge + "/dist/index.js", "fixture");
          }
        }
      `,
      );
      const launch = (profile: string) =>
        Bun.spawn([process.execPath, launcher, root, profile], {
          env: {
            ...process.env,
            PATH: `${root}${path.delimiter}${process.env.PATH ?? ""}`,
            TEST_BUN: process.execPath,
            TEST_TURBO: turbo,
            TEST_PROFILE: profile,
          },
          stdout: Bun.file(path.join(root, `${profile}.stdout`)),
          stderr: "inherit",
        });
      const until = async (description: string, ready: () => Promise<boolean>) => {
        const deadline = performance.now() + 5_000;
        while (!(await ready())) {
          if (performance.now() >= deadline)
            throw new Error(`Timed out waiting for ${description}`);
          await Bun.sleep(10);
        }
      };
      const exists = (name: string) => Bun.file(path.join(root, name)).exists();
      const holder = launch("holder");
      let contender: ReturnType<typeof launch> | undefined;
      try {
        await until("the holder's writer", () => exists("writer-ready"));
        const turboPid = await waitForPublishedPid(path.join(root, "turbo-pid"), "the fake Turbo");
        holder.kill("SIGKILL");
        await holder.exited;
        await writeFile(path.join(root, "release-turbo"), "");
        await until("the fake Turbo process to exit", async () => {
          try {
            process.kill(turboPid, 0);
            return false;
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
            return true;
          }
        });

        contender = launch("contender");
        await until("the contender to report lock contention", async () =>
          (await readFile(path.join(root, "contender.stdout"), "utf8").catch(() => "")).includes(
            "Waiting for another dev:test launcher",
          ),
        );
        expect(await exists("contender-entered")).toBe(false);
        expect(await exists("writer-finished")).toBe(false);
        await writeFile(path.join(root, "release-writer"), "");
        expect(await contender.exited).toBe(0);
        expect(await exists("contender-entered")).toBe(true);
        expect(await exists("contender/bridge-builds.json")).toBe(true);
      } finally {
        await writeFile(path.join(root, "release-turbo"), "");
        await writeFile(path.join(root, "release-writer"), "");
        await Promise.all([holder.exited, contender?.exited]);
      }
    },
    20_000,
  );

  test("lives in the checkout's ignored node_modules cache", () => {
    expect(bridgeBuildLockDirectory("/repo")).toBe(
      "/repo/node_modules/.cache/orkestrator-dev-test",
    );
  });
});

describe("dev:test bridge builds", () => {
  async function profileRoots(prefix: string) {
    const root = await temporaryDirectory(prefix);
    return {
      developmentRoot: path.join(root, "dev"),
      productionDataDir: path.join(root, "production"),
      homeDir: root,
    };
  }

  test.each([0, 1, 3])(
    "a successful start records bridges before launching the runtime and accepts backend readiness (renderer port taken after reservation: %p)",
    async (collisions) => {
      const roots = await profileRoots("ork-dev-bridge-success-");
      const repository = await temporaryDirectory("ork-dev-bridge-repo-");
      const args = parseAgentTestArguments(["--profile", "bridge-success"]);
      const profile = resolveRuntimeProfile({
        repositoryRoot: path.resolve(import.meta.dir, "../../../.."),
        requestedId: args.profile,
        flavor: "agent-test",
        roots,
      });
      const statusPath = statusManifestPath(profile);
      const order: string[] = [];
      const prepare = prepareProfileBridgeBuilds;
      // Keep real build/record behavior, with bundles confined to a temporary checkout.
      const preparation = spyOn(bridgeBuilds, "prepareProfileBridgeBuilds").mockImplementation(
        async (options) => {
          const result = await prepare({ ...options, repositoryRoot: repository });
          order.push("record");
          return result;
        },
      );
      const cache = spyOn(profileIo, "seedInstalledModelCatalogCaches").mockResolvedValue([]);
      const toolchains = spyOn(profileIo, "seedInstalledAgentToolchains").mockResolvedValue({
        seeded: [],
        failed: [],
      });
      const prefetch = spyOn(profileIo, "prefetchAgentToolchains").mockResolvedValue({
        downloaded: [],
      });
      const credentials = spyOn(profileIo, "seedAgentTestProviderCredentials").mockResolvedValue(
        [],
      );
      const log = spyOn(console, "log").mockImplementation(() => {});
      // Root runs preload Happy DOM; package runs use Bun's native fetch already.
      const nativePlatform = Reflect.get(
        globalThis,
        Symbol.for("orkestrator.tests.native-web-platform"),
      ) as { fetch: typeof fetch } | undefined;
      const fetchRuntime = nativePlatform?.fetch ?? globalThis.fetch;
      const collisionObserved = path.join(roots.homeDir, "collision-observed");
      const request = spyOn(globalThis, "fetch").mockImplementation((async (input, init) => {
        if (!String(input).startsWith("http://127.0.0.1:"))
          throw new Error("Outbound fetch forbidden in lifecycle test");
        const response = await fetchRuntime(input, init);
        if (response.ok && !response.headers.has("x-orkestrator-renderer-instance")) {
          await writeFile(collisionObserved, "observed");
        }
        return response;
      }) as typeof fetch);
      const signals = new Map(
        (["SIGINT", "SIGTERM"] as const).map((signal) => [signal, process.listeners(signal)]),
      );
      const children: childProcess.ChildProcess[] = [];
      const spawn = childProcess.spawn;
      // Another process can bind the reserved renderer port before Vite does
      // (flake 1202). Hold the first one so the stand-in Vite cannot bind it.
      const takenPorts: { port: number; stop: () => void }[] = [];
      // Exercise real child readiness, status writes and shutdown without starting
      // the desktop app or reading provider credentials. The Electron stand-in
      // reports its backend then exits only after the launcher persisted "ready".
      const launchStandIn = (
        shell: string,
        gated: readonly string[],
        options?: childProcess.SpawnOptions,
      ) => {
        expect(order).toContain("record");
        // `spawnUntilRecorded`: the stand-in keeps its real gate, so nothing
        // here runs unless the launcher recorded it and let it through.
        expect([shell, gated[2]]).toEqual(["/bin/sh", "start-gate"]);
        const command = gated[3];
        const vite = command === "bun";
        if (!vite) {
          const stored = JSON.parse(
            readFileSync(path.join(profile.profileRoot, "profile.json"), "utf8"),
          );
          expect(options?.env?.VITE_DEV_SERVER_URL).toBe(`http://127.0.0.1:${stored.rendererPort}`);
        }
        order.push(vite ? "vite" : "electron/backend");
        if (vite && takenPorts.length < collisions) {
          const holder = Bun.serve({
            hostname: "127.0.0.1",
            port: Number(options?.env?.VITE_DEV_PORT),
            fetch: () => new Response("foreign renderer", { status: 200 }),
          });
          takenPorts.push({
            port: Number(options?.env?.VITE_DEV_PORT),
            stop: () => holder.stop(true),
          });
        }
        const collided =
          vite && takenPorts.some(({ port }) => port === Number(options?.env?.VITE_DEV_PORT));
        const script = vite
          ? collided
            ? `${waitForFileSource(JSON.stringify(collisionObserved))} process.exit(1);`
            : `setTimeout(() => process.exit(1), 180_000); Bun.serve({hostname: process.env.VITE_DEV_HOST, port: Number(process.env.VITE_DEV_PORT), fetch: () => new Response("ready", {headers: {"x-orkestrator-renderer-instance": process.env.ORKESTRATOR_RENDERER_INSTANCE}})});`
          : `
          console.log(JSON.stringify({
            type: "orkestrator-electron-ready", profile: "bridge-success",
            electronPid: process.pid, backendPid: process.pid,
            authFile: "/fixture/gateway-auth.json", browserUrl: "http://fixture/"
          }));
          setTimeout(() => process.exit(1), 180_000);
          setInterval(async () => {
            const status = await Bun.file(${JSON.stringify(statusPath)}).json();
            if (status.status === "ready") process.exit(0);
          }, 10);
        `;
        const child = spawn(
          shell,
          [...gated.slice(0, 3), process.execPath, "-e", script],
          options ?? {},
        );
        children.push(child);
        return child;
      };
      const launch = spyOn(childProcess, "spawn").mockImplementation(
        launchStandIn as typeof childProcess.spawn,
      );
      try {
        const started = startDevelopment(args, "agent-test", {
          roots,
          prune: async () => [],
          startGuardian: () => () => {},
          typecheck: () => {
            order.push("typecheck");
            return { status: 0 };
          },
          bundle: async () => {
            order.push("bundle");
            return { success: true, outputs: [], logs: [] } as unknown as Bun.BuildOutput;
          },
          turbo: fakeTurbo(repository, {
            inputs: allInputs,
            bundles: Object.fromEntries(LOCAL_BRIDGES.map((bridge) => [bridge, `// ${bridge}`])),
          }),
        });
        if (collisions === 3) {
          await expect(started).rejects.toThrow("Vite exited before serving");
          expect(order.filter((entry) => entry === "vite")).toHaveLength(3);
          expect(order).not.toContain("electron/backend");
          expect((await profileIo.readStatus(statusPath))?.status).toBe("failed");
          return;
        }
        await started;
        expect(order).toEqual([
          "typecheck",
          "bundle",
          "record",
          ...(collisions ? ["vite", "vite"] : ["vite"]),
          "electron/backend",
        ]);
        const status = await profileIo.readStatus(statusPath);
        expect(status?.status).toBe("stopped");
        expect(status?.browserUrl).toBe("http://fixture/");
        expect(status?.pids.backend).toBe(children.at(-1)?.pid);
        expect(takenPorts.length).toBe(collisions);
        for (const { port } of takenPorts) {
          // The launcher moved Vite, its status and the profile to a new port.
          expect(status?.rendererUrl).not.toBe(`http://127.0.0.1:${port}`);
          expect(status?.pids.vite).toBe(children.at(-2)?.pid);
          const stored = JSON.parse(
            await readFile(path.join(profile.profileRoot, "profile.json"), "utf8"),
          ) as { rendererPort: number };
          expect(status?.rendererUrl).toBe(`http://127.0.0.1:${stored.rendererPort}`);
        }
        const built = await readBridgeBuildRecord(statusPath);
        expect(built).not.toBeNull();
        expect(
          compareBridgeBuilds(
            built!,
            snapshotBridgeBuilds(repository, {
              run: fakeTurbo(repository, { inputs: allInputs, bundles: {} }),
            }),
          ),
        ).toEqual([]);
        expect(
          children.every((child) => child.exitCode !== null || child.signalCode !== null),
        ).toBe(true);
      } finally {
        for (const taken of takenPorts) taken.stop();
        launch.mockRestore();
        preparation.mockRestore();
        cache.mockRestore();
        toolchains.mockRestore();
        prefetch.mockRestore();
        credentials.mockRestore();
        log.mockRestore();
        request.mockRestore();
        for (const [signal, before] of signals) {
          for (const listener of process.listeners(signal)) {
            if (!before.includes(listener)) process.removeListener(signal, listener);
          }
        }
        await Promise.all(
          children.map(async (child) => {
            if (child.exitCode !== null || child.signalCode !== null) return;
            const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
            child.kill("SIGKILL");
            await exited;
          }),
        );
      }
    },
    15_000,
  );

  test("an agent-test start builds the bridges after Electron compiles, and a failure stops it", async () => {
    const roots = await profileRoots("ork-dev-bridge-build-");
    const args = parseAgentTestArguments(["--profile", "bridge-build"]);
    const profile = resolveRuntimeProfile({
      repositoryRoot: path.resolve(import.meta.dir, "../../../.."),
      requestedId: args.profile,
      flavor: "agent-test",
      roots,
    });
    const order: string[] = [];
    const cache = spyOn(profileIo, "seedInstalledModelCatalogCaches").mockResolvedValue([]);
    const toolchains = spyOn(profileIo, "seedInstalledAgentToolchains").mockResolvedValue({
      seeded: [],
      failed: [],
    });
    // Keeps the start off the host's own provider logins.
    const prefetch = spyOn(profileIo, "prefetchAgentToolchains").mockResolvedValue({
      downloaded: [],
    });
    const credentials = spyOn(profileIo, "seedAgentTestProviderCredentials").mockResolvedValue([]);
    const request = spyOn(globalThis, "fetch").mockImplementation((async () => {
      throw new Error("Outbound fetch forbidden in lifecycle test");
    }) as unknown as typeof fetch);
    try {
      await expect(
        startDevelopment(args, "agent-test", {
          roots,
          prune: async () => [],
          typecheck: () => {
            order.push("typecheck");
            return { status: 0 };
          },
          bundle: async () => {
            order.push("bundle");
            return { success: true, outputs: [], logs: [] } as unknown as Bun.BuildOutput;
          },
          turbo: (turboArgs) => {
            if (turboArgs.includes("--dry=json")) return { status: 0, stdout: plan(allInputs) };
            order.push(`turbo ${turboArgs.slice(0, 2).join(" ")}`);
            return { status: 1, stderr: "codex-bridge#build: Could not resolve" };
          },
        }),
      ).rejects.toThrow(/Bridge build failed; see .*bridge-build\.log/);
      expect(order).toEqual(["typecheck", "bundle", "turbo run build"]);
      expect(await readFile(path.join(profile.logDir, "bridge-build.log"), "utf8")).toContain(
        "Could not resolve",
      );
      const status = JSON.parse(await readFile(statusManifestPath(profile), "utf8")) as {
        status: string;
        error: string;
      };
      expect(status.status).toBe("failed");
      expect(status.error).toContain("bridge-build.log");
    } finally {
      request.mockRestore();
      cache.mockRestore();
      toolchains.mockRestore();
      prefetch.mockRestore();
      credentials.mockRestore();
    }
  });
});
