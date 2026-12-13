import { afterEach, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { lstat, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { isReviewValidationRun } from "@orkestrator/protocol/review-workflow";
import { parseReviewPreparationValidation } from "../commands/review.js";
import { runCommand } from "../shell.js";
import { dockerValidationControlArgs, validationPreparation } from "./validation-service.js";
import { REVIEW_VALIDATION_WORKER, validationControlRequest } from "./validation-worker.js";
import {
  cleanupReviewValidationFixtures,
  command,
  control,
  fixture,
  observeUntil,
} from "./validation-worker-test-support.js";

afterEach(cleanupReviewValidationFixtures);

test("Docker's login shell and detached Bun worker take a large four-check start over stdin", async () => {
  const { root, run } = await fixture(
    ["setup", "check", "test", "build"].map((id, index, ids) =>
      command(id, `printf '%s\\n' '${id}' >> .orkestrator/steps && printf '✓'`, {
        dependsOn: index ? [ids[index - 1]!] : [],
        scope: "general",
      }),
    ),
  );
  // The installed bundle contributed 127,994 bytes. Reproduce its 3,928-byte
  // base64 payload with synthetic plan metadata, independent of bundle growth.
  const input = { root: "/workspace", run, action: "start" as const, targetRef: "origin/main" };
  run.plan.limitations.push("");
  run.plan.limitations[0] = "x".repeat(2946 - Buffer.byteLength(JSON.stringify(input)));
  expect(127_994 + Buffer.from(JSON.stringify(input)).toString("base64").length).toBe(131_922);
  expect(isReviewValidationRun(run)).toBe(true);

  // Also exceed Linux's limit with the worker alone. Check the child's argv
  // even on systems whose exec permits arguments this large.
  const worker = `
    if ([...process.execArgv, ...process.argv].some(arg => Buffer.byteLength(arg) >= 4096)) process.exit(1);
    require("node:fs").appendFileSync(input.root + "/.orkestrator/launches", "1");
    /*${"x".repeat(128 * 1024)}*/
    ${REVIEW_VALIDATION_WORKER}`;
  const { args, stdin, redactValues } = validationControlRequest({ ...input, root }, worker);
  const docker = dockerValidationControlArgs("fixture", args, false);
  expect(docker.slice(0, 7)).toEqual(["exec", "-i", "--workdir", "/", "fixture", "bash", "-lc"]);
  expect(docker[7]).toContain("orkestrator_source_runtime_env");
  expect(docker[7]).not.toContain(run.id);
  expect(Buffer.byteLength(docker[7]!)).toBeLessThan(4096);
  expect(dockerValidationControlArgs("fixture", args, true).slice(0, 4)).toEqual([
    "exec",
    "-i",
    "--user",
    "node",
  ]);

  // Run the actual container-side argv locally so CI needs no Docker daemon.
  const start = () =>
    runCommand(docker[5]!, docker.slice(6), {
      cwd: "/",
      stdin,
      redactValues,
      timeoutMs: 10000,
      env: {
        ...process.env,
        ORKESTRATOR_TEST_SCHEDULER_DIR: path.join(root, ".orkestrator", "scheduler"),
      },
    });
  expect(JSON.parse((await start()).stdout).plan).toEqual(run.plan);
  expect(JSON.parse((await start()).stdout).id).toBe(run.id);
  await observeUntil(root, run, (next) => next.status === "completed", 15000);
  const done = await control(root, run, "status");
  expect(done.plan).toEqual(run.plan);
  expect(done.results.map((result) => result.status)).toEqual(Array(4).fill("passed"));
  expect(await readFile(path.join(root, ".orkestrator", "steps"), "utf8")).toBe(
    "setup\ncheck\ntest\nbuild\n",
  );
  expect(await readFile(path.join(root, ".orkestrator", "launches"), "utf8")).toBe("1");
  expect(
    parseReviewPreparationValidation(validationPreparation(done).validation, run.id),
  ).toHaveLength(4);
}, 30000);

test("a large running worker accepts command stop and cancellation across fresh controls", async () => {
  const { root, run } = await fixture([
    command("first", "sleep 60", { timeoutMs: 60000 }),
    command("second", "sleep 59", { timeoutMs: 60000 }),
  ]);
  const worker = REVIEW_VALIDATION_WORKER + "\n/*" + "x".repeat(128 * 1024) + "*/";
  await control(root, run, "start", {}, undefined, worker);
  await observeUntil(root, run, (next) => next.results[0]?.status === "running", 10000);
  const stopped = await control(root, run, "stop-command", {}, "first");
  expect(stopped.results[0]?.status).toBe("incomplete");
  await observeUntil(root, run, (next) => next.results[1]?.status === "running", 10000);
  expect((await control(root, run, "status")).results[0]).toEqual(stopped.results[0]);
  const cancelled = await control(root, run, "cancel");
  expect(cancelled.status).toBe("cancelled");
  expect(cancelled.results[1]?.status).toBe("incomplete");
  expect(await control(root, run, "status")).toEqual(cancelled);
  expect(await control(root, run, "start", {}, undefined, worker)).toEqual(cancelled);
}, 40000);

test("damaged and oversized launches fail before claiming a run and never print the request", async () => {
  const { root, run } = await fixture([command("check", "echo private-sentinel")]);
  const input = { root, run, action: "start" as const };
  const { args, stdin } = validationControlRequest(input);
  const missingWorker = validationControlRequest(input, "");
  for (const request of [
    { args, stdin: stdin.slice(0, -1) },
    { args, stdin: stdin.replace("private-sentinel", "changed-sentinel") },
    { args, stdin: "private-sentinel".repeat(65537) },
    missingWorker,
  ]) {
    const child = Bun.spawn([process.execPath, ...request.args], {
      cwd: "/",
      stdin: Buffer.from(request.stdin),
      stdout: "pipe",
      stderr: "pipe",
    });
    const [code, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    expect(code).not.toBe(0);
    expect(stdout).toBe("");
    expect(stderr).toBe("Invalid validation launch request");
    expect(existsSync(path.join(root, ".orkestrator", "review-artifacts", run.id))).toBe(false);
  }
  expect(() => validationControlRequest(input, "x".repeat(1024 * 1024))).toThrow("too large");
}, 10000);

test("a detached worker that exits before its first snapshot settles the claim as failed", async () => {
  for (const worker of [
    // Rejected by the second launcher when it compiles the program.
    "this is not ( valid worker-sentinel",
    // Compiles, then throws before persisting anything.
    'throw new Error("worker-sentinel");',
  ]) {
    const { root, run } = await fixture([command("check", "printf ran >> .orkestrator/steps")]);
    const startedAt = Date.now();
    const failed = await control(root, run, "start", {}, undefined, worker);
    expect(Date.now() - startedAt).toBeLessThan(8000);
    expect(failed.status).toBe("failed");
    expect(failed.error).toBe("Validation worker could not start; no command ran");
    expect(JSON.stringify(failed)).not.toContain("worker-sentinel");
    expect(failed.results.map((result) => result.status)).toEqual(["incomplete"]);
    expect(() => validationPreparation(failed)).toThrow(failed.error);
    // Status and a repeated start return the same failure and launch nothing.
    expect(await control(root, run, "status")).toEqual(failed);
    expect(await control(root, run, "start")).toEqual(failed);
    expect(existsSync(path.join(root, ".orkestrator", "steps"))).toBe(false);
  }
}, 30000);

test("a detached launch whose process dies before reading its request settles as failed", async () => {
  const { root, run } = await fixture([command("check", "printf ran >> .orkestrator/steps")]);
  // Bun preloads this into both processes: the control runs first and leaves
  // the marker, the detached launcher exits before reading its request.
  const preload = path.join(root, ".orkestrator", "exit-second.js");
  await mkdir(path.dirname(preload), { recursive: true });
  await writeFile(
    preload,
    `const fs = require("node:fs");
     const marker = ${JSON.stringify(path.join(root, ".orkestrator", "first"))};
     if (fs.existsSync(marker)) process.exit(3);
     fs.writeFileSync(marker, "");`,
  );
  const worker = REVIEW_VALIDATION_WORKER + "\n/*" + "x".repeat(256 * 1024) + "*/";
  const failed = await control(
    root,
    run,
    "start",
    { BUN_OPTIONS: `--preload ${preload}` },
    undefined,
    worker,
  );
  expect(failed.status).toBe("failed");
  expect(failed.error).toBe("Validation worker could not start; no command ran");
  expect(await control(root, run, "start", {}, undefined, worker)).toEqual(failed);
  expect(existsSync(path.join(root, ".orkestrator", "steps"))).toBe(false);
}, 30000);

test("a healthy long worker still detaches as soon as it reports its first snapshot", async () => {
  const { root, run } = await fixture([command("long", "sleep 60", { timeoutMs: 60000 })]);
  const startedAt = Date.now();
  const started = await control(root, run, "start");
  expect(Date.now() - startedAt).toBeLessThan(8000);
  expect(started.status).toBe("running");
  expect((await control(root, run, "cancel")).status).toBe("cancelled");
}, 30000);

test("a missing workspace is reported as a control failure, not an invalid request", async () => {
  const { root, run } = await fixture([command("check", "true")]);
  const missing = path.join(root, "missing-worktree");
  for (const action of ["start", "status"] as const) {
    await expect(control(missing, run, action)).rejects.toThrow(
      "Validation control failed; check that the workspace and runner are available",
    );
  }
  expect(existsSync(path.join(root, ".orkestrator", "review-artifacts", run.id))).toBe(false);
  expect(existsSync(missing)).toBe(false);
}, 10000);

/** Writes a preload Bun loads into the control and, through its environment, the detached launcher. */
async function secondProcessPreload(root: string, secondProcess: string) {
  const preload = path.join(root, ".orkestrator", "second-process.js");
  await mkdir(path.dirname(preload), { recursive: true });
  await writeFile(
    preload,
    `const fs = require("node:fs");
     const dir = ${JSON.stringify(path.join(root, ".orkestrator"))};
     const pause = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
     if (fs.existsSync(dir + "/first")) {
       fs.appendFileSync(dir + "/spawned", "1");
       ${secondProcess}
     }
     fs.writeFileSync(dir + "/first", "");`,
  );
  return { BUN_OPTIONS: `--preload ${preload}` };
}

const statePathOf = (root: string, run: { id: string }) =>
  path.join(root, ".orkestrator", "review-artifacts", run.id, "state.json");

test("a confirmed launch failure survives a stale controller's cancellation", async () => {
  const { root, run } = await fixture([command("check", "printf ran >> .orkestrator/steps")]);
  const failed = await control(root, run, "start", {}, undefined, "this is not ( valid");
  expect(failed.status).toBe("failed");
  // Age only the heartbeat past the no-PID staleness threshold, as a
  // controller whose start answer was lost would find it 31 s later.
  const statePath = statePathOf(root, run);
  const record = JSON.parse(await readFile(statePath, "utf8")) as { heartbeat: number };
  record.heartbeat -= 31_000;
  await writeFile(statePath, JSON.stringify(record));

  expect(await control(root, run, "cancel")).toEqual(failed);
  expect(await control(root, run, "status")).toEqual(failed);
  expect(await control(root, run, "start")).toEqual(failed);
  expect(existsSync(path.join(root, ".orkestrator", "steps"))).toBe(false);
}, 30000);

test("a detached child that never reads a near-limit request cannot stall the control", async () => {
  const { root, run } = await fixture([command("check", "printf ran >> .orkestrator/steps")]);
  // The child stays alive without reading stdin past the startup deadline,
  // with a request far larger than a pipe buffer: the control must neither
  // block on it nor settle the launch it cannot confirm.
  const env = await secondProcessPreload(root, "pause(16000); process.exit(4);");
  const worker = REVIEW_VALIDATION_WORKER + "\n/*" + "x".repeat(700 * 1024) + "*/";
  expect(
    Buffer.byteLength(validationControlRequest({ root, run, action: "start" }, worker).stdin),
  ).toBeGreaterThan(800 * 1024);
  const startedAt = Date.now();
  const uncertain = await control(root, run, "start", env, undefined, worker);
  expect(Date.now() - startedAt).toBeLessThan(15000);
  // The child may still hold the request, so the launch stays uncertain:
  // it is neither settled as failed nor launched again.
  expect(uncertain.status).toBe("planned");
  expect(await control(root, run, "start", {}, undefined, worker)).toEqual(uncertain);
  expect(await readFile(path.join(root, ".orkestrator", "spawned"), "utf8")).toBe("1");
  expect(existsSync(path.join(root, ".orkestrator", "steps"))).toBe(false);
}, 40000);

for (const replacement of ["another run's claim", "a newer claim of this run", "a FIFO"]) {
  test(`a startup failure never rewrites ${replacement} that replaced the claim`, async () => {
    const { root, run } = await fixture([command("check", "printf ran >> .orkestrator/steps")]);
    const dir = path.join(root, ".orkestrator");
    // The child waits for the test's signal, then exits without reading.
    const env = await secondProcessPreload(
      root,
      `for (let i = 0; i < 500 && !fs.existsSync(dir + "/go"); i++) pause(20); process.exit(3);`,
    );
    const pending = control(root, run, "start", env).then(
      (value) => ({ value }),
      (error: Error) => ({ error }),
    );
    const deadline = Date.now() + 10000;
    while (!existsSync(path.join(dir, "spawned")) && Date.now() < deadline) await Bun.sleep(10);
    expect(existsSync(path.join(dir, "spawned"))).toBe(true);

    const statePath = statePathOf(root, run);
    let written = "";
    await rm(statePath);
    if (replacement === "a FIFO") {
      execFileSync("mkfifo", [statePath]);
    } else {
      const plan =
        replacement === "another run's claim"
          ? { ...run.plan, limitations: ["another plan"] }
          : run.plan;
      written = JSON.stringify({ run: { ...run, plan }, heartbeat: Date.now() + 1 });
      await writeFile(statePath, written);
    }
    await writeFile(path.join(dir, "go"), "");
    const outcome = await pending;

    if (replacement === "a newer claim of this run") {
      // Not this control's claim: it is reported as found, never failed.
      expect("value" in outcome && outcome.value.status).toBe("planned");
      expect(await readFile(statePath, "utf8")).toBe(written);
    } else {
      expect("error" in outcome && outcome.error.message).toBe(
        "Validation control failed; check that the workspace and runner are available and retry or cancel the review",
      );
      if (written) expect(await readFile(statePath, "utf8")).toBe(written);
      else expect((await lstat(statePath)).isFIFO()).toBe(true);
    }
    expect(existsSync(path.join(dir, "steps"))).toBe(false);
    await rm(statePath, { force: true });
  }, 30000);
}
