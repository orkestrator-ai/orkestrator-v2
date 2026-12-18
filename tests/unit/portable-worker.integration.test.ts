import { expect, test } from "bun:test";
import path from "node:path";

// Exercise curl | sh with a controlling terminal. The fixture owns PATH, HOME
// and every Docker response. The PTYs and shell processes put this in the slow tier.
test("the portable worker installer and saved command work against a fake engine", () => {
  const result = Bun.spawnSync(["sh", "tests/unit/portable-worker/check.sh"], {
    cwd: path.resolve(import.meta.dir, "../.."),
    env: { PATH: process.env.PATH ?? "" },
    stdout: "pipe",
    stderr: "pipe",
  });
  expect(result.exitCode, result.stdout.toString() + result.stderr.toString()).toBe(0);
}, 60_000);
