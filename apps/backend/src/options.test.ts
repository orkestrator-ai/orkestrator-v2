import { describe, expect, test } from "bun:test";
import { realpathSync } from "node:fs";
import { mkdir, mkdtemp, rename, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  assertSupportedPlatform,
  defaultDataDir,
  defaultTailscaleExecutable,
  MACOS_TAILSCALE_APP_CLI,
  parseOptions,
} from "./options.js";
import {
  SERVER_BOOLEAN_FLAGS,
  SERVER_VALUE_FLAGS,
  validateServerArguments,
} from "./server-flags.js";

describe("default gateway port", () => {
  const main = defaultDataDir(process.platform, {});

  test("only the default data directory's backend keeps the fixed port", () => {
    expect(parseOptions([], {}).port).toBeUndefined();
    expect(parseOptions(["--data-dir", main], {}).port).toBeUndefined();
    expect(parseOptions([], { ORKESTRATOR_DATA_DIR: main }).port).toBeUndefined();
    expect(parseOptions(["--data-dir", "/var/tmp/ork-b"], {}).port).toBe(0);
    expect(parseOptions([], { ORKESTRATOR_DATA_DIR: "/var/tmp/ork-b" }).port).toBe(0);
    expect(parseOptions(["--data-dir", `${main}-dev`], {}).port).toBe(0);
  });

  test("the test runner and agent-test backends never default to it", () => {
    expect(parseOptions([], { NODE_ENV: "test" }).port).toBe(0);
    expect(parseOptions(["--runtime-flavor", "agent-test"], {}).port).toBe(0);
    expect(parseOptions([], { ORKESTRATOR_RUNTIME_FLAVOR: "agent-test" }).port).toBe(0);
  });

  test("an explicit port wins on any data directory", () => {
    const other = ["--data-dir", "/var/tmp/ork-b"];
    expect(parseOptions([...other, "--port", "40000"], {}).port).toBe(40_000);
    expect(parseOptions(other, { ORKESTRATOR_GATEWAY_PORT: "40001" }).port).toBe(40_001);
    expect(parseOptions(["--port", "40002"], { NODE_ENV: "test" }).port).toBe(40_002);
    expect(parseOptions(["--port", "0"], {}).port).toBe(0);
  });
});

describe("standalone backend options", () => {
  test("uses platform-specific default data directories", () => {
    expect(defaultDataDir("darwin", {}, "/home/test")).toBe(
      path.join("/home/test", "Library", "Application Support", "orkestrator-v2"),
    );
    expect(() => defaultDataDir("win32", {}, "C:\\Users\\test")).toThrow(
      "does not support Windows",
    );
    expect(defaultDataDir("linux", { XDG_CONFIG_HOME: "/config" }, "/home/test")).toBe(
      "/config/orkestrator-v2",
    );
  });

  test("uses the Tailscale CLI bundled with the macOS app when available", () => {
    expect(
      defaultTailscaleExecutable("darwin", (candidate) => candidate === MACOS_TAILSCALE_APP_CLI),
    ).toBe(MACOS_TAILSCALE_APP_CLI);
    expect(defaultTailscaleExecutable("darwin", () => false)).toBe("tailscale");
    expect(defaultTailscaleExecutable("linux", () => true)).toBe("tailscale");
  });

  test("parses explicit paths, ephemeral ports, and development options", () => {
    const options = parseOptions(
      [
        "--data-dir",
        "/tmp/data",
        "--app-root",
        "/tmp/app",
        "--resource-root",
        "/tmp/resources",
        "--toolchain-bin-dir",
        "/tmp/toolchains/bin",
        "--renderer-root",
        "/tmp/web",
        "--renderer-dev-server-url",
        "http://127.0.0.1:1420",
        "--host",
        "127.0.0.1",
        "--fallback-host",
        "127.0.0.2",
        "--port",
        "0",
        "--control-host",
        "127.0.0.1",
        "--control-port",
        "0",
        "--compression",
        "on",
        "--allow-non-tailscale-bind",
        "--allowed-origins",
        "https://orkestrator.example,https://*.vercel.app",
        "--tailscale-serve",
        "--tailscale-serve-port",
        "8443",
        "--tailscale-bin",
        "/opt/tailscale",
      ],
      {},
    );

    expect(options).toMatchObject({
      dataDir: "/tmp/data",
      appRoot: "/tmp/app",
      resourceRoot: "/tmp/resources",
      toolchainBinDir: "/tmp/toolchains/bin",
      rendererRoot: "/tmp/web",
      rendererDevServerUrl: "http://127.0.0.1:1420",
      host: "127.0.0.1",
      fallbackHost: "127.0.0.2",
      port: 0,
      controlHost: "127.0.0.1",
      controlPort: 0,
      compression: "on",
      allowNonTailscaleBind: true,
      allowedOrigins: ["https://orkestrator.example", "https://*.vercel.app"],
      tailscaleServe: true,
      tailscaleServePort: 8443,
      tailscaleExecutable: "/opt/tailscale",
    });
  });

  test("tells an app that only restarts itself from one that updates itself", () => {
    const flags = (args: string[]) => {
      const { desktopUpdater, desktopRestarter } = parseOptions(args, {});
      return { desktopUpdater, desktopRestarter };
    };
    expect(flags([])).toEqual({ desktopUpdater: false, desktopRestarter: false });
    expect(flags(["--desktop-restarter"])).toEqual({
      desktopUpdater: false,
      desktopRestarter: true,
    });
    expect(flags(["--desktop-updater"])).toEqual({
      desktopUpdater: true,
      desktopRestarter: false,
    });
  });

  test("does not take the pre-rename --unsafe-allow-non-tailscale-bind spelling", () => {
    // Only source builds from before 2026-07-14 used it; no service unit did.
    expect(parseOptions([], {}).allowNonTailscaleBind).toBe(false);
    expect(parseOptions(["--allow-non-tailscale-bind"], {}).allowNonTailscaleBind).toBe(true);
    expect(parseOptions(["--unsafe-allow-non-tailscale-bind"], {}).allowNonTailscaleBind).toBe(
      false,
    );
  });

  test("--agent-tools-port is an exact port, absent by default", () => {
    expect(parseOptions([], {}).agentToolsPort).toBeUndefined();
    expect(parseOptions(["--agent-tools-port", "31500"], {}).agentToolsPort).toBe(31500);
    // 0 would hand the choice back to the OS, which is what the flag exists to stop.
    expect(() => parseOptions(["--agent-tools-port", "0"], {})).toThrow(
      "Invalid --agent-tools-port value: 0",
    );
    expect(() => parseOptions(["--agent-tools-port", "65536"], {})).toThrow(
      "Invalid --agent-tools-port value",
    );
  });

  test("rejects malformed, out-of-range, and missing option values", () => {
    expect(() => parseOptions(["--port", "3oops"], {})).toThrow("Invalid --port value");
    expect(() => parseOptions(["--port", "65536"], {})).toThrow("Invalid --port value");
    expect(() => parseOptions(["--host", "--port", "1"], {})).toThrow("Missing value for --host");
    expect(() => parseOptions(["--fallback-host", "--port", "1"], {})).toThrow(
      "Missing value for --fallback-host",
    );
    expect(() => parseOptions(["--control-port", "65536"], {})).toThrow(
      "Invalid --control-port value",
    );
    expect(() => parseOptions(["--control-host", "--port", "1"], {})).toThrow(
      "Missing value for --control-host",
    );
    expect(() => parseOptions(["--allowed-origins", "--port", "1"], {})).toThrow(
      "Missing value for --allowed-origins",
    );
    expect(() => parseOptions(["--compression", "zip"], {})).toThrow("Invalid --compression");
    expect(() => parseOptions(["--toolchain-bin-dir", "--port", "1"], {})).toThrow(
      "Missing value for --toolchain-bin-dir",
    );
    expect(() => parseOptions(["--tailscale-serve-port", "65536"], {})).toThrow(
      "Invalid --tailscale-serve-port value",
    );
    expect(() => parseOptions(["--tailscale-serve-port", "0"], {})).toThrow(
      "Invalid --tailscale-serve-port value",
    );
    expect(() => parseOptions(["--tailscale-bin", "--port", "1"], {})).toThrow(
      "Missing value for --tailscale-bin",
    );
    expect(() => parseOptions(["--loopback-client-port", "65536"], {})).toThrow(
      "Invalid --loopback-client-port value",
    );
    expect(() => parseOptions([], { ORKESTRATOR_LOOPBACK_CLIENT_PORT: "nope" })).toThrow(
      "Invalid --loopback-client-port value",
    );
  });

  test("parses the loopback client gateway port from the CLI or the environment", () => {
    expect(parseOptions([], {}).loopbackClientPort).toBeUndefined();
    expect(parseOptions(["--loopback-client-port", "0"], {}).loopbackClientPort).toBe(0);
    expect(parseOptions([], { ORKESTRATOR_LOOPBACK_CLIENT_PORT: "34123" }).loopbackClientPort).toBe(
      34123,
    );
    expect(
      parseOptions(["--loopback-client-port", "34124"], {
        ORKESTRATOR_LOOPBACK_CLIENT_PORT: "34123",
      }).loopbackClientPort,
    ).toBe(34124);
  });

  test("supports environment-managed Tailscale Serve configuration", () => {
    const options = parseOptions([], {
      ORKESTRATOR_TAILSCALE_SERVE: "1",
      ORKESTRATOR_TAILSCALE_SERVE_PORT: "9443",
      ORKESTRATOR_TAILSCALE_BIN: "/usr/local/bin/tailscale",
    });

    expect(options).toMatchObject({
      tailscaleServe: true,
      tailscaleServePort: 9443,
      tailscaleExecutable: "/usr/local/bin/tailscale",
    });
  });

  test("defaults the managed toolchain to the data directory and supports an environment override", () => {
    expect(parseOptions(["--data-dir", "/tmp/data"], {}).toolchainBinDir).toBe(
      path.join("/tmp/data", "toolchains", "bin"),
    );
    expect(
      parseOptions(["--data-dir", "/tmp/data"], {
        ORKESTRATOR_TOOLCHAIN_BIN: "/opt/orkestrator-tools",
      }).toolchainBinDir,
    ).toBe("/opt/orkestrator-tools");
  });

  test("prefers the installed toolchain set once `toolchain install` has pointed current at one", async () => {
    const dataDir = realpathSync(await mkdtemp(path.join(os.tmpdir(), "orkestrator-options-")));
    try {
      const binRoot = path.join(dataDir, "toolchains", "bin");
      await mkdir(path.join(binRoot, "set-a"), { recursive: true });
      // No link yet: the directory that was always searched.
      expect(parseOptions(["--data-dir", dataDir], {}).toolchainBinDir).toBe(binRoot);
      await symlink("set-a", path.join(binRoot, "current"), "dir");
      expect(parseOptions(["--data-dir", dataDir], {}).toolchainBinDir).toBe(
        path.join(binRoot, "set-a"),
      );
      await mkdir(path.join(binRoot, "set-b"));
      const running = parseOptions(["--data-dir", dataDir], {});
      const explicit = parseOptions(["--data-dir", dataDir], {
        ORKESTRATOR_TOOLCHAIN_BIN: path.join(binRoot, "current"),
      });
      await symlink("set-b", path.join(binRoot, "next"), "dir");
      await rename(path.join(binRoot, "next"), path.join(binRoot, "current"));
      expect(running.toolchainBinDir).toBe(path.join(binRoot, "set-a"));
      expect(explicit.toolchainBinDir).toBe(path.join(binRoot, "set-a"));
      expect(parseOptions(["--data-dir", dataDir], {}).toolchainBinDir).toBe(
        path.join(binRoot, "set-b"),
      );
      await rm(path.join(binRoot, "current"));
      await symlink("missing", path.join(binRoot, "current"), "dir");
      expect(parseOptions(["--data-dir", dataDir], {}).toolchainBinDir).toBe(binRoot);
    } finally {
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  test("falls back to the only activated set when no current link exists", async () => {
    const dataDir = await mkdtemp(path.join(os.tmpdir(), "orkestrator-options-"));
    try {
      const binRoot = path.join(dataDir, "toolchains", "bin");
      const setA = path.join(binRoot, "set-a");
      await mkdir(setA, { recursive: true });
      await writeFile(path.join(setA, "opencode"), "");
      expect(parseOptions(["--data-dir", dataDir], {}).toolchainBinDir).toBe(realpathSync(setA));

      // Two sets cannot be told apart without a pointer.
      await mkdir(path.join(binRoot, "set-b"));
      await writeFile(path.join(binRoot, "set-b", "opencode"), "");
      expect(parseOptions(["--data-dir", dataDir], {}).toolchainBinDir).toBe(realpathSync(binRoot));
    } finally {
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  test("keeps a hand-filled toolchain directory even when a set sits beside its executables", async () => {
    const dataDir = await mkdtemp(path.join(os.tmpdir(), "orkestrator-options-"));
    try {
      const binRoot = path.join(dataDir, "toolchains", "bin");
      await mkdir(path.join(binRoot, "set-a"), { recursive: true });
      await writeFile(path.join(binRoot, "set-a", "opencode"), "");
      await writeFile(path.join(binRoot, "codex"), "");
      expect(parseOptions(["--data-dir", dataDir], {}).toolchainBinDir).toBe(realpathSync(binRoot));
    } finally {
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  test("reads allowed origins from the environment and lets CLI values take precedence", () => {
    expect(
      parseOptions([], {
        ORKESTRATOR_GATEWAY_ALLOWED_ORIGINS: " https://one.example, ,https://*.example.net ",
      }).allowedOrigins,
    ).toEqual(["https://one.example", "https://*.example.net"]);

    expect(
      parseOptions(
        [
          "--allowed-origins",
          "https://cli.example",
          "--compression",
          "off",
          "--tailscale-serve-port",
          "9443",
          "--tailscale-bin",
          "/cli/tailscale",
        ],
        {
          ORKESTRATOR_GATEWAY_ALLOWED_ORIGINS: "https://env.example",
          ORKESTRATOR_TAILSCALE_SERVE_PORT: "8443",
          ORKESTRATOR_TAILSCALE_BIN: "/env/tailscale",
          ORKESTRATOR_GATEWAY_COMPRESSION: "body",
        },
      ),
    ).toMatchObject({
      allowedOrigins: ["https://cli.example"],
      compression: "off",
      tailscaleServePort: 9443,
      tailscaleExecutable: "/cli/tailscale",
    });
  });

  test("accepts compression modes from CLI and environment", () => {
    expect(parseOptions(["--compression", "body"], {}).compression).toBe("body");
    expect(parseOptions([], { ORKESTRATOR_GATEWAY_COMPRESSION: "on" }).compression).toBe("on");
    expect(() => parseOptions([], { ORKESTRATOR_GATEWAY_COMPRESSION: "zip" })).toThrow(
      "Invalid ORKESTRATOR_GATEWAY_COMPRESSION",
    );
  });

  test("only enables environment-managed Tailscale Serve for the explicit value 1", () => {
    expect(parseOptions([], { ORKESTRATOR_TAILSCALE_SERVE: "0" }).tailscaleServe).toBe(false);
    expect(parseOptions([], { ORKESTRATOR_TAILSCALE_SERVE: "true" }).tailscaleServe).toBe(false);
    expect(parseOptions([], { ORKESTRATOR_TAILSCALE_SERVE: "1" }).tailscaleServe).toBe(true);
    expect(parseOptions(["--tailscale-serve"], {}).tailscaleServe).toBe(true);
    expect(parseOptions(["--desktop-web-client"], {}).desktopWebClient).toBe(true);
    expect(parseOptions([], {}).desktopWebClient).toBe(false);
  });

  test("parses an agent-test isolation policy", () => {
    expect(
      parseOptions(
        [
          "--runtime-flavor",
          "agent-test",
          "--worktree-dir",
          "/profiles/qa/worktrees",
          "--docker-image",
          "orkestrator-v2:dev-workspace",
          "--credential-source",
          "codex",
          "--strict-gateway-port",
        ],
        {},
      ),
    ).toMatchObject({
      runtimeFlavor: "agent-test",
      worktreeDir: "/profiles/qa/worktrees",
      dockerImage: "orkestrator-v2:dev-workspace",
      strictDockerOwner: true,
      strictGatewayPort: true,
      credentialSources: ["codex"],
    });
    expect(() => parseOptions(["--runtime-flavor", "preview"], {})).toThrow("runtime-flavor");
    expect(parseOptions(["--credential-source", "cursor,grok"], {}).credentialSources).toEqual([
      "cursor",
      "grok",
    ]);
    expect(() => parseOptions(["--credential-source", "github"], {})).toThrow("credential-source");
  });

  test("explicitly supports macOS and Linux only", () => {
    expect(() => assertSupportedPlatform("darwin")).not.toThrow();
    expect(() => assertSupportedPlatform("linux")).not.toThrow();
    expect(() => assertSupportedPlatform("win32")).toThrow("does not support Windows");
  });
});

describe("service flag inventory", () => {
  test("lists exactly the flags parseOptions reads", async () => {
    const source = await Bun.file(new URL("./options.ts", import.meta.url)).text();
    const valueFlags = new Set(
      [...source.matchAll(/valueAfter\(args, "(--[a-z0-9-]+)"\)/g)].map((match) => match[1]!),
    );
    const booleanFlags = new Set(
      [...source.matchAll(/args\.includes\("(--[a-z0-9-]+)"\)/g)].map((match) => match[1]!),
    );
    // The published launcher classifies invocations with this inventory; a flag
    // parsed here but missing there would be refused as a typo.
    expect([...SERVER_VALUE_FLAGS].sort()).toEqual([...valueFlags].sort());
    expect([...SERVER_BOOLEAN_FLAGS].sort()).toEqual([...booleanFlags].sort());
  });

  test("validates service argument lists without echoing unexpected values", () => {
    expect(validateServerArguments([])).toBeNull();
    expect(
      validateServerArguments(["--host", "127.0.0.1", "--port", "0", "--allow-non-tailscale-bind"]),
    ).toBeNull();
    expect(validateServerArguments(["--port"])).toBe("Missing value for --port");
    expect(validateServerArguments(["--port", "--host"])).toBe("Missing value for --port");
    expect(validateServerArguments(["--prot", "1"])).toBe("Unknown service option: --prot");
    expect(validateServerArguments(["--prompt=secret words"])).toBe(
      "Unknown service option: --prompt",
    );
    const positional = validateServerArguments(["secret prompt text"]);
    expect(positional).not.toContain("secret");
  });
});
