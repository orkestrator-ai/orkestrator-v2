import { expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { startCheck } from "./portable-worker/run-check";

const root = path.resolve(import.meta.dir, "../..");

// Exercise curl | sh with a controlling terminal of its own making. The fixture
// owns PATH, HOME and every Docker response. The PTYs and shell processes put
// this in the slow tier.
const limit = 60_000;
// After its limit, check.sh gets this long to stop what it started. Helpers
// that outlive it would slow every later test.
const cleanup = 30_000;
async function runCheck(part: string, shell: readonly string[], stop: AbortSignal) {
  const child = startCheck(part, shell, stop);
  const [stdout, stderr] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  return { exitCode: await child.exited, output: stdout + stderr };
}
async function checkWorker(part: string, ...shell: string[]) {
  const { exitCode, output } = await runCheck(part, shell, AbortSignal.timeout(limit));
  expect(exitCode, output).toBe(0);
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
  "helper-recovery",
  "helper-releases",
  "helper-interruptions-before-restart",
  "helper-interruptions-before-host",
  "helper-interruptions-after-restart",
  "helper-interruptions-after-host",
];
for (const shell of [["dash"], ["bash", "--posix"]]) {
  const missing = !Bun.which(shell[0]!) && !process.env.CI;
  test.skipIf(missing).each(interrupting)(
    `ork-worker works against a fake engine under ${shell[0]}: %s`,
    (part) => checkWorker(part, ...shell),
    limit + cleanup,
  );

  // These parts have one helper that cannot be stopped before a real one, and
  // then wait for a command that does not return.
  const hangs = ["hang", "hang-background", "hang-stubborn"];
  test.skipIf(missing).each(hangs)(
    `a check that hangs under ${shell[0]} stops its helpers at the limit and fails: %s`,
    (part) =>
      withCheck(part, shell, async (child, stop) => {
        const stderr = new Response(child.stderr).text();
        const { check, helper, fixture, rest } = await hanging(child.stdout);
        expect(check).toBe(String(child.pid));
        // What AbortSignal.timeout does in every other check, without its wait.
        const stopped = performance.now();
        stop();
        const output = (await rest) + (await stderr);
        expect(await child.exited, output).toBe(1);
        expect(performance.now() - stopped).toBeLessThan(cleanup);
        expect(output).toContain("FAILED: stopped by a signal");
        expect(output).toContain("FAILED: '0' names no process group");
        expect(await living(helper)).toEqual([]);
        expect(await living(check)).toEqual([]);
        expect(existsSync(fixture)).toBe(false);
      }),
    limit + cleanup,
  );

  // Its shell cannot clean up then. What it waits for ignores the signal, so
  // that the shell is still there when it is killed after the limit.
  test.skipIf(missing).each(["before", "after"])(
    `a check under ${shell[0]} leaves nothing running when it is killed itself %s the limit`,
    (when) =>
      withCheck("hang-stubborn", shell, async (child, stop) => {
        const { check, helper, fixture } = await hanging(child.stdout);
        expect(check).toBe(String(child.pid));
        if (when === "after") {
          stop();
          // Until the signal is being repeated.
          await Bun.sleep(500);
        }
        expect(await living(check)).not.toEqual([]);
        child.kill("SIGKILL");
        await child.exited;
        expect(child.signalCode).toBe("SIGKILL");
        await gone(check);
        expect(await living(helper)).toEqual([]);
        expect(existsSync(fixture)).toBe(false);
      }),
    limit + cleanup,
  );

  test.skipIf(missing).each(hangs)(
    `a check under ${shell[0]} stops with its helpers when the test process is killed: %s`,
    async (part) => {
      const owner = Bun.spawn(
        [process.execPath, "tests/unit/portable-worker/run-check.ts", part, ...shell],
        { cwd: root, stdin: "ignore", stdout: "pipe", stderr: "ignore" },
      );
      try {
        const { check, helper, fixture } = await hanging(owner.stdout);
        expect(await living(helper)).not.toEqual([]);
        expect(await living(check)).not.toEqual([]);
        owner.kill("SIGKILL");
        await owner.exited;
        // check.sh goes last, once it has stopped every helper and removed the fixture.
        await gone(check);
        expect(existsSync(fixture)).toBe(false);
        expect(await living(helper)).toEqual([]);
      } finally {
        owner.kill("SIGKILL");
      }
    },
    limit + cleanup,
  );
}

/** Runs `use` on a check that is stopped by `stop`, by its limit, and also when `use` fails. */
async function withCheck(
  part: string,
  shell: readonly string[],
  use: (child: ReturnType<typeof startCheck>, stop: () => void) => Promise<void>,
) {
  const stop = new AbortController();
  const child = startCheck(part, shell, AbortSignal.any([stop.signal, AbortSignal.timeout(limit)]));
  try {
    await use(child, () => stop.abort());
  } finally {
    stop.abort();
    await child.exited;
  }
}

/** Waits until nothing in a check's process group is left, for as long as its clean-up may take. */
async function gone(check: string) {
  const end = performance.now() + cleanup;
  while ((await living(check)).length > 0 && performance.now() < end) await Bun.sleep(50);
  expect(await living(check)).toEqual([]);
}

/** Waits until one of the parts "hang" hangs, and reads what it says that it started. */
async function hanging(stdout: ReadableStream<Uint8Array>) {
  const reader = stdout.getReader();
  const decoder = new TextDecoder();
  const rest = async (read: string) => {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return read;
      read += decoder.decode(value, { stream: true });
    }
  };
  let text = "";
  for (;;) {
    const { done, value } = await reader.read();
    text += decoder.decode(value, { stream: true });
    const [, check, helper, fixture] =
      /^hangs as (\d+) with helper (\d+) in (.+)\n/m.exec(text) ?? [];
    if (check && helper && fixture) return { check, helper, fixture, rest: rest(text) };
    if (done) throw new Error(`check.sh ended before it hung: ${text}`);
  }
}

/** The live processes of a process group, without zombies. */
async function living(group: string) {
  const processes = await new Response(
    Bun.spawn(["ps", "-A", "-o", "pgid=", "-o", "stat=", "-o", "args="]).stdout,
  ).text();
  return processes
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => new RegExp(`^${group}\\s+[^Z\\s]`).test(line));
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
);
