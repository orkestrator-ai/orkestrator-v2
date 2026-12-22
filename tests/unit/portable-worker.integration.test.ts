import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";

const root = path.resolve(import.meta.dir, "../..");

// Exercise curl | sh with a controlling terminal. The fixture owns PATH, HOME
// and every Docker response. The PTYs and shell processes put this in the slow tier.
test.each([
  "setup",
  "updates",
  "failures",
  "interruptions",
  "helper",
  "helper-releases",
  "helper-interruptions",
])(
  "ork-worker works against a fake engine: %s",
  (part) => {
    const result = Bun.spawnSync(["sh", "tests/unit/portable-worker/check.sh", part], {
      cwd: root,
      env: { PATH: process.env.PATH ?? "" },
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(result.exitCode, result.stdout.toString() + result.stderr.toString()).toBe(0);
  },
  60_000,
);

// The repository has no shell lint task, so check these files here. ShellCheck
// cannot follow into a quoted here-document, so the launcher is checked on its own.
// CI's runner images have ShellCheck, so there a missing one fails instead of
// skipping unnoticed.
const shellcheck = Bun.which("shellcheck");
test.skipIf(!shellcheck && !process.env.CI)(
  "ShellCheck accepts the installer, launcher, fixture and helper scripts",
  () => {
    expect(shellcheck, "ShellCheck is not installed").not.toBeNull();
    const files = [
      "apps/web-public/public/worker.sh",
      "scripts/worker-release-tags.sh",
      "docker/portable/worker-helper",
      "docker/portable/helper-live.sh",
      "tests/unit/portable-worker/check.sh",
      "tests/unit/portable-worker/update-helpers.sh",
      "tests/unit/portable-worker/update-checks.sh",
      "tests/unit/portable-worker/failure-checks.sh",
      "tests/unit/portable-worker/interruption-checks.sh",
      "tests/unit/portable-worker/helper-checks.sh",
      "tests/unit/portable-worker/helper-release-checks.sh",
      "tests/unit/portable-worker/helper-interruption-checks.sh",
      "tests/unit/portable-worker/docker",
    ];
    const whole = Bun.spawnSync([shellcheck!, ...files], {
      cwd: root,
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(whole.exitCode, whole.stdout.toString() + whole.stderr.toString()).toBe(0);

    const installer = readFileSync(path.join(root, files[0]!), "utf8");
    const start = installer.indexOf("<<'WORKER'\n") + "<<'WORKER'\n".length;
    const end = installer.indexOf("\nWORKER\n");
    expect(start).toBeGreaterThan(20);
    expect(end).toBeGreaterThan(start);
    const launcher = Bun.spawnSync([shellcheck!, "-s", "sh", "-"], {
      cwd: root,
      stdin: new TextEncoder().encode(installer.slice(start, end + 1)),
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(launcher.exitCode, launcher.stdout.toString() + launcher.stderr.toString()).toBe(0);
  },
);
