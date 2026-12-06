/**
 * Efficiency D-7 (maintainer sign-off 2026-12-06): the container entrypoint
 * flushes only the Claude config it just wrote, not every filesystem.
 */
import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const entrypoint = readFileSync(path.join(import.meta.dir, "../../docker/entrypoint.sh"), "utf8");
const flushLine = entrypoint.split("\n").find((line) => /^sync\b/.test(line));

describe("entrypoint config flush", () => {
  test("no bare `sync`: the one flush names $HOME/.claude.json", () => {
    expect(entrypoint.split("\n").filter((line) => /^\s*sync\s*$/.test(line))).toEqual([]);
    expect(flushLine).toBe(
      'sync -- "$HOME/.claude.json" || echo "Warning: could not flush $HOME/.claude.json" >&2',
    );
    // It follows both branches that write the file.
    const flushAt = entrypoint.indexOf(flushLine!);
    expect(entrypoint.lastIndexOf('cat > "$HOME/.claude.json"', flushAt)).toBeGreaterThan(-1);
  });

  test("flushes the file under `set -e`, and a failed flush warns without ending the boot", () => {
    const home = mkdtempSync(path.join(tmpdir(), "entrypoint-sync-"));
    try {
      const run = () =>
        spawnSync("bash", ["-c", `set -e\n${flushLine}\necho booted`], {
          env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: home },
          encoding: "utf8",
        });
      const missing = run();
      expect(missing.status).toBe(0);
      expect(missing.stdout).toBe("booted\n");
      expect(missing.stderr).toContain(`Warning: could not flush ${home}/.claude.json`);

      writeFileSync(path.join(home, ".claude.json"), "{}\n");
      const present = run();
      expect(present.status).toBe(0);
      expect(present.stdout).toBe("booted\n");
      expect(present.stderr).toBe("");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});
