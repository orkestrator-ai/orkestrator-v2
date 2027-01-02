import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import path from "node:path";
import {
  cleanup,
  collector,
  limit,
  missing,
  shells,
  silence,
  workerChecks,
} from "./portable-worker/checks";
import { startCheck } from "./portable-worker/run-check";

const root = path.resolve(import.meta.dir, "../..");

// What the other portable worker tests rely on: a check that is stopped, or whose
// test process is gone, leaves nothing running that would slow later tests.
for (const shell of shells) {
  // These parts have one helper that cannot be stopped before a real one, and
  // then wait for a command that does not return.
  const hangs = ["hang", "hang-background", "hang-stubborn"];
  test.skipIf(missing(shell)).each(hangs)(
    `a check that hangs under ${shell[0]} stops its helpers at the limit and fails: %s`,
    (part) =>
      withCheck(part, shell, async (child, stop) => {
        const stderr = new Response(child.stderr).text();
        const { check, helper, fixture, rest } = await hanging(child.stdout);
        expect(check).toBe(String(child.pid));
        // What the limits of runCheck do in every other check, without their wait.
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
    silence + cleanup,
  );

  // Its shell cannot clean up then. What it waits for ignores the signal, so
  // that the shell is still there when it is killed after the limit.
  test.skipIf(missing(shell)).each(["before", "after"])(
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
    silence + cleanup,
  );

  test.skipIf(missing(shell))(
    `a check under ${shell[0]} is stopped once it is silent, not while it makes progress`,
    async () => {
      // The time of this file is up from the start, which only counts after a
      // check was stopped.
      const checkWorker = workerChecks({ quiet: 3_000, file: 0 });
      // Its start and its steps both take longer than it may be silent.
      await checkWorker("slow", ...shell);
      await expect(checkWorker("hang", ...shell)).rejects.toThrow("FAILED: stopped by a signal");
      await expect(checkWorker("slow", ...shell)).rejects.toThrow("slow did not run");
    },
    limit + cleanup,
  );

  test.skipIf(missing(shell))(
    `a check under ${shell[0]} waits for a helper that makes progress, and ends with the step that failed`,
    async () => {
      // Bun shows only the two exit codes after what a failed check wrote.
      const failure = async (part: string, quiet?: number) => {
        const error: unknown = await workerChecks({ quiet })(part, ...shell).catch(
          (reason: unknown) => reason,
        );
        return String(error).split("\n\nExpected: ")[0]!;
      };
      // Shorter than the 16 seconds of slow progress in "stuck" and "beside", and
      // longer than the five after which a wait that gets on says so.
      const quiet = 12_000;
      const [stuck, broken, brokenHost, brokenBeside, stalledBeside] = await Promise.all([
        failure("stuck", quiet),
        failure("broken"),
        failure("broken-host"),
        failure("beside-broken"),
        failure("beside-stalled", 3_000),
        workerChecks({ quiet })("beside", ...shell),
      ]);
      expect(stuck).toContain("ok - waited for slow progress");
      expect(stuck).toMatch(/\(\d+ repeated lines\)/);
      expect(stuck.split("exec abcdef worker-helper 20").length).toBe(2);
      expect(stuck).toEndWith(
        `stuck under ${shell[0]}, after "ok - waited for slow progress": FAILED: waited for: [ -f never ]`,
      );
      expect(broken).toContain("what it wrote");
      expect(broken).toEndWith(
        `broken under ${shell[0]}, after "- a command that fails": FAILED: a command exited 1, after: echo what it wrote`,
      );
      // The line of a wait in between does not hide which worker it was.
      expect(brokenHost).toContain("... a wait in between");
      expect(brokenHost).toEndWith(
        `broken-host under ${shell[0]}, after "- a worker on 2.43.0-beta, number 1": FAILED: ork-worker update exited 3`,
      );
      // A run beside check.sh shows its own output and calls, and names its round.
      expect(brokenBeside).toContain("--- output\nwhat it wrote\n--- calls\nwhat it called\n");
      expect(brokenBeside).toEndWith(
        `beside-broken under ${shell[0]}, after "- a run beside this script": FAILED: a command exited 1 before call 2, after: echo what it wrote (in breaks)`,
      );
      // One that hangs outside of a wait is still stopped.
      expect(stalledBeside).toContain("FAILED: stopped by a signal");
    },
    limit + cleanup,
  );

  test.skipIf(missing(shell)).each(hangs)(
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
    silence + cleanup,
  );
}

for (const shell of shells) {
  test.skipIf(missing(shell))(
    `a check under ${shell[0]} that prints without end and does not stop is killed, and says so`,
    async () => {
      // Counted from its first line. Stopped before that, it would still end by itself.
      const checkWorker = workerChecks({ talking: 1_000, grace: 1_000 });
      const error: unknown = await checkWorker("endless", ...shell).catch(
        (reason: unknown) => reason,
      );
      expect(String(error)).toContain("(it did not end when it was stopped, and was killed)");
      expect(String(error).length).toBeLessThan(5_000_000);
    },
    silence + cleanup,
  );
}

test("of an output without end, the start and the end are kept", () => {
  const short = collector(10);
  for (const text of ["12345", "67890abc", "defghij"]) short.add(text);
  expect(short.text()).toBe("1234567890abcdefghij");
  const long = collector(10);
  long.add("the start, ");
  for (let n = 0; n < 1_000; n += 1) long.add("and more, ");
  long.add("the end");
  expect(long.text()).toMatch(/^the start,\n\.\.\. \d+ characters left out\n.*the end$/);
  expect(long.text().length).toBeLessThan(80);
});

// A round that is left out, or an assertion that lets everything pass, looks like
// success in the interruption checks.
for (const shell of shells) {
  test.skipIf(missing(shell))(
    `the checks after a kill under ${shell[0]} refuse missed calls, missing outcomes and padded IDs`,
    () => workerChecks()("assertions", ...shell),
    limit + cleanup,
  );
}

// Only bash runs the EXIT trap of its parent in a subshell that a signal hits early,
// but check.sh tells a subshell from its owner in the same way under every shell.
for (const shell of shells) {
  test.skipIf(missing(shell))(
    `a subshell under ${shell[0]} that runs the EXIT trap of check.sh leaves everything as it is`,
    () => workerChecks()("inherited", ...shell),
    limit + cleanup,
  );

  test.skipIf(missing(shell))(
    `a check under ${shell[0]} that cannot tell a subshell from its owner fails and says so`,
    () =>
      withCheck("unknown", shell, async (child) => {
        const stderr = new Response(child.stderr).text();
        const output = (await new Response(child.stdout).text()) + (await stderr);
        // Everything before went well, so only the clean-up can fail it.
        expect(await child.exited, output).toBe(1);
        const [, helper, fixture] =
          /^ok - a subshell left helper (\d+) in (.+)$/m.exec(output) ?? [];
        expect(helper, output).toBeDefined();
        expect(fixture, output).toBeDefined();
        const refusal = (status: number) =>
          `FAILED: no clean-up of ${fixture} after exit status ${status}: cannot tell a subshell from its owner\n`;
        expect(output).toContain(refusal(3));
        expect(output).toContain(refusal(0));
        // The watcher does it instead, once this shell is gone. It cannot ask for its
        // own PID either, and must not kill itself before it is done.
        await gone(String(child.pid));
        expect(await living(helper!)).toEqual([]);
        expect(existsSync(fixture!)).toBe(false);
      }),
    silence + cleanup,
  );
}

/** Runs `use` on a check that is stopped by `stop`, by a time limit, and also when `use` fails. */
async function withCheck(
  part: string,
  shell: readonly string[],
  use: (child: ReturnType<typeof startCheck>, stop: () => void) => Promise<void>,
) {
  const stop = new AbortController();
  const child = startCheck(
    part,
    shell,
    AbortSignal.any([stop.signal, AbortSignal.timeout(silence)]),
  );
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
