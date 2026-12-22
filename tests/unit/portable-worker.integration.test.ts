import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";

const root = path.resolve(import.meta.dir, "../..");

// Exercise curl | sh with a controlling terminal of its own making. The fixture
// owns PATH, HOME and every Docker response. The PTYs and shell processes put
// this in the slow tier.
const limit = 60_000;
// After its limit, check.sh gets this long to stop what it started. Helpers
// that outlive it would slow every later test.
const cleanup = 30_000;
async function checkWorker(part: string, shell: string, ...options: string[]) {
  const child = Bun.spawn([shell, ...options, "tests/unit/portable-worker/check.sh", part, shell], {
    cwd: root,
    env: { PATH: process.env.PATH ?? "" },
    // CI has no terminal. One that this test happens to be started from
    // would give dash the job control that it does not have there.
    detached: true,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    timeout: limit,
    killSignal: "SIGTERM",
  });
  const [stdout, stderr] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  const exitCode = await child.exited;
  expect(exitCode, stdout + stderr).toBe(0);
}

test.each(["setup", "updates", "failures"])(
  "ork-worker works against a fake engine: %s",
  (part) => checkWorker(part, "sh"),
  limit + cleanup,
);

// These kill processes, which is where shells differ. sh is dash on Debian,
// Ubuntu and in the worker image, and bash on macOS and Arch, so run both on
// every host. CI has both: there a missing one fails instead of skipping.
const interrupting = [
  "interruptions-before",
  "interruptions-after",
  "helper",
  "helper-releases",
  "helper-interruptions-before-restart",
  "helper-interruptions-before-host",
  "helper-interruptions-after-restart",
  "helper-interruptions-after-host",
];
for (const [shell, ...options] of [["dash"], ["bash", "--posix"]] as const) {
  test.skipIf(!Bun.which(shell) && !process.env.CI).each(interrupting)(
    `ork-worker works against a fake engine under ${shell}: %s`,
    (part) => checkWorker(part, shell, ...options),
    limit + cleanup,
  );
}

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
      "tests/unit/portable-worker/update-checks.sh",
      "tests/unit/portable-worker/failure-checks.sh",
      "tests/unit/portable-worker/interruption-checks.sh",
      "tests/unit/portable-worker/helper-checks.sh",
      "tests/unit/portable-worker/helper-release-checks.sh",
      "tests/unit/portable-worker/helper-interruption-checks.sh",
      "tests/unit/portable-worker/docker",
      "tests/unit/portable-worker/stop-group",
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
);
