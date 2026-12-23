import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const root = path.resolve(import.meta.dir, "../..");
const runner = path.join(root, "scripts/run-logged.ts");
const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(
    temporaryDirectories.splice(0).map((target) =>
      rm(target, {
        recursive: true,
        force: true,
      }),
    ),
  );
});

async function runLogged(args: string[], env: NodeJS.ProcessEnv = {}) {
  const logDirectory = await mkdtemp(path.join(os.tmpdir(), "ork-run-logged-test-"));
  temporaryDirectories.push(logDirectory);
  const result = Bun.spawnSync({
    cmd: ["bun", runner, ...args],
    cwd: root,
    env: { ...process.env, ...env, ORKESTRATOR_TEST_LOG_DIR: logDirectory },
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    exitCode: result.exitCode,
    stdout: result.stdout.toString("utf8"),
    stderr: result.stderr.toString("utf8"),
    logDirectory,
  };
}

/** A nested run that queues `waitMs` for the host behind another build, then runs `runMs`. */
function queuedRun(waitMs: number, runMs: number): string {
  const admission = path.join(root, "scripts/test-admission.ts");
  const scheduler = path.join(root, "packages/protocol/src/node/host-test-scheduler.ts");
  return `import { mkdtempSync, rmSync } from "node:fs";
    import os from "node:os"; import path from "node:path";
    import { createTestAdmission } from ${JSON.stringify(admission)};
    import { createHostTestScheduler } from ${JSON.stringify(scheduler)};
    const directory = mkdtempSync(path.join(os.tmpdir(), "ork-run-logged-queue-"));
    const env = { ORKESTRATOR_TEST_SCHEDULER_DIR: directory, ORKESTRATOR_TEST_HOST_WORKERS: "2", ORKESTRATOR_TEST_HOST_MEMORY_MIB: "4096" };
    const other = createHostTestScheduler({ directory, workers: 2, memoryMiB: 4096 });
    const build = other.enqueue({ owner: "b".repeat(64), workers: 2, memoryMiB: 1 });
    other.poll(build);
    setTimeout(() => other.release(build), ${waitMs});
    const admission = createTestAdmission(process.cwd(), { ...process.env, ...env, ORKESTRATOR_TEST_PARENT_RESERVATION: "" }, console.log);
    const result = await admission.run({ name: "web", command: "unused", args: [], workers: 2 }, async () => {
      await Bun.sleep(${runMs});
      return { status: 0 };
    });
    admission.close(); other.close(); rmSync(directory, { recursive: true, force: true });
    process.exit(result.status);`;
}

describe("scripts/run-logged.ts", () => {
  test("waiting for another build does not use up the limit of a wrapped run", async () => {
    const result = await runLogged(
      ["--name", "queued tests", "--", process.execPath, "-e", queuedRun(6_000, 100)],
      // Less than the wait, so counting it would stop the run.
      { ORKESTRATOR_TEST_GROUP_TIMEOUT_MS: "5000" },
    );
    expect(result.stderr).toBe("");
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toMatch(/PASS queued tests \(.*s of it waiting for the machine/);
    const summary = JSON.parse(
      await readFile(path.join(result.logDirectory, "summary.json"), "utf8"),
    ) as { groups: Array<{ elapsedMs: number; queuedMs: number }> };
    const [group] = summary.groups;
    expect(group!.queuedMs).toBeGreaterThan(5_000);
    expect(group!.queuedMs).toBeLessThan(group!.elapsedMs);
  }, 30_000);

  test("a test that hangs after its wait is still stopped and reported", async () => {
    const result = await runLogged(
      ["--name", "hung tests", "--", process.execPath, "-e", queuedRun(1_000, 60_000)],
      { ORKESTRATOR_TEST_GROUP_TIMEOUT_MS: "4000" },
    );
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toMatch(/Exceeded the 4000ms group deadline \(not counting \d+ms/);
  }, 30_000);

  test("a run that only ever waits reaches the separate waiting limit", async () => {
    const result = await runLogged(
      ["--name", "stuck in the queue", "--", process.execPath, "-e", queuedRun(60_000, 100)],
      { ORKESTRATOR_TEST_GROUP_WAIT_LIMIT_MS: "2000" },
    );
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("Waited more than 2000ms for the machine");
  }, 30_000);

  test("a live design heartbeat keeps an unchanged wait alive beyond the silence deadline", async () => {
    const heartbeat = path.join(root, "e2e/agent-testing/design-live-heartbeat.ts");
    const result = await runLogged(
      [
        "--name",
        "live design heartbeat",
        "--",
        process.execPath,
        "-e",
        `import { withDesignLiveHeartbeat } from ${JSON.stringify(heartbeat)};
         await withDesignLiveHeartbeat("claude", () => Bun.sleep(4500), (emit, intervalMs) => {
           // Scale eight-plus minutes of unchanged projection/approval state
           // to seconds, retaining the heartbeat-to-watchdog timing ratio.
           const timer = setInterval(emit, intervalMs / 120);
           return () => clearInterval(timer);
         });`,
      ],
      {
        ORKESTRATOR_TEST_NO_PROGRESS_TIMEOUT_MS: "2500",
        ORKESTRATOR_TEST_GROUP_TIMEOUT_MS: "10000",
      },
    );
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("PASS live design heartbeat");
  }, 15_000);

  test("accepts separators and a name, deletes passing output, and writes a summary", async () => {
    const result = await runLogged([
      "--",
      "--name",
      "focused validation",
      "--",
      process.execPath,
      "-e",
      "process.stdout.write('bounded output')",
    ]);

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("PASS focused validation");
    expect(result.stdout).not.toContain("bounded output");
    const entries = await readdir(result.logDirectory);
    expect(entries).toContain("summary.json");
    expect(entries.some((entry) => entry.endsWith(".log"))).toBe(false);
    const summary = JSON.parse(
      await readFile(path.join(result.logDirectory, "summary.json"), "utf8"),
    ) as { succeeded: boolean; groups: Array<{ name: string }> };
    expect(summary.succeeded).toBe(true);
    expect(summary.groups[0]?.name).toBe("focused validation");
  });

  test("prints passing diagnostics on request and still removes the raw log", async () => {
    const result = await runLogged([
      "--name",
      "focused validation",
      "--show-output",
      "--",
      process.execPath,
      "-e",
      "process.stdout.write('bounded output')",
    ]);

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("PASS focused validation");
    expect(result.stdout).toContain("bounded output");
    expect((await readdir(result.logDirectory)).some((entry) => entry.endsWith(".log"))).toBe(
      false,
    );
  });

  test("propagates failure status and retains a compressed artifact", async () => {
    const result = await runLogged([
      "--name",
      "failing validation",
      "--",
      process.execPath,
      "-e",
      "process.stderr.write('intentional failure'); process.exit(7)",
    ]);

    expect(result.exitCode).toBe(7);
    expect(result.stdout).toContain("FAIL failing validation");
    expect(result.stderr).toContain("intentional failure");
    expect(result.stderr).toContain("Failure artifacts:");
    expect((await readdir(result.logDirectory)).some((entry) => entry.endsWith(".log.gz"))).toBe(
      true,
    );
  });

  test("uses the default name when no name flag is supplied", async () => {
    const result = await runLogged([process.execPath, "-e", "process.exit(0)"]);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("PASS validation");
  });

  test("rejects missing commands and missing or blank name values", async () => {
    for (const args of [[], ["--name"], ["--name", ""]]) {
      const result = await runLogged(args);
      expect(result.exitCode).toBe(2);
      expect(result.stderr).toContain("Usage: mise run test:logged");
    }
  });
});
