import { afterEach, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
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
