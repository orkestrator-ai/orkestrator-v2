import { afterEach, expect, mock, setDefaultTimeout, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { chmod, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  isReviewValidationRun,
  isReviewValidationTestReport,
  type ReviewValidationRun,
  type ReviewValidationTestReport,
} from "@orkestrator/protocol/review-workflow";
import {
  REVIEW_VALIDATION_TESTS_READER,
  readReviewValidationTests,
} from "./validation-tests-read.js";
import { generateReviewPackage } from "../commands/review.js";
import { createCommandRegistry } from "../commands/registry.js";
import type { CommandContext } from "../commands/context.js";
import { BackendRuntime } from "../backend-runtime.js";
import { validationPreparation } from "./validation-service.js";
import { REVIEW_VALIDATION_TEST_COLLECTOR } from "./validation-test-collector.js";
import { REVIEW_VALIDATION_WORKER } from "./validation-worker.js";
import {
  cleanupReviewValidationFixtures,
  command,
  completed,
  control,
  fixture,
  observeUntil,
} from "./validation-worker-test-support.js";

// Real Bun runs inside the worker; see validation-worker.lifecycle.test.ts.
setDefaultTimeout(30_000);
afterEach(cleanupReviewValidationFixtures);

function readTests(
  root: string,
  run: ReviewValidationRun,
  resultId: string,
): ReviewValidationTestReport {
  const payload = Buffer.from(
    JSON.stringify({ root, runId: run.id, resultId, maxBytes: 16 * 1024 * 1024, maxVerdicts: 100 }),
  ).toString("base64");
  const child = Bun.spawnSync([process.execPath, "-e", REVIEW_VALIDATION_TESTS_READER, payload], {
    cwd: "/",
  });
  if (child.exitCode !== 0) throw new Error(child.stderr.toString());
  const report: unknown = JSON.parse(child.stdout.toString());
  expect(isReviewValidationTestReport(report)).toBe(true);
  return report as ReviewValidationTestReport;
}

test("records each command's tests from its JUnit report or its printed lines", async () => {
  const { root, run } = await fixture([
    command(
      "junit",
      'bun test ./mixed.test.ts --reporter=junit --reporter-outfile="$ORKESTRATOR_TEST_REPORT_DIR/bun.xml"',
    ),
    command(
      "printed",
      "printf 'a.test.ts:\\n(pass) Group > works [1.00ms]\\nerror: boom\\n(fail) Group > breaks\\n' >&2; exit 1",
    ),
    command("none", "echo built"),
  ]);
  await writeFile(
    path.join(root, "mixed.test.ts"),
    'import { describe, test } from "bun:test"; describe("D", () => { test("pass", () => {}); test.skip("skip", () => {}); });',
  );
  const done = await completed(root, run);
  expect(isReviewValidationRun(done)).toBe(true);
  expect(done.results.map((result) => [result.status, result.testSummary])).toEqual([
    [
      "passed",
      {
        passed: 1,
        failed: 0,
        skipped: 1,
        source: "junit",
        files: [["mixed.test.ts", 1, 0, 1]],
      },
    ],
    [
      "failed",
      { passed: 1, failed: 1, skipped: 0, source: "output", files: [["a.test.ts", 1, 1, 0]] },
    ],
    ["passed", undefined],
  ]);

  const junit = readTests(root, done, "junit");
  expect(junit.tests.map((t) => [t.file, [...t.groups, t.name].join(" / "), t.status])).toEqual([
    ["mixed.test.ts", "D / pass", "passed"],
    ["mixed.test.ts", "D / skip", "skipped"],
  ]);
  const printed = readTests(root, done, "printed");
  expect(printed.tests[1]).toMatchObject({
    file: "a.test.ts",
    groups: ["Group"],
    name: "breaks",
    status: "failed",
    message: "error: boom",
  });
  expect(readTests(root, done, "none")).toEqual({
    resultId: "none",
    status: "passed",
    tests: [],
    omitted: 0,
  });

  // The saved list is read-only evidence beside the output.
  const directory = path.join(root, ".orkestrator", "review-artifacts", run.id);
  expect(existsSync(path.join(directory, "validation-03.tests.json"))).toBe(false);
  expect(
    JSON.parse(await readFile(path.join(directory, "validation-02.tests.json"), "utf8")).version,
  ).toBe(1);
});

test("a Rust or Python command that ran nothing is recorded as such, a part of one is not", async () => {
  const fixtures = path.join(import.meta.dir, "fixtures/test-output");
  const { root, run } = await fixture([
    command("cargo", "PATH=./bin:$PATH cargo test nothing"),
    command("unittest", "PATH=./bin:$PATH python3 -m unittest nothing"),
    command("beside", "PATH=./bin:$PATH python3 -m unittest nothing && ./bin/more-tests"),
  ]);
  // Stand-ins that print what the real runners printed.
  const script = (name: string, text: string) =>
    writeFile(path.join(root, "bin", name), `#!/bin/sh\n${text}\n`, { mode: 0o755 });
  await mkdir(path.join(root, "bin"));
  await script(
    "cargo",
    `cat '${fixtures}/cargo-filter-none.stderr.txt' >&2; cat '${fixtures}/cargo-filter-none.stdout.txt'`,
  );
  await script("python3", `cat '${fixtures}/unittest-none.stderr.txt' >&2`);
  await script("more-tests", "echo done");
  const done = await completed(root, run);
  const none = { passed: 0, failed: 0, skipped: 0 };
  expect(done.results.map((result) => result.status)).toEqual(["passed", "passed", "passed"]);
  expect(done.results[0]!.testSummary).toMatchObject(none);
  expect(done.results[1]!.testSummary).toMatchObject(none);
  expect(done.results[2]!.testSummary).toBeUndefined();
});

test("a subsequent command cannot inherit unchanged default XML from its predecessor", async () => {
  const { root, run } = await fixture([
    command(
      "first",
      "printf '<testsuite><testcase name=\"first result\"/></testsuite>' > junit.xml",
    ),
    command("next", "printf 'a.test.ts:\\n(pass) next result\\n' >&2", { dependsOn: ["first"] }),
  ]);
  const done = await completed(root, run);
  expect(readTests(root, done, "first").tests.map((test) => test.name)).toEqual(["first result"]);
  expect(readTests(root, done, "next").tests.map((test) => test.name)).toEqual(["next result"]);
});

test("the registered reader joins a real non-root package and recovers from damaged optional evidence", async () => {
  const { root, run, git } = await fixture([
    command("printed", "printf 'a.test.ts:\\n(fail) Group > breaks\\n' >&2; exit 1", {
      cwd: "packages/demo",
    }),
    command(
      "outside",
      "printf 'a.test.ts:\\n(pass) Group > works\\n# Unhandled error between tests\\n' >&2; exit 1",
      { cwd: "packages/demo" },
    ),
  ]);
  await mkdir(path.join(root, "packages", "demo"), { recursive: true });
  git("update-ref", "refs/remotes/origin/main", run.plan.headRef);
  const done = await completed(root, run);
  const environment = {
    id: "env",
    projectId: "project",
    status: "running",
    environmentType: "local",
    worktreePath: root,
  };
  const workflows: unknown[] = [];
  const context = {
    storage: {
      getEnvironment: async () => environment,
      getProject: async () => undefined,
      listMultiReviewWorkflows: async () => workflows,
      listBuildPipelinesForEnvironment: async () => [],
    },
    appRoot: root,
    resourceRoot: root,
    runtime: new BackendRuntime({ emit: () => undefined }),
  } as unknown as CommandContext;
  const registered = createCommandRegistry().get("get_review_validation_tests")!;
  const args = { environmentId: "env", runId: run.id, resultId: "printed" };
  const initial = (await registered(args, context)) as ReviewValidationTestReport;
  expect(initial.tests).toHaveLength(1);
  expect(initial.verdicts).toBeUndefined();

  const preparation = validationPreparation(done);
  const reference = await generateReviewPackage(
    "env",
    run.id,
    1,
    "main",
    preparation.validation,
    preparation.uncommittedFiles,
    preparation.limitations,
    context,
  );
  workflows.push({ snapshot: { reviewPackage: reference } });
  const directory = path.join(root, ".orkestrator", "review-artifacts", run.id);
  await writeFile(path.join(directory, "review-package.json"), JSON.stringify({ id: run.id }));
  const withTests = (await registered(args, context)) as ReviewValidationTestReport;
  expect(withTests.verdicts).toMatchObject([{ name: "Group > breaks", outcome: "failed" }]);
  expect(withTests.tests).toHaveLength(1);
  // Only the output shows an error between tests, and the reader passes it on.
  expect(withTests.outsideTests).toBeUndefined();
  expect(await registered({ ...args, resultId: "outside" }, context)).toMatchObject({
    unattributed: true,
    outsideTests: true,
  });

  const saved = path.join(directory, "validation-01.tests.json");
  await chmod(saved, 0o600);
  await writeFile(saved, '{"version":1,"tests":[');
  const damaged = (await registered(args, context)) as ReviewValidationTestReport;
  expect(damaged.tests).toEqual([]);
  expect(damaged.verdicts).toEqual(withTests.verdicts);
  await rm(saved);
  const missing = (await registered(args, context)) as ReviewValidationTestReport;
  expect(missing).toEqual(damaged);

  const packagePath = path.join(root, reference.filePath);
  const contents = await readFile(packagePath, "utf8");
  // This output has no summary, so its one named failure may not be the whole
  // story, and the reader says so. A triage that explains it all adds nothing.
  expect(withTests.unattributed).toBe(true);
  const explained = contents.replace('"unattributed":true', '"unattributed":false');
  expect(explained).not.toBe(contents);
  const sha256 = createHash("sha256").update(explained).digest("hex");
  await writeFile(path.join(directory, `review-package-${sha256}.json`), explained, {
    mode: 0o600,
  });
  const bytes = Buffer.byteLength(explained);
  workflows[0] = { snapshot: { reviewPackage: { ...reference, sha256, bytes } } };
  expect(
    ((await registered(args, context)) as ReviewValidationTestReport).unattributed,
  ).toBeUndefined();
  workflows[0] = { snapshot: { reviewPackage: reference } };
  await chmod(packagePath, 0o600);
  await writeFile(packagePath, contents.replace('"outcome":"failed"', '"outcome":"flaky_"'));
  expect(
    ((await registered(args, context)) as ReviewValidationTestReport).verdicts,
  ).toBeUndefined();
  await expect(registered({ ...args, resultId: "../outside" }, context)).rejects.toThrow(
    "Invalid review validation result ID",
  );
  await expect(registered({ ...args, runId: "../outside" }, context)).rejects.toThrow(
    "Invalid review validation run ID",
  );

  const dockerContext = {
    ...context,
    storage: {
      ...context.storage,
      getEnvironment: async () => ({
        ...environment,
        environmentType: "docker",
        containerId: "owned-container",
      }),
      listMultiReviewWorkflows: async () => workflows,
      listBuildPipelinesForEnvironment: async () => [],
    },
  } as unknown as CommandContext;
  const docker = mock(async (_command: string, _args?: string[]) => ({
    stdout: JSON.stringify(damaged),
    stderr: "",
  }));
  expect(await readReviewValidationTests("env", run.id, "printed", dockerContext, docker)).toEqual(
    damaged,
  );
  const [binary, dockerArgs] = docker.mock.calls[0]!;
  expect(binary).toBe("docker");
  expect(dockerArgs?.slice(0, 6)).toEqual([
    "exec",
    "--workdir",
    "/",
    "owned-container",
    "bash",
    "-lc",
  ]);
  const invalidShape = async () => ({
    stdout: JSON.stringify({ ...damaged, status: "unexpected" }),
    stderr: "",
  });
  await expect(
    readReviewValidationTests("env", run.id, "printed", dockerContext, invalidShape),
  ).rejects.toThrow("Review validation returned invalid test results");
});

test("the registered reader says why a check without named tests failed, and of no other", async () => {
  const { root, run, git } = await fixture([
    command("lint", "echo 'added.ts:1:7: error: unused variable'; exit 1"),
    command("other", "echo 'added.ts:1:7: error: another one'; exit 1"),
  ]);
  git("update-ref", "refs/remotes/origin/main", run.plan.headRef);
  await writeFile(path.join(root, "added.ts"), "const unused = 1;\n");
  git("add", ".");
  git("commit", "-m", "the change");
  run.plan.headRef = git("rev-parse", "HEAD");
  const done = await completed(root, run);
  const workflows: unknown[] = [];
  const context = {
    storage: {
      getEnvironment: async () => ({
        id: "env",
        projectId: "project",
        status: "running",
        environmentType: "local",
        worktreePath: root,
      }),
      getProject: async () => undefined,
      listMultiReviewWorkflows: async () => workflows,
      listBuildPipelinesForEnvironment: async () => [],
      listAllBuildPipelines: async () => [],
    },
    appRoot: root,
    resourceRoot: root,
    runtime: new BackendRuntime({ emit: () => undefined }),
  } as unknown as CommandContext;
  const commands = createCommandRegistry();
  const reference = await commands.get("seal_change_test_run")!(
    {
      environmentId: "env",
      run: done,
      checkIds: ["lint"],
      round: 1,
      targetBranch: "main",
      additionalLimitations: [],
    },
    context,
  );
  workflows.push({ snapshot: { testing: { resultPackage: reference } } });
  const read = async (resultId: string) =>
    (await commands.get("get_review_validation_tests")!(
      { environmentId: "env", runId: run.id, resultId },
      context,
    )) as ReviewValidationTestReport;
  const check = {
    cause: "change" as const,
    tried: "Its error names `added.ts`, which this change added.",
    error: "added.ts:1:7: error: unused variable",
  };
  // Neither command saved a list of tests, and only one of them is a check.
  const directory = path.join(root, ".orkestrator", "review-artifacts", run.id);
  expect(existsSync(path.join(directory, "validation-01.tests.json"))).toBe(false);
  expect(await read("lint")).toMatchObject({ status: "failed", tests: [], check });
  expect((await read("other")).check).toBeUndefined();
});

test("a slow evidence collector leaves command status, heartbeat, timeout and cancellation responsive", async () => {
  const { root, run } = await fixture([
    command("fast", "echo fast"),
    command("deadline", "sleep 20", { timeoutMs: 1_000 }),
    command("cancelled", "sleep 21", { timeoutMs: 20_000 }),
  ]);
  const slowWorker = REVIEW_VALIDATION_WORKER.replace(
    JSON.stringify(REVIEW_VALIDATION_TEST_COLLECTOR),
    () => JSON.stringify("Bun.sleepSync(10000);\n" + REVIEW_VALIDATION_TEST_COLLECTOR),
  );
  await control(root, run, "start", { ORKESTRATOR_TEST_HOST_WORKERS: "16" }, undefined, slowWorker);
  // The commands start independently: the third can wait for memory that "fast"
  // held, and for its look at older reports, until after "deadline" was over.
  const settled = await observeUntil(
    root,
    run,
    (next) =>
      next.results[0]?.status === "passed" &&
      next.results[1]?.status === "incomplete" &&
      next.results[2]?.status === "running",
    8_000,
  );
  expect(settled.results[0]!.durationMs).toBeLessThan(4_000);
  expect(settled.results[1]!.limitation).toMatch(/timed out/i);
  const stateFile = path.join(root, ".orkestrator", "review-artifacts", run.id, "state.json");
  const heartbeat = async () => JSON.parse(await readFile(stateFile, "utf8")).heartbeat as number;
  const initial = await heartbeat();
  const deadline = Date.now() + 5_000;
  while ((await heartbeat()) <= initial && Date.now() < deadline) await Bun.sleep(20);
  expect(await heartbeat()).toBeGreaterThan(initial);
  await control(root, run, "cancel");
  const cancelled = await observeUntil(root, run, (next) => next.status === "cancelled", 4_000);
  expect(cancelled.results[0]!.status).toBe("passed");
  expect(cancelled.results[2]!.status).toBe("incomplete");
});
