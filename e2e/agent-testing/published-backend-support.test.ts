import { describe, expect, test } from "bun:test";
import path from "node:path";

import { publishedBackendEnvironment } from "./published-backend-support";

describe("published backend environment", () => {
  const home = "/run/root/backend/home";
  const env = publishedBackendEnvironment(
    {
      LANG: "en_GB.UTF-8",
      USER: "tester",
      PATH: "/host/bin",
      ORKESTRATOR_DATA_DIR: "/production",
      ORKESTRATOR_AGENT_MCP_TOKEN: "host-token",
      ANTHROPIC_API_KEY: "secret",
      GH_TOKEN: "secret",
      DISPLAY: ":0",
      HOME: "/Users/someone",
    },
    { home, tmp: "/run/root/backend/tmp", token: "backend-token" },
    ["/tools/bun/bin"],
  );

  test("keeps only the allowlisted host variables", () => {
    expect(env.LANG).toBe("en_GB.UTF-8");
    expect(env.USER).toBe("tester");
    for (const name of [
      "ORKESTRATOR_DATA_DIR",
      "ORKESTRATOR_AGENT_MCP_TOKEN",
      "ANTHROPIC_API_KEY",
      "GH_TOKEN",
      "DISPLAY",
    ]) {
      expect(env[name]).toBeUndefined();
    }
    const orkestrator = Object.keys(env).filter((name) => name.startsWith("ORKESTRATOR_"));
    expect(orkestrator.sort()).toEqual([
      "ORKESTRATOR_CONTROL_MCP_PORT",
      "ORKESTRATOR_GATEWAY_TOKEN",
      "ORKESTRATOR_HOST_REACHABILITY_CHECK",
      "ORKESTRATOR_SESSION_TITLE_GENERATION",
    ]);
    expect(env.ORKESTRATOR_GATEWAY_TOKEN).toBe("backend-token");
    expect(env.ORKESTRATOR_CONTROL_MCP_PORT).toBe("0");
    expect(env.ORKESTRATOR_HOST_REACHABILITY_CHECK).toBe("off");
    expect(env.ORKESTRATOR_SESSION_TITLE_GENERATION).toBe("0");
  });

  test("puts HOME, the XDG roots and TMPDIR under the run root, and builds PATH", () => {
    expect(env.HOME).toBe(home);
    for (const name of ["XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME"]) {
      expect(env[name]!.startsWith(`${home}${path.sep}`)).toBe(true);
    }
    expect(env.TMPDIR).toBe("/run/root/backend/tmp");
    expect(env.PATH!.split(path.delimiter)).toEqual([
      "/tools/bun/bin",
      "/usr/bin",
      "/bin",
      "/usr/sbin",
      "/sbin",
    ]);
  });

  test("forces Git's fsmonitor off through Git's environment config", () => {
    expect(env.GIT_CONFIG_NOSYSTEM).toBe("1");
    const count = Number(env.GIT_CONFIG_COUNT);
    const settings = Object.fromEntries(
      Array.from({ length: count }, (_, index) => [
        env[`GIT_CONFIG_KEY_${index}`],
        env[`GIT_CONFIG_VALUE_${index}`],
      ]),
    );
    expect(settings).toEqual({ "core.fsmonitor": "false" });
  });
});
