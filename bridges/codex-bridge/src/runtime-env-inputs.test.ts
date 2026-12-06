/**
 * Skipping the per-dispatch runtime-environment shell when nothing it reads
 * changed (efficiency item 2006, B-11), and that the fingerprint's inputs
 * still match `docker/runtime-env.sh`.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execFile as execFileCallback } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { refreshRuntimeEnvironment } from "./runtime-env.js";
import {
  DEFAULT_BASH_ENV_FILE,
  DEFAULT_GITHUB_CREDENTIAL_FILE,
  DEFAULT_RUNTIME_ENV_FILE,
  RUNTIME_ENV_REREAD_BACKSTOP_MS,
  commonRuntimeDirectories,
  parseRuntimeEnvSnapshot,
  runtimeEnvironmentInputs,
  unquoteShellWord,
} from "./runtime-env-inputs.js";

const execFile = promisify(execFileCallback);
const REPOSITORY_SCRIPT = join(import.meta.dir, "../../../docker/runtime-env.sh");

const MANAGED = [
  "HOME",
  "PATH",
  "BUN_INSTALL",
  "CARGO_HOME",
  "MISE_DATA_DIR",
  "MISE_SHIMS_DIR",
  "BASH_ENV",
  "GITHUB_TOKEN",
  "GH_TOKEN",
  "ORKESTRATOR_RUNTIME_ENV_SCRIPT",
  "ORKESTRATOR_RUNTIME_ENV_FILE",
  "ORKESTRATOR_BASH_ENV_FILE",
  "ORKESTRATOR_GITHUB_CREDENTIAL_FILE",
] as const;
const saved = new Map<string, string | undefined>();
let dir = "";

beforeEach(() => {
  for (const name of MANAGED) saved.set(name, process.env[name]);
  dir = mkdtempSync(join(tmpdir(), "codex-runtime-env-inputs-"));
  mkdirSync(join(dir, "home"), { recursive: true });
  process.env.HOME = join(dir, "home");
  process.env.PATH = "/usr/bin:/bin";
  for (const name of [
    "BUN_INSTALL",
    "CARGO_HOME",
    "MISE_DATA_DIR",
    "MISE_SHIMS_DIR",
    "BASH_ENV",
    "GITHUB_TOKEN",
    "GH_TOKEN",
  ]) {
    delete process.env[name];
  }
  process.env.ORKESTRATOR_RUNTIME_ENV_SCRIPT = join(dir, "runtime-env.sh");
  process.env.ORKESTRATOR_RUNTIME_ENV_FILE = join(dir, "state", "runtime-env.sh");
  process.env.ORKESTRATOR_BASH_ENV_FILE = join(dir, "state", "bash-env.sh");
  process.env.ORKESTRATOR_GITHUB_CREDENTIAL_FILE = join(dir, "state", "github-token");
});

afterEach(() => {
  for (const [name, value] of saved) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  rmSync(dir, { recursive: true, force: true });
});

/** An executor that answers with this process's own environment and counts spawns. */
function echoingShell() {
  const shell = {
    spawns: 0,
    run: (async () => {
      shell.spawns += 1;
      const env = Object.entries(process.env)
        .map(([name, value]) => `${name}=${value ?? ""}`)
        .join("\n");
      return { stdout: `orkestrator-runtime-env-read-ok\n${env}`, stderr: "" };
    }) as unknown as typeof execFile,
  };
  return shell;
}

describe("the runtime environment re-read", () => {
  test("a dispatch with unchanged inputs spawns no shell", async () => {
    writeFileSync(process.env.ORKESTRATOR_RUNTIME_ENV_SCRIPT!, "# script\n");
    const shell = echoingShell();
    await refreshRuntimeEnvironment(shell.run);
    await refreshRuntimeEnvironment(shell.run);
    await refreshRuntimeEnvironment(shell.run);
    expect(shell.spawns).toBe(1);
  });

  test("a changed script is picked up by the next dispatch", async () => {
    const script = process.env.ORKESTRATOR_RUNTIME_ENV_SCRIPT!;
    writeFileSync(script, "# script v1\n");
    const shell = echoingShell();
    await refreshRuntimeEnvironment(shell.run);
    writeFileSync(script, "# script v2, longer\n");
    await refreshRuntimeEnvironment(shell.run);
    expect(shell.spawns).toBe(2);
  });

  test("a rotated credential, a new tool directory or a snapshot entry each trigger a read", async () => {
    writeFileSync(process.env.ORKESTRATOR_RUNTIME_ENV_SCRIPT!, "# script\n");
    mkdirSync(join(dir, "state"), { recursive: true });
    const shell = echoingShell();
    await refreshRuntimeEnvironment(shell.run);
    expect(shell.spawns).toBe(1);

    writeFileSync(process.env.ORKESTRATOR_GITHUB_CREDENTIAL_FILE!, "rotated");
    await refreshRuntimeEnvironment(shell.run);
    expect(shell.spawns).toBe(2);

    mkdirSync(join(process.env.HOME!, ".cargo", "bin"), { recursive: true });
    await refreshRuntimeEnvironment(shell.run);
    expect(shell.spawns).toBe(3);

    const listed = join(dir, "listed-tool", "bin");
    writeFileSync(
      process.env.ORKESTRATOR_RUNTIME_ENV_FILE!,
      `# orkestrator-runtime-env: v3\norkestrator_append_path '${listed}'\nexport PATH\n`,
    );
    await refreshRuntimeEnvironment(shell.run);
    expect(shell.spawns).toBe(4);
    await refreshRuntimeEnvironment(shell.run);
    expect(shell.spawns).toBe(4);
    // The listed directory appearing later is a change too.
    mkdirSync(listed, { recursive: true });
    await refreshRuntimeEnvironment(shell.run);
    expect(shell.spawns).toBe(5);
  });

  test("this process's own environment changing triggers a read", async () => {
    writeFileSync(process.env.ORKESTRATOR_RUNTIME_ENV_SCRIPT!, "# script\n");
    const shell = echoingShell();
    await refreshRuntimeEnvironment(shell.run);
    process.env.GITHUB_TOKEN = "set-elsewhere";
    await refreshRuntimeEnvironment(shell.run);
    expect(shell.spawns).toBe(2);
  });

  test("re-reads after the backstop even when nothing changed", async () => {
    writeFileSync(process.env.ORKESTRATOR_RUNTIME_ENV_SCRIPT!, "# script\n");
    const shell = echoingShell();
    let now = 1_000;
    await refreshRuntimeEnvironment(shell.run, { now: () => now });
    now += RUNTIME_ENV_REREAD_BACKSTOP_MS - 1;
    await refreshRuntimeEnvironment(shell.run, { now: () => now });
    expect(shell.spawns).toBe(1);
    now += 1;
    await refreshRuntimeEnvironment(shell.run, { now: () => now });
    expect(shell.spawns).toBe(2);
  });

  test("a failed read is not remembered", async () => {
    writeFileSync(process.env.ORKESTRATOR_RUNTIME_ENV_SCRIPT!, "# script\n");
    let spawns = 0;
    const failing = (async () => {
      spawns += 1;
      throw new Error("shell unavailable");
    }) as unknown as typeof execFile;
    await refreshRuntimeEnvironment(failing);
    await refreshRuntimeEnvironment(failing);
    expect(spawns).toBe(2);
  });

  test("an input that moves while the script runs is not remembered", async () => {
    writeFileSync(process.env.ORKESTRATOR_RUNTIME_ENV_SCRIPT!, "# script\n");
    mkdirSync(join(dir, "state"), { recursive: true });
    let spawns = 0;
    const racing = (async () => {
      spawns += 1;
      if (spawns === 1) writeFileSync(process.env.ORKESTRATOR_GITHUB_CREDENTIAL_FILE!, "mid-read");
      return { stdout: "orkestrator-runtime-env-read-ok\n", stderr: "" };
    }) as unknown as typeof execFile;
    await refreshRuntimeEnvironment(racing);
    await refreshRuntimeEnvironment(racing);
    await refreshRuntimeEnvironment(racing);
    expect(spawns).toBe(2);
  });

  test("refresh bypasses the memo for a FIFO or an oversized snapshot", async () => {
    const snapshot = process.env.ORKESTRATOR_RUNTIME_ENV_FILE!;
    mkdirSync(join(dir, "state"), { recursive: true });
    await execFile("mkfifo", [snapshot]);
    const shell = echoingShell();
    await refreshRuntimeEnvironment(shell.run);
    expect(await runtimeEnvironmentInputs(REPOSITORY_SCRIPT, process.env)).toBeUndefined();
    rmSync(snapshot);
    writeFileSync(snapshot, Buffer.alloc(256 * 1024 + 1));
    await refreshRuntimeEnvironment(shell.run);
    await refreshRuntimeEnvironment(shell.run);
    expect(await runtimeEnvironmentInputs(REPOSITORY_SCRIPT, process.env)).toBeUndefined();
    expect(shell.spawns).toBe(3);
  });

  test("retries a transient GitHub credential read failure inside a successful shell", async () => {
    const credential = process.env.ORKESTRATOR_GITHUB_CREDENTIAL_FILE!;
    mkdirSync(join(dir, "state"), { recursive: true });
    writeFileSync(credential, "test-rotated-token");
    // Run the real helper with a cat that fails once. Neither the credential
    // file nor the helper changes between refreshes.
    writeFileSync(
      process.env.ORKESTRATOR_RUNTIME_ENV_SCRIPT!,
      [
        "cat() {",
        '  if [ "$1" = "$ORKESTRATOR_GITHUB_CREDENTIAL_FILE" ] &&',
        '     [ "$FAIL_CREDENTIAL_READ" = yes ]; then return 1; fi',
        '  command cat "$@"',
        "}",
        `. '${REPOSITORY_SCRIPT}'`,
      ].join("\n"),
    );
    let spawns = 0;
    const counting = (async (file: string, args: string[], options: { env: NodeJS.ProcessEnv }) => {
      spawns += 1;
      return execFile(file, args, {
        ...options,
        env: { ...options.env, FAIL_CREDENTIAL_READ: spawns === 1 ? "yes" : "no" },
      });
    }) as typeof execFile;
    // Precreate the file the helper otherwise writes on the first refresh.
    writeFileSync(process.env.ORKESTRATOR_BASH_ENV_FILE!, "");
    process.env.GITHUB_TOKEN = "test-stale-token";
    await refreshRuntimeEnvironment(counting);
    expect(process.env.GITHUB_TOKEN).toBeUndefined();
    await refreshRuntimeEnvironment(counting);
    expect(process.env.GITHUB_TOKEN).toBe("test-rotated-token");
    expect(spawns).toBe(2);
    writeFileSync(credential, "");
    await refreshRuntimeEnvironment(counting);
    expect(process.env.GITHUB_TOKEN).toBeUndefined();
    await refreshRuntimeEnvironment(counting);
    expect(spawns).toBe(3);
  });

  test("the real script: unchanged inputs spawn once, a new tool directory is picked up", async () => {
    process.env.ORKESTRATOR_RUNTIME_ENV_SCRIPT = REPOSITORY_SCRIPT;
    let spawns = 0;
    const counting = ((...args: Parameters<typeof execFile>) => {
      spawns += 1;
      return execFile(...args);
    }) as typeof execFile;
    await refreshRuntimeEnvironment(counting);
    // The first read created bash-env.sh, so it was not remembered; the second is.
    await refreshRuntimeEnvironment(counting);
    const settled = spawns;
    await refreshRuntimeEnvironment(counting);
    await refreshRuntimeEnvironment(counting);
    expect(spawns).toBe(settled);
    expect(settled).toBeLessThanOrEqual(2);

    const cargo = join(process.env.HOME!, ".cargo", "bin");
    mkdirSync(cargo, { recursive: true });
    await refreshRuntimeEnvironment(counting);
    expect(spawns).toBe(settled + 1);
    expect(process.env.PATH?.split(":")).toContain(cargo);
  });
});

describe("the fingerprint's inputs", () => {
  const script = readFileSync(REPOSITORY_SCRIPT, "utf8");

  test("name every file the script reads, at the script's defaults", () => {
    const defaults = new Map(
      [...script.matchAll(/^(ORKESTRATOR_[A-Z_]+_FILE)="\$\{\1:-([^}]+)\}"$/gm)].map((match) => [
        match[1]!,
        match[2]!,
      ]),
    );
    expect(defaults).toEqual(
      new Map([
        ["ORKESTRATOR_RUNTIME_ENV_FILE", DEFAULT_RUNTIME_ENV_FILE],
        ["ORKESTRATOR_BASH_ENV_FILE", DEFAULT_BASH_ENV_FILE],
        ["ORKESTRATOR_GITHUB_CREDENTIAL_FILE", DEFAULT_GITHUB_CREDENTIAL_FILE],
      ]),
    );
  });

  test("probe every directory the script adds to PATH", () => {
    const env: Record<string, string> = {
      HOME: "/h",
      MISE_SHIMS_DIR: "/mise/shims",
      BUN_INSTALL: "/bun",
      CARGO_HOME: "/cargo",
      GOPATH: "/go",
      PNPM_HOME: "/pnpm",
      DENO_INSTALL: "/deno",
      PYENV_ROOT: "/pyenv",
      RYE_HOME: "/rye",
      UV_TOOL_BIN_DIR: "/uv",
      VOLTA_HOME: "/volta",
    };
    const written = [...script.matchAll(/^\s+"\$path_writer" "([^"]+)"$/gm)]
      .map((match) => match[1]!)
      .filter((word) => word !== "$orkestrator_common_mise_shims")
      .map((word) => word.replace(/\$([A-Z_]+)/g, (_, name: string) => env[name] ?? `<${name}>`));
    expect(written.length).toBeGreaterThan(20);
    const probed = new Set(commonRuntimeDirectories((name) => env[name]));
    for (const directory of written) expect(probed.has(directory)).toBe(true);
    expect(probed.has("/mise/shims")).toBe(true);
  });

  test("read the snapshot's PATH entries and soft exports as the script writes them", () => {
    expect(unquoteShellWord("'it'\\''s here'")).toBe("it's here");
    const parsed = parseRuntimeEnvSnapshot(
      [
        "# orkestrator-runtime-env: v3",
        "orkestrator_append_path '/opt/tool/bin'",
        "orkestrator_append_path '/odd'\\''dir'",
        "export PATH",
        'if [ -z "${MISE_DATA_DIR:-}" ]; then',
        "    MISE_DATA_DIR='/data/mise'",
        "    export MISE_DATA_DIR",
        "fi",
      ].join("\n"),
    );
    expect(parsed.pathEntries).toEqual(["/opt/tool/bin", "/odd'dir"]);
    expect(parsed.exports.get("MISE_DATA_DIR")).toBe("/data/mise");
  });
});
