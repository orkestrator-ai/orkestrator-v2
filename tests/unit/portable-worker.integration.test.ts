import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";
import { cleanup, limit, workerChecks } from "./portable-worker/checks";

const root = path.resolve(import.meta.dir, "../..");
const checkWorker = workerChecks();

// Exercise curl | sh with a controlling terminal of its own making. The fixture
// owns PATH, HOME and every Docker response. The PTYs and shell processes put
// this in the slow tier. The parts of check.sh are spread over this file and its
// four neighbours, portable-worker-*.integration.test.ts, so that they run side
// by side and each file ends well before a rerun of it alone is stopped.
test.each([
  "setup",
  "setup-relaxed",
  "setup-options",
  "updates",
  "update-channels",
  "rollbacks",
  "failures",
])(
  "ork-worker works against a fake engine: %s",
  (part) => checkWorker(part, "sh"),
  limit + cleanup,
);

// The repository has no shell lint task, so check these files here. ShellCheck
// cannot follow into a quoted here-document, so the launcher is checked on its own.
// CI's runner images have ShellCheck, so there a missing one fails instead of
// skipping unnoticed.
const shellcheck = Bun.which("shellcheck");
test.skipIf(!shellcheck && !process.env.CI)(
  "ShellCheck accepts the installer, launcher, fixture and helper scripts",
  async () => {
    expect(shellcheck, "ShellCheck is not installed").not.toBeNull();
    const installerFile = "apps/web-public/public/worker.sh";
    const files = [
      installerFile,
      "scripts/worker-release-tags.sh",
      "docker/portable/worker-helper",
      "docker/portable/helper-live.sh",
      "tests/unit/portable-worker/check.sh",
      "tests/unit/portable-worker/update-helpers.sh",
      "tests/unit/portable-worker/setup-checks.sh",
      "tests/unit/portable-worker/setup-relaxed-checks.sh",
      "tests/unit/portable-worker/setup-option-checks.sh",
      "tests/unit/portable-worker/update-checks.sh",
      "tests/unit/portable-worker/update-channel-checks.sh",
      "tests/unit/portable-worker/rollback-checks.sh",
      "tests/unit/portable-worker/failure-checks.sh",
      "tests/unit/portable-worker/interruption-checks.sh",
      "tests/unit/portable-worker/helper-checks.sh",
      "tests/unit/portable-worker/helper-request-checks.sh",
      "tests/unit/portable-worker/helper-failure-checks.sh",
      "tests/unit/portable-worker/helper-recovery-checks.sh",
      "tests/unit/portable-worker/helper-release-checks.sh",
      "tests/unit/portable-worker/helper-interruption-checks.sh",
      "tests/unit/portable-worker/docker",
      "tests/unit/portable-worker/stop-group",
      "tests/unit/portable-worker/in-container.sh",
    ];
    // One process per file, side by side. Findings read "file:line:column: ...",
    // and -x follows check.sh into the files that it sources.
    const check = async (args: string[], input?: string) => {
      const child = Bun.spawn([shellcheck!, "-f", "gcc", ...args], {
        cwd: root,
        stdin: input === undefined ? "ignore" : new TextEncoder().encode(input),
        stdout: "pipe",
        stderr: "pipe",
      });
      const [stdout, stderr, exitCode] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ]);
      // A failure without a finding, such as an unreadable file, counts too.
      return exitCode === 0 ? "" : stdout + stderr || `${args.join(" ")}: exit code ${exitCode}\n`;
    };

    const installer = readFileSync(path.join(root, installerFile), "utf8");
    const start = installer.indexOf("<<'WORKER'\n") + "<<'WORKER'\n".length;
    const end = installer.indexOf("\nWORKER\n");
    expect(start).toBeGreaterThan(20);
    expect(end).toBeGreaterThan(start);
    const linesBefore = installer.slice(0, start).split("\n").length - 1;
    const launcher = check(["-s", "sh", "-"], installer.slice(start, end + 1)).then((findings) =>
      findings.replace(
        /^-:(\d+):/gm,
        (_, line: string) => `${installerFile}:${Number(line) + linesBefore}:`,
      ),
    );
    const findings = await Promise.all([launcher, ...files.map((file) => check(["-x", file]))]);
    expect(findings.join("")).toBe("");
  },
  // It takes 11 seconds of CPU time, which on a busy core is more than a minute.
  limit + cleanup,
);
