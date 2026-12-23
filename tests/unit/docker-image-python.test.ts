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

  test("the final image smoke fails on an image without python3 and names it", () => {
    // A stand-in `docker` whose container is healthy but has no python3.
    stubDir = mkdtempSync(join(tmpdir(), "image-python-"));
    const docker = join(stubDir, "docker");
    writeFileSync(
      docker,
      '#!/bin/bash\ncase "$*" in *"command -v python3"*) exit 1 ;; esac\nexit 0\n',
    );
    chmodSync(docker, 0o755);

    const result = Bun.spawnSync(
      ["bash", join(repoRoot, "docker/tests/final-image-smoke.sh"), "stub-image"],
      {
        env: { ...process.env, PATH: `${stubDir}:${process.env.PATH}` },
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
      },
    );

    expect(result.stdout.toString()).toBe("ok   entrypoint ready (node)\n");
    expect(result.stderr.toString()).toBe("FAIL: the image is missing python3\n");
    expect(result.exitCode).toBe(1);
  });
});
