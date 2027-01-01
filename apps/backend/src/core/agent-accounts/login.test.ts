import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import type { ChildProcess } from "node:child_process";

import {
  agentAccountLoginCommand,
  beginAgentAccountLogin,
  canPreventSystemBrowserLaunch,
  ensureBrowserShim,
  envWithoutBrowser,
  loginFailureMessage,
  loginFailureReason,
  parseClaudeLoginOutput,
  parseCodexDeviceLoginOutput,
  withoutSystemBrowserLaunch,
  type SpawnLike,
} from "./login.js";

const CLAUDE_OUTPUT = [
  "Opening browser to sign in…",
  "If the browser didn't open, visit: https://claude.com/cai/oauth/authorize?code=true&client_id=x&state=s",
  "Paste code here if prompted > ",
].join("\n");

const CODEX_OUTPUT = [
  "Welcome to Codex [v\u001b[90m0.158.0\u001b[0m]",
  "1. Open this link in your browser and sign in to your account",
  "   \u001b[94mhttps://auth.openai.com/codex/device\u001b[0m",
  "2. Enter this one-time code \u001b[90m(expires in 15 minutes)\u001b[0m",
  "   \u001b[94mABCD-EFGH1\u001b[0m",
].join("\n");

describe("login failure reasons", () => {
  test("names the CLI's own reason without the URL, code or anything token-shaped", () => {
    const output = [
      CLAUDE_OUTPUT,
      "Login failed: token exchange refused for state Zx9aQ2wErTy7uIoP3aSdFgHjKl0",
    ].join("\n");
    const message = loginFailureMessage(1, output);
    expect(message).toBe(
      "The sign-in did not complete: Login failed: token exchange refused for state …",
    );
    expect(message).not.toContain("https://");
    expect(message).not.toContain("Zx9aQ2wErTy7uIoP3aSdFgHjKl0");
  });

  test("skips lines that carry a device code", () => {
    expect(loginFailureReason(`${CODEX_OUTPUT}\nError: ABCD-EFGH1 expired`)).toBeUndefined();
  });

  test("adds what to do for a locked keychain and a mismatched code", () => {
    expect(
      loginFailureMessage(
        1,
        "Couldn't save your login. If your Mac's keychain is locked, unlock it and log in again.",
      ),
    ).toContain("Unlock this machine's login keychain");
    expect(loginFailureMessage(1, "Login failed: Invalid code")).toContain(
      "paste the code from the newest browser page",
    );
  });

  test("falls back to the exit code", () => {
    expect(loginFailureMessage(1, CLAUDE_OUTPUT)).toBe(
      "The sign-in did not complete (exit code 1)",
    );
  });
});

describe("login output parsing", () => {
  test("finds Claude's authorize URL", () => {
    expect(parseClaudeLoginOutput(CLAUDE_OUTPUT).url).toBe(
      "https://claude.com/cai/oauth/authorize?code=true&client_id=x&state=s",
    );
    expect(parseClaudeLoginOutput("Opening browser to sign in…")).toEqual({});
  });

  test("finds Codex's verification URL and one-time code through ANSI colour", () => {
    expect(parseCodexDeviceLoginOutput(CODEX_OUTPUT)).toEqual({
      url: "https://auth.openai.com/codex/device",
      userCode: "ABCD-EFGH1",
    });
  });
});

describe("agentAccountLoginCommand", () => {
  test("points Claude at the account and shims the browser opener", () => {
    const command = agentAccountLoginCommand({
      platform: "claude",
      executable: "/bin/claude",
      accountHome: "/data/claude/one",
      browserShimDirectory: "/data/.login-shim",
      env: { PATH: "/usr/bin", ANTHROPIC_API_KEY: "k", CLAUDE_CODE_OAUTH_TOKEN: "t" },
    });
    expect(command.args).toEqual(["auth", "login"]);
    expect(command.env.CLAUDE_CONFIG_DIR).toBe("/data/claude/one");
    expect(command.env.PATH).toBe("/data/.login-shim:/usr/bin");
    expect(command.env.BROWSER).toBe("orkestrator-no-browser");
    expect(command.env.ANTHROPIC_API_KEY).toBeUndefined();
    expect(command.env.CLAUDE_CODE_OAUTH_TOKEN).toBeUndefined();
  });

  test("uses Codex device auth against the account's home", () => {
    const command = agentAccountLoginCommand({
      platform: "codex",
      executable: "/bin/codex",
      accountHome: "/data/codex/one",
      browserShimDirectory: "/data/.login-shim",
      env: { OPENAI_API_KEY: "k", CODEX_HOME: "/elsewhere" },
    });
    expect(command.args).toEqual(["login", "--device-auth"]);
    expect(command.env.CODEX_HOME).toBe("/data/codex/one");
    expect(command.env.OPENAI_API_KEY).toBeUndefined();
  });
});

describe("keeping a login CLI from opening a page on the host", () => {
  let root: string;
  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), "login shim "));
  });
  afterEach(() => rm(root, { recursive: true, force: true }));

  test("BROWSER still resolves to the no-op when a CLI splits it on spaces", async () => {
    // The data directory's path contains a space on macOS ("Application Support").
    const shim = await ensureBrowserShim(path.join(root, "Application Support", ".login-shim"));
    const env = envWithoutBrowser({ PATH: "/usr/bin:/bin" }, shim);
    for (const name of ["BROWSER", "GH_BROWSER"] as const) {
      const [command, ...rest] = env[name]!.split(/\s+/);
      expect(rest).toEqual([]);
      expect(Bun.which(command!, { PATH: env.PATH })).toBe(path.join(shim, command!));
    }
    // A CLI that ignores both and runs the system's opener finds the no-op first.
    for (const opener of ["open", "xdg-open", "x-www-browser", "www-browser"])
      expect(Bun.which(opener, { PATH: env.PATH })).toBe(path.join(shim, opener));
    const run = Bun.spawnSync([env.BROWSER!, "https://example.com/device"], { env });
    expect(run.exitCode).toBe(0);
  });

  test("denies macOS's own page opener to a CLI that calls it directly", () => {
    const command = { executable: "/bin/grok", args: ["login", "--device-auth"] };
    const wrapped = withoutSystemBrowserLaunch(command, {
      platform: "darwin",
      exists: () => true,
    });
    expect(wrapped.executable).toBe("/usr/bin/sandbox-exec");
    expect(wrapped.args).toEqual([
      "-p",
      "(version 1)(allow default)(deny lsopen)",
      "/bin/grok",
      "login",
      "--device-auth",
    ]);
    // Linux has no such call.
    const linux = { platform: "linux" as const, exists: () => false };
    expect(canPreventSystemBrowserLaunch(linux)).toBe(true);
    expect(withoutSystemBrowserLaunch(command, linux)).toEqual(command);
  });

  test("a Mac without the wrapper is refused, never run bare", () => {
    const host = { platform: "darwin" as const, exists: () => false };
    expect(canPreventSystemBrowserLaunch(host)).toBe(false);
    expect(() =>
      withoutSystemBrowserLaunch({ executable: "/bin/grok", args: ["login"] }, host),
    ).toThrow("cannot stop the sign-in from opening a page");
  });

  // The real wrapper with its real profile: a macOS that stopped accepting
  // either would open pages, or break sign-in, with every fake still passing.
  test.skipIf(process.platform !== "darwin")(
    "macOS runs a wrapped command and refuses its request to open an app",
    async () => {
      const root = await mkdtemp(path.join(tmpdir(), "orkestrator-no-open-"));
      try {
        // An app of this test's own that only leaves a file behind if it runs.
        const app = path.join(root, "Probe.app");
        const marker = path.join(root, "opened");
        await mkdir(path.join(app, "Contents", "MacOS"), { recursive: true });
        await writeFile(
          path.join(app, "Contents", "Info.plist"),
          `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
<key>CFBundleExecutable</key><string>probe</string>
<key>CFBundleIdentifier</key><string>test.orkestrator.no-open.${path.basename(root)}</string>
<key>CFBundlePackageType</key><string>APPL</string>
<key>LSBackgroundOnly</key><true/>
</dict></plist>
`,
        );
        await writeFile(
          path.join(app, "Contents", "MacOS", "probe"),
          `#!/bin/sh\ntouch '${marker}'\n`,
          { mode: 0o755 },
        );
        const run = (executable: string, args: string[]) => {
          const wrapped = withoutSystemBrowserLaunch({ executable, args });
          return Bun.spawnSync([wrapped.executable, ...wrapped.args], { timeout: 10_000 });
        };
        const echoed = run("/bin/echo", ["signed in"]);
        expect(echoed.exitCode).toBe(0);
        expect(echoed.stdout.toString()).toBe("signed in\n");

        const opened = run("/usr/bin/open", ["-g", "-n", app]);
        expect(opened.exitCode).toBe(1);
        // The refusal of the open itself, not a bad app or a bad profile.
        expect(opened.stderr.toString()).toContain("_LSOpenURLsWithCompletionHandler");
        expect(await Bun.file(marker).exists()).toBe(false);
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    },
  );
});

type FakeChild = ChildProcess & {
  stdoutStream: PassThrough;
  stdinWrites: string[];
  finish: (code: number | null, signal?: NodeJS.Signals | null) => void;
};

function fakeSpawn(): { spawnImpl: SpawnLike; child: () => FakeChild } {
  let current: FakeChild | undefined;
  const spawnImpl: SpawnLike = () => {
    const emitter = new EventEmitter() as FakeChild;
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const stdin = new PassThrough();
    const writes: string[] = [];
    stdin.on("data", (chunk) => writes.push(chunk.toString()));
    Object.assign(emitter, {
      stdout,
      stderr,
      stdin,
      exitCode: null,
      signalCode: null,
      stdoutStream: stdout,
      stdinWrites: writes,
      kill: (signal: NodeJS.Signals = "SIGTERM") => {
        emitter.finish(null, signal);
        return true;
      },
      finish: (code: number | null, signal: NodeJS.Signals | null = null) => {
        Object.assign(emitter, { exitCode: code, signalCode: signal });
        emitter.emit("exit", code, signal);
      },
    });
    current = emitter;
    return emitter;
  };
  return { spawnImpl, child: () => current! };
}

const command = { command: "cli", args: [], env: {} };

describe("beginAgentAccountLogin", () => {
  test("Claude resolves on the URL, forwards the pasted code and completes on exit 0", async () => {
    const fake = fakeSpawn();
    const started = beginAgentAccountLogin("claude", command, { spawnImpl: fake.spawnImpl });
    fake.child().stdoutStream.write(CLAUDE_OUTPUT);
    const handle = await started;

    expect(handle.needsCode).toBe(true);
    expect(handle.url).toContain("/oauth/authorize");
    handle.submitCode("  abc#def  ");
    await Bun.sleep(0);
    expect(fake.child().stdinWrites.join("")).toBe("abc#def\n");
    expect(() => handle.submitCode("two\nlines")).toThrow();

    fake.child().finish(0);
    await expect(handle.completion).resolves.toBeUndefined();
  });

  test("Codex waits for both the URL and the code", async () => {
    const fake = fakeSpawn();
    let resolved = false;
    const started = beginAgentAccountLogin("codex", command, { spawnImpl: fake.spawnImpl }).then(
      (handle) => {
        resolved = true;
        return handle;
      },
    );
    fake.child().stdoutStream.write("   https://auth.openai.com/codex/device\n");
    await Bun.sleep(5);
    expect(resolved).toBe(false);
    fake.child().stdoutStream.write("   ABCD-EFGH1\n");
    const handle = await started;
    expect(handle).toMatchObject({ userCode: "ABCD-EFGH1", needsCode: false });

    fake.child().finish(1);
    await expect(handle.completion).rejects.toThrow("exit code 1");
  });

  test("fails when the CLI prints nothing usable in time", async () => {
    const fake = fakeSpawn();
    await expect(
      beginAgentAccountLogin("claude", command, {
        spawnImpl: fake.spawnImpl,
        startupTimeoutMs: 10,
      }),
    ).rejects.toThrow("did not start in time");
  });

  test("a signal stops a CLI that has printed nothing yet", async () => {
    const fake = fakeSpawn();
    const controller = new AbortController();
    const started = beginAgentAccountLogin("github", command, {
      spawnImpl: fake.spawnImpl,
      signal: controller.signal,
    });
    controller.abort();
    await expect(started).rejects.toThrow("The sign-in was cancelled");
    expect(fake.child().signalCode).toBe("SIGTERM");
  });

  test("a signal that fired before the start spawns nothing", async () => {
    const fake = fakeSpawn();
    await expect(
      beginAgentAccountLogin("github", command, {
        spawnImpl: fake.spawnImpl,
        signal: AbortSignal.abort(),
      }),
    ).rejects.toThrow("The sign-in was cancelled");
    expect(fake.child()).toBeUndefined();
  });

  test("a cancelled sign-in never completes, even when the CLI exits 0", async () => {
    const fake = fakeSpawn();
    const started = beginAgentAccountLogin("codex", command, { spawnImpl: fake.spawnImpl });
    fake.child().stdoutStream.write(CODEX_OUTPUT);
    const handle = await started;
    // Codex traps SIGTERM and exits cleanly.
    fake.child().kill = (() => {
      fake.child().finish(0);
      return true;
    }) as FakeChild["kill"];

    handle.cancel();

    await expect(handle.completion).rejects.toThrow("cancelled");
  });

  test("an exit before the prompt rejects the start", async () => {
    const fake = fakeSpawn();
    const started = beginAgentAccountLogin("codex", command, { spawnImpl: fake.spawnImpl });
    fake.child().finish(2);
    await expect(started).rejects.toThrow("exit code 2");
  });
});
