import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";

// Bun fixes a hook's budget when the hook is registered, so the isolation
// modules' cleanup `afterAll` hooks get the suite's 60 s floor only when
// `default-test-timeout` is imported before them; imported after, they kept
// Bun's 5 s default and timed out on a slow disk (flaky case 10010).
const ISOLATION_MODULES = ["./isolate-git-config", "./isolate-worktree-dir", "./isolate-tmpdir"];

describe.each(["setup.ts", "setup-node.ts"])("tests/%s", (file) => {
  test("sets the default budget before any isolation module registers a hook", () => {
    const source = readFileSync(path.join(import.meta.dir, "..", file), "utf8");
    const position = (module: string) => source.indexOf(`import "${module}";`);
    const floor = position("./default-test-timeout");
    expect(floor).toBeGreaterThanOrEqual(0);
    for (const module of ISOLATION_MODULES) {
      expect(position(module)).toBeGreaterThan(floor);
    }
  });
});
