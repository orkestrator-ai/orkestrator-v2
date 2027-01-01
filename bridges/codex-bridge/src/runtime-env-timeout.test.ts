/** A runtime environment script that hangs must not hold up a prompt (ork-1232). */
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CommandFailedError } from "@orkestrator/protocol/node/command-capture";
import { harness, useRuntimeHarness } from "./app-server-runtime-test-harness.js";
import { fingerprintRuntimeEnvironment, refreshRuntimeEnvironment } from "./runtime-env.js";
import { RUNTIME_ENV_REREAD_BACKSTOP_MS, runtimeEnvironmentInputs } from "./runtime-env-inputs.js";
import {
  RUNTIME_ENV_READ_TIMEOUT_MS,
  runRuntimeEnvironmentShell,
  type RuntimeEnvironmentShell,
} from "./runtime-env-shell.js";

useRuntimeHarness();

const MANAGED = [
  "PATH",
  "BUN_INSTALL",
  "GITHUB_TOKEN",
  "GH_TOKEN",
  "ORKESTRATOR_RUNTIME_ENV_SCRIPT",
  "ORKESTRATOR_RUNTIME_ENV_FILE",
  "ORKESTRATOR_BASH_ENV_FILE",
  "ORKESTRATOR_GITHUB_CREDENTIAL_FILE",
] as const;
const SECRET = "test-present-token";
const saved = new Map<string, string | undefined>();
let dir = "";
let script = "";
let credential = "";

beforeEach(() => {
  for (const name of MANAGED) saved.set(name, process.env[name]);
  dir = mkdtempSync(join(tmpdir(), "codex-runtime-env-timeout-"));
  script = join(dir, "script.sh");
  credential = join(dir, "github-token");
  process.env.PATH = "/usr/bin:/bin";
  process.env.BUN_INSTALL = "/home/node/.bun";
  process.env.GITHUB_TOKEN = SECRET;
  process.env.GH_TOKEN = SECRET;
  process.env.ORKESTRATOR_RUNTIME_ENV_SCRIPT = script;
  process.env.ORKESTRATOR_RUNTIME_ENV_FILE = join(dir, "runtime-env.sh");
  process.env.ORKESTRATOR_BASH_ENV_FILE = join(dir, "bash-env.sh");
  process.env.ORKESTRATOR_GITHUB_CREDENTIAL_FILE = credential;
  writeFileSync(script, "orkestrator_source_runtime_env() { sleep 300; }\n");
});

afterEach(() => {
  for (const [name, value] of saved) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  rmSync(dir, { recursive: true, force: true });
});

const ROTATED_OUTPUT =
  "orkestrator-runtime-env-read-ok\nPATH=/usr/bin:/bin\nGITHUB_TOKEN=test-rotated\nGH_TOKEN=test-rotated\n";

/** A shell that is cut off at once until `hanging` is cleared, then answers `output`. */
function scriptedShell(output = "orkestrator-runtime-env-read-ok\nPATH=/usr/bin:/bin\n") {
  const state = {
    hanging: true,
    reads: 0,
    timeouts: [] as number[],
    /** Runs while a read hangs, before it is cut off. */
    whileHanging: () => {},
  };
  const run: RuntimeEnvironmentShell = async (_file, _args, options) => {
    state.reads += 1;
    state.timeouts.push(options.timeoutMs);
    if (state.hanging) {
      state.whileHanging();
      // `runCommand` uses what the child wrote as the message.
      throw new CommandFailedError(`GITHUB_TOKEN=${SECRET}`, {
        timedOut: true,
        stdout: `GITHUB_TOKEN=${SECRET}`,
      });
    }
    return { stdout: output };
  };
  return { run, state };
}

/** Not running: gone, or a zombie its new parent has not collected yet. */
function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  const { stdout } = Bun.spawnSync(["ps", "-o", "stat=", "-p", String(pid)]);
  const stat = stdout.toString().trim();
  return stat !== "" && !stat.startsWith("Z");
}

describe("a runtime environment read that is cut off", () => {
  test("ends the script and everything it started, and keeps tools and credentials", async () => {
    const pids = join(dir, "pids");
    const linux = process.platform === "linux";
    writeFileSync(
      script,
      [
        "orkestrator_source_runtime_env() {",
        "  trap '' TERM",
        "  export GITHUB_TOKEN= GH_TOKEN= BUN_INSTALL=/changed",
        `  echo $$ >> '${pids}'`,
        `  sleep 300 & echo $! >> '${pids}'`,
        // Leaves the shell's process group, and loses its parent.
        ...(linux
          ? [
              `  (setsid sh -c 'echo $$ >> "${pids}"; exec sleep 300' &)`,
              // And clears its environment and closes what it inherited.
              `  (setsid env -i /bin/sh -c 'echo $$ >> "${pids}"; exec /bin/sleep 300' </dev/null >/dev/null 2>&1 &)`,
            ]
          : []),
        "  n=0; while [ $n -lt 300 ]; do n=$((n+1)); sleep 1; done",
        "}",
      ].join("\n"),
    );
    const fingerprint = fingerprintRuntimeEnvironment();

    // Long enough for a loaded host to start all of them first.
    await refreshRuntimeEnvironment(undefined, { timeoutMs: 2_000 });

    const started = readFileSync(pids, "utf8").trim().split("\n").map(Number);
    try {
      expect(started).toHaveLength(linux ? 4 : 2);
      const deadline = Date.now() + 10_000;
      while (started.some(isRunning) && Date.now() < deadline) await Bun.sleep(20);
      expect(started.filter(isRunning)).toEqual([]);
    } finally {
      for (const pid of started.filter(isRunning)) process.kill(pid, "SIGKILL");
    }
    expect(fingerprintRuntimeEnvironment()).toBe(fingerprint);
    expect(process.env.GITHUB_TOKEN).toBe(SECRET);
    expect(process.env.GH_TOKEN).toBe(SECRET);
    expect(process.env.BUN_INSTALL).toBe("/home/node/.bun");
  });

  test("says in the log that it took too long, without any value", async () => {
    const lines: string[] = [];
    const warn = spyOn(console, "warn").mockImplementation((...args: unknown[]) => {
      lines.push(args.map(String).join(" "));
    });
    try {
      const { run, state } = scriptedShell();
      await refreshRuntimeEnvironment(run);
      expect(state.timeouts).toEqual([RUNTIME_ENV_READ_TIMEOUT_MS]);
    } finally {
      warn.mockRestore();
    }
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("[bridge.codex] runtime-env.refresh-timed-out");
    expect(lines[0]).toContain(String(RUNTIME_ENV_READ_TIMEOUT_MS));
    expect(lines[0]).not.toContain(SECRET);
  });

  test("is not repeated for each prompt, but is after a while", async () => {
    const { run, state } = scriptedShell();
    let clock = 1_000;
    const now = () => clock;
    await refreshRuntimeEnvironment(run, { now });
    await refreshRuntimeEnvironment(run, { now });
    clock += RUNTIME_ENV_REREAD_BACKSTOP_MS - 1;
    await refreshRuntimeEnvironment(run, { now });
    expect(state.reads).toBe(1);

    // Not remembered as good: a script that works again is read.
    state.hanging = false;
    clock += 1;
    await refreshRuntimeEnvironment(run, { now });
    expect(state.reads).toBe(2);
    expect(process.env.GITHUB_TOKEN).toBeUndefined();
  });

  test("is not repeated when the script's inputs cannot be fingerprinted", async () => {
    // Over the size the fingerprint reads, so there are no inputs to compare.
    writeFileSync(process.env.ORKESTRATOR_RUNTIME_ENV_FILE!, "#".repeat(256 * 1024 + 1));
    const { run, state } = scriptedShell();
    await refreshRuntimeEnvironment(run);
    await refreshRuntimeEnvironment(run);
    expect(state.reads).toBe(1);
  });

  test("is repeated at once when an input changed", async () => {
    const { run, state } = scriptedShell(ROTATED_OUTPUT);
    await refreshRuntimeEnvironment(run);
    state.hanging = false;
    writeFileSync(credential, "test-rotated");
    await refreshRuntimeEnvironment(run);
    expect(state.reads).toBe(2);
    expect(process.env.GITHUB_TOKEN).toBe("test-rotated");
  });

  test.each([
    ["the credential was rotated", () => writeFileSync(credential, "test-rotated")],
    ["the script was repaired", () => writeFileSync(script, "# repaired\n")],
    [
      "a tool was installed",
      () => mkdirSync(join(process.env.BUN_INSTALL!, "bin"), { recursive: true }),
    ],
  ])("is repeated at once when %s while it ran", async (_what, change) => {
    process.env.BUN_INSTALL = join(dir, "bun");
    const { run, state } = scriptedShell(ROTATED_OUTPUT);
    state.whileHanging = change;
    await refreshRuntimeEnvironment(run);
    expect(process.env.GITHUB_TOKEN).toBe(SECRET);
    state.hanging = false;
    await refreshRuntimeEnvironment(run);
    expect(state.reads).toBe(2);
    expect(process.env.GITHUB_TOKEN).toBe("test-rotated");
  });

  test("is not repeated when only the script's own files moved while it ran", async () => {
    const { run, state } = scriptedShell();
    state.whileHanging = () => {
      writeFileSync(process.env.ORKESTRATOR_BASH_ENV_FILE!, `# written by read ${state.reads}\n`);
      writeFileSync(
        process.env.ORKESTRATOR_RUNTIME_ENV_FILE!,
        `# migrated by read ${state.reads}\norkestrator_append_path '${join(dir, "tool")}'\n`,
      );
    };
    await refreshRuntimeEnvironment(run);
    await refreshRuntimeEnvironment(run);
    expect(state.reads).toBe(1);
  });

  test("does not wait for inputs that stopped answering, nor look at them again", async () => {
    const { run, state } = scriptedShell(ROTATED_OUTPUT);
    let looks = 0;
    let answer!: () => void;
    const stuck = new Promise<undefined>((resolve) => (answer = () => resolve(undefined)));
    const options = {
      inputsTimeoutMs: 20,
      lookAtInputs: ((...args) => {
        looks += 1;
        return looks === 1 ? stuck : runtimeEnvironmentInputs(...args);
      }) satisfies typeof runtimeEnvironmentInputs,
    };
    await refreshRuntimeEnvironment(run, options);
    await refreshRuntimeEnvironment(run, options);
    expect({ looks, reads: state.reads }).toEqual({ looks: 1, reads: 1 });

    // They answer again, so what the script would read now is known to be new.
    answer();
    await stuck;
    await Bun.sleep(0);
    state.hanging = false;
    await refreshRuntimeEnvironment(run, { ...options, inputsTimeoutMs: 10_000 });
    expect(state.reads).toBe(2);
    expect(process.env.GITHUB_TOKEN).toBe("test-rotated");
  });

  test("is shared by a prompt that arrives while it runs", async () => {
    let reads = 0;
    let started!: () => void;
    let cutOff!: () => void;
    const running = new Promise<void>((resolve) => (started = resolve));
    const limit = new Promise<void>((resolve) => (cutOff = resolve));
    const run: RuntimeEnvironmentShell = async () => {
      reads += 1;
      started();
      await limit;
      throw new CommandFailedError("cut off", { timedOut: true });
    };
    const first = refreshRuntimeEnvironment(run);
    await running;
    const second = refreshRuntimeEnvironment(run);
    cutOff();
    await Promise.all([first, second]);
    expect(reads).toBe(1);
  });
});

describe("prompts while the script hangs", () => {
  async function promptHarness(refreshEnvironment: () => Promise<void>) {
    let turns = 0;
    const h = await harness(
      { "turn/start": () => ({ turn: { id: `turn-${++turns}` } }) },
      { refreshEnvironment },
    );
    const { sessionId } = h.runtime.createSession({ mode: "build" });
    const prompt = async (turn: number) => {
      await h.runtime.prompt(sessionId, {
        prompt: `prompt ${turn}`,
        requestId: `req-${turn}`,
        attachments: [],
      });
      await h.child().waitForRequest("turn/start", turn);
      h.child().notify("turn/completed", {
        threadId: "thread-1",
        turn: { id: `turn-${turn}`, status: "completed" },
      });
      await h.drain();
    };
    return { h, prompt };
  }

  test("are sent, and only the read that starts Codex waits for it", async () => {
    let reads = 0;
    const run: RuntimeEnvironmentShell = (file, args, options) => {
      reads += 1;
      return runRuntimeEnvironmentShell(file, args, options);
    };
    const { h, prompt } = await promptHarness(() =>
      refreshRuntimeEnvironment(run, { timeoutMs: 200 }),
    );
    for (const turn of [1, 2, 3]) await prompt(turn);
    expect(h.children).toHaveLength(1);
    expect(reads).toBe(1);
  });

  test("are sent when it starts to hang after Codex did, and only the first waits", async () => {
    const { run, state } = scriptedShell();
    state.hanging = false;
    const { h, prompt } = await promptHarness(() => refreshRuntimeEnvironment(run));
    expect(state.reads).toBe(1);

    state.hanging = true;
    writeFileSync(credential, "test-rotated");
    await prompt(1);
    expect(state.reads).toBe(2);
    await prompt(2);
    await prompt(3);
    expect(state.reads).toBe(2);
    expect(h.children).toHaveLength(1);
  });

  test("are sent when its inputs stop answering once it was cut off", async () => {
    const { run, state } = scriptedShell();
    state.hanging = false;
    let stuck = false;
    const { h, prompt } = await promptHarness(() =>
      refreshRuntimeEnvironment(run, {
        // The look before the script has to finish, on a busy host too.
        inputsTimeoutMs: 500,
        lookAtInputs: (...args) =>
          stuck ? new Promise<undefined>(() => {}) : runtimeEnvironmentInputs(...args),
      }),
    );
    state.hanging = true;
    state.whileHanging = () => (stuck = true);
    writeFileSync(credential, "test-rotated");
    for (const turn of [1, 2, 3]) await prompt(turn);
    expect(state.reads).toBe(2);
    expect(h.children).toHaveLength(1);
  });
});
