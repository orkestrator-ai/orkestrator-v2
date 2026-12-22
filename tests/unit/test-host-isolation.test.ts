import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { getWorktreeBaseDir } from "../../apps/backend/src/core/worktrees/index.js";
import { APP_SLUG } from "../../apps/backend/src/core/constants";

const ROOT = path.join(import.meta.dir, "../..");

function isInside(child: string, parent: string): boolean {
  const relative = path.relative(parent, child);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

// A test that forgets `worktreeDir` must still land in a temporary directory:
// an earlier one left real worktrees in the user's workspaces root.
describe("test preload host isolation", () => {
  test("keeps the worktree fallback out of the user's real workspaces root", () => {
    const fallback = getWorktreeBaseDir();

    expect(isInside(fallback, path.join(os.homedir(), APP_SLUG))).toBe(false);
    expect(path.basename(fallback)).toMatch(
      new RegExp(`^orkestrator-test-worktrees-${process.pid}-`),
    );
    expect(getWorktreeBaseDir({})).toBe(fallback);
  });

  test("names the Git config directory after this process", () => {
    expect(path.basename(path.dirname(process.env.GIT_CONFIG_GLOBAL ?? ""))).toMatch(
      new RegExp(`^orkestrator-test-git-config-${process.pid}-`),
    );
  });

  test("drops Git configuration the shell carries in its environment", () => {
    const directory = mkdtempSync(path.join(os.tmpdir(), "ork-inherited-git-config-"));
    try {
      // The preload runs before a test file, so an inherited entry needs its own run.
      const child = path.join(directory, "child.test.ts");
      writeFileSync(
        child,
        `import { expect, test } from "bun:test";
test("inherited entry", () => {
  const { exitCode } = Bun.spawnSync(["git", "config", "--get", "user.name"], { env: process.env });
  expect(exitCode).toBe(1);
});
`,
      );
      const { exitCode, stderr } = Bun.spawnSync(
        [process.execPath, "test", "--preload", path.join(ROOT, "tests/setup-node.ts"), child],
        {
          cwd: directory,
          env: {
            ...process.env,
            GIT_CONFIG_COUNT: "1",
            GIT_CONFIG_KEY_0: "user.name",
            GIT_CONFIG_VALUE_0: "host",
          },
        },
      );
      expect(stderr.toString()).toContain("1 pass");
      expect(exitCode).toBe(0);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  test("keeps Git from starting a daemon or detached maintenance in fixtures", () => {
    const setting = (key: string) =>
      Bun.spawnSync(["git", "config", "--global", "--get", key], { env: process.env })
        .stdout.toString()
        .trim();
    expect(setting("core.fsmonitor")).toBe("false");
    expect(setting("maintenance.auto")).toBe("false");
    expect(setting("gc.auto")).toBe("0");
  });
});
