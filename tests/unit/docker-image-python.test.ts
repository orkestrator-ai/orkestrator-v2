import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const repoRoot = join(import.meta.dir, "..", "..");

describe("python3 in the default container image", () => {
  let stubDir: string | undefined;
  afterEach(() => {
    if (stubDir) rmSync(stubDir, { recursive: true, force: true });
    stubDir = undefined;
  });

  test("ships in the image's one tool layer, standard library only", () => {
    const dockerfile = readFileSync(join(repoRoot, "docker/Dockerfile"), "utf8");
    const installs = [...dockerfile.matchAll(/apt-get install -y ([^&]*)&&/g)];
    expect(installs).toHaveLength(1);
    const words = installs[0]![1]!.split(/[\s\\]+/).filter(Boolean);
    expect(words).toContain("--no-install-recommends");
    expect(words.filter((word) => word.includes("python"))).toEqual(["python3"]);
  });

  /**
   * Runs the real smoke against a stand-in `docker` whose container is healthy.
   * A call whose arguments contain `failOn` exits 1. Every program piped into
   * the container is saved, so the heredoc wiring can be checked as well.
   */
  function runSmoke(failOn: string) {
    stubDir = mkdtempSync(join(tmpdir(), "image-python-"));
    const docker = join(stubDir, "docker");
    writeFileSync(
      docker,
      `#!/bin/bash
case "$*" in
  *"python3 -I -"*) cat >"$STUB_DIR/stdlib.py" ;;
  *"--entrypoint bash"*) cat >"$STUB_DIR/mise.sh" ;;
  *"python3 --version"*) echo "Python 3.13.5" ;;
esac
case "$*" in *"$STUB_FAIL_ON"*) exit 1 ;; esac
exit 0
`,
    );
    chmodSync(docker, 0o755);
    const result = Bun.spawnSync(
      ["bash", join(repoRoot, "docker/tests/final-image-smoke.sh"), "stub-image"],
      {
        env: {
          ...process.env,
          PATH: `${stubDir}:${process.env.PATH}`,
          STUB_DIR: stubDir,
          STUB_FAIL_ON: failOn,
        },
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    return {
      stdout: result.stdout.toString(),
      stderr: result.stderr.toString(),
      exitCode: result.exitCode,
      piped: (name: string) => readFileSync(join(stubDir!, name), "utf8"),
    };
  }

  test.each([
    ["command -v python3", "the image is missing python3"],
    ["python3 --version", "python3 is not runnable"],
    ["python3 -I -", "python3's standard library does not work for node"],
    ["orkestrator-apt-install python3", "the aptPackages installer refused the installed python3"],
    ["--entrypoint bash", "a project's mise Python does not come before the image's python3"],
  ])("the final image smoke stops and says why when `%s` fails", (failOn, message) => {
    const result = runSmoke(failOn);
    expect(result.stdout).toBe("ok   entrypoint ready (node)\n");
    expect(result.stderr).toBe(`FAIL: ${message}\n`);
    expect(result.exitCode).toBe(1);
  });

  test("the final image smoke pipes whole programs in and reports the version", () => {
    // Stops at the manifest, the first check after the Python ones.
    const result = runSmoke("image-manifest.json");
    expect(result.stdout).toBe(
      "ok   entrypoint ready (node)\nok   python3 (3.13.5, standard library, node)\n",
    );
    expect(result.stderr).toStartWith("FAIL: no image manifest");

    const stdlib = result.piped("stdlib.py");
    expect(stdlib).toStartWith("import io, json, sqlite3, ssl, subprocess, sys, zipfile\n");
    expect(stdlib).toEndWith('assert child.stdout == "child\\n"\n');
    // Quoted heredoc: the host shell must not expand the container's variables.
    const mise = result.piped("mise.sh");
    expect(mise).toStartWith("set -euo pipefail\ninstall=$(mktemp -d)\n");
    expect(mise).toEndWith('test "$(python3 --version)" = "Python 3.0.0-project"\n');
    const syntax = Bun.spawnSync(["bash", "-n"], { stdin: Buffer.from(mise), stderr: "pipe" });
    expect(syntax.stderr.toString()).toBe("");
    expect(syntax.exitCode).toBe(0);
  });
});
