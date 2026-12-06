/**
 * Efficiency D-7 (maintainer sign-off 2026-12-06): flush the Claude config
 * and its parent directory, with a warning on failure.
 */
import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const entrypoint = readFileSync(path.join(import.meta.dir, "../../docker/entrypoint.sh"), "utf8");
const configBlock = entrypoint.slice(
  entrypoint.indexOf("CLAUDE_JSON_ALLOWED_KEYS="),
  entrypoint.indexOf('log_progress "Claude Code configuration ready"'),
);

describe("entrypoint config flush", () => {
  test("scopes sync to the config file followed by its parent", () => {
    expect(entrypoint.split("\n").filter((line) => /^\s*sync\s*$/.test(line))).toEqual([]);
    expect(configBlock.split("\n").filter((line) => /^sync\b/.test(line))).toEqual([
      'sync -- "$HOME/.claude.json" "$HOME" || echo "Warning: could not flush $HOME/.claude.json and its directory" >&2',
    ]);
  });

  test.each(["create", "replace", "warn"])("flushes the Claude config after %s", (mode) => {
    const root = mkdtempSync(path.join(tmpdir(), "entrypoint-sync-"));
    try {
      const home = path.join(root, "home");
      const bin = path.join(root, "bin");
      const config = path.join(home, ".claude.json");
      mkdirSync(home);
      mkdirSync(bin);
      const staged = path.join(root, "staged");
      mkdirSync(staged);
      if (mode === "replace") {
        writeFileSync(config, '{"old":true}\n');
        writeFileSync(path.join(staged, "claude-config.json"), '{"oauthAccount":"fixture"}\n');
      }
      // Supply the filtered output for the rename branch without requiring jq.
      writeFileSync(path.join(bin, "jq"), '#!/bin/bash\n[ "$1" = empty ] || cat "${@: -1}"\n', {
        mode: 0o700,
      });
      // Exercise the shell contract independently of the host's sync utility.
      writeFileSync(
        path.join(bin, "sync"),
        '#!/bin/bash\nprintf "%s\\n" "$@" > "$HOME/sync-args"\ncat "$2" > "$HOME/synced-config"\nexit "$SYNC_STATUS"\n',
        { mode: 0o700 },
      );
      const result = spawnSync("bash", ["-c", `set -e\n${configBlock}\necho booted`], {
        env: {
          PATH: `${bin}:/usr/bin:/bin`,
          HOME: home,
          STAGED_INPUT_RELAY_DIR: staged,
          SYNC_STATUS: mode === "warn" ? "1" : "0",
        },
        encoding: "utf8",
      });
      expect(result.status).toBe(0);
      expect(result.stdout).toEndWith("booted\n");
      expect(readFileSync(path.join(home, "sync-args"), "utf8")).toBe(`--\n${config}\n${home}\n`);
      const synced = readFileSync(path.join(home, "synced-config"), "utf8");
      expect(synced).toBe(readFileSync(config, "utf8"));
      expect(JSON.parse(synced)).toMatchObject(
        mode === "replace" ? { oauthAccount: "fixture" } : { hasCompletedOnboarding: true },
      );
      expect(result.stderr).toBe(
        mode === "warn" ? `Warning: could not flush ${config} and its directory\n` : "",
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
