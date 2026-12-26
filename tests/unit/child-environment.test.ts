import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { childEnvironment, isolatedBackendEnvironment } from "../helpers/child-environment";

let root: string;

beforeEach(() => {
  root = mkdtempSync(path.join(os.tmpdir(), "ork-child-environment-"));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

test("drops the surrounding Orkestrator's variables and keeps the rest", () => {
  const inherited = {
    PATH: "/bin",
    HOME: "/home/user",
    CI: "true",
    ORKESTRATOR_PORTABLE_WORKER: "1",
    XDG_RUNTIME_DIR: "/dev/shm/worker",
    ORKESTRATOR_RESOURCE_ROOT: "/app/resources",
    ORKESTRATOR_CONTROL_MCP_PORT: "40001",
    ORKESTRATOR_GATEWAY_TOKEN: "host-token",
    ORKESTRATOR_WORKTREE_DIR: "/tmp/worktrees",
    ORKESTRATOR_DOCKER_IMAGE: "image:test",
    ORKESTRATOR_TEST_TIER: "slow",
  };
  const before = { ...inherited };
  expect(childEnvironment({}, inherited)).toEqual({
    PATH: "/bin",
    HOME: "/home/user",
    CI: "true",
    ORKESTRATOR_WORKTREE_DIR: "/tmp/worktrees",
    ORKESTRATOR_DOCKER_IMAGE: "image:test",
    ORKESTRATOR_TEST_TIER: "slow",
  });
  expect(inherited).toEqual(before);
});

test("drops the installed app's NODE_ENV and keeps the test runner's", () => {
  expect(childEnvironment({}, { NODE_ENV: "production" })).toEqual({});
  expect(childEnvironment({}, { NODE_ENV: "test" })).toEqual({ NODE_ENV: "test" });
});

test("a test's own value wins over the inherited one, whatever the variable", () => {
  expect(
    childEnvironment(
      { ORKESTRATOR_PORTABLE_WORKER: "0", PATH: "/test/bin" },
      { ORKESTRATOR_PORTABLE_WORKER: "1", PATH: "/bin" },
    ),
  ).toEqual({ ORKESTRATOR_PORTABLE_WORKER: "0", PATH: "/test/bin" });
});

test("a backend's homes are the test's, while tool installs stay the host's", () => {
  const home = path.join(root, "home");
  const env = isolatedBackendEnvironment(
    home,
    { CODEX_HOME: "/test/codex" },
    {
      HOME: "/home/user",
      CLAUDE_CONFIG_DIR: "/home/user/account",
      GH_CONFIG_DIR: "/home/user/gh",
      XDG_CONFIG_HOME: "/home/user/config",
      XDG_RUNTIME_DIR: "/dev/shm/worker",
      ORKESTRATOR_PORTABLE_WORKER: "1",
    },
  );
  expect(env).not.toHaveProperty("XDG_RUNTIME_DIR");
  expect(env).not.toHaveProperty("ORKESTRATOR_PORTABLE_WORKER");
  expect(env.CODEX_HOME).toBe("/test/codex");
  const hostPaths = Object.entries(env).filter(([, value]) => value?.startsWith("/home/user"));
  expect(Object.fromEntries(hostPaths)).toEqual({
    XDG_CACHE_HOME: "/home/user/.cache",
    BUN_INSTALL: "/home/user/.bun",
    MISE_CONFIG_DIR: "/home/user/config/mise",
    MISE_DATA_DIR: "/home/user/.local/share/mise",
    MISE_STATE_DIR: "/home/user/.local/state/mise",
  });
  // An empty startup file, so a login zsh has no first-run questions to ask.
  expect(env.ZDOTDIR).toBe(home);
  expect(readdirSync(home)).toEqual([".zshrc"]);
});
