import {
  ENVIRONMENT_ISOLATION_ENV_NAMES,
  environmentIsolationVariables,
} from "../environments/isolation.js";
import { expect, test } from "bun:test";
import { BackendRuntime } from "../backend-runtime.js";
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import path from "node:path";
import { tmpdir } from "node:os";
import {
  newReviewValidationRun,
  REVIEW_VALIDATION_OUTPUT_MAX_BYTES,
} from "@orkestrator/protocol/review-workflow";
import {
  controlReviewValidation,
  readReviewValidationOutput,
  stopEnvironmentReviewValidation,
  validationPreparation,
} from "./validation-service.js";
import {
  generateReviewPackage,
  parseReviewPreparationValidation,
  verifyEnvironmentReviewPackage,
} from "../commands/review.js";
import {
  command,
  control,
  fixture,
  cleanupReviewValidationFixtures,
} from "./validation-worker-test-support.js";
import { longCheckStatusFromRun } from "@orkestrator/protocol/build-pipeline-long-checks";
import { reviewValidationArtifactPaths } from "@orkestrator/protocol/review-artifacts";
import type { CommandContext } from "../commands/context.js";

test("cancelled validation preparation preserves partial evidence and its diagnostic", () => {
  const run = newReviewValidationRun("review-validation-cancelled", {
    headRef: "a".repeat(40),
    commands: ["pending", "queued", "running", "cancelled", "dependency"].map((id) => ({
      id,
      command: `run ${id}`,
      cwd: ".",
      dependsOn: [],
      resources: [],
      weight: 1 as const,
      timeoutMs: 1_000,
    })),
    limitations: ["Plan limitation"],
  });
  run.status = "cancelled";
  run.error = "Validation worker stopped; unfinished command results are uncertain";
  Object.assign(run.results[1]!, { status: "queued", limitation: "Worker supplied limitation" });
  Object.assign(run.results[2]!, { status: "running" });
  Object.assign(run.results[3]!, {
    status: "skipped",
    limitation: "Validation was cancelled",
  });
  Object.assign(run.results[4]!, {
    status: "skipped",
    limitation: "A prerequisite did not pass",
  });

  expect(() => validationPreparation(run)).toThrow(run.error);
  const preparation = validationPreparation(run, { allowCancelled: true });
  expect(preparation.validation.map((result) => result.status)).toEqual([
    "incomplete",
    "incomplete",
    "incomplete",
    "incomplete",
    "skipped",
  ]);
  expect(preparation.validation[0]!.limitation).toBe(
    "Validation was stopped before this command completed",
  );
  expect(preparation.validation[1]!.limitation).toBe("Worker supplied limitation");
  expect(preparation.validation[4]!.limitation).toBe("A prerequisite did not pass");
  expect(preparation.limitations).toEqual([
    "Plan limitation",
    "Validation was stopped before every command completed; partial results were preserved.",
    run.error,
  ]);
  expect(() => parseReviewPreparationValidation(preparation.validation, run.id)).not.toThrow();
});

test("cancelled validation preparation does not duplicate a diagnostic plan limitation", () => {
  const diagnostic = "Validation worker stopped";
  const run = newReviewValidationRun("review-validation-cancelled-deduplicated", {
    headRef: "a".repeat(40),
    commands: [],
    limitations: [diagnostic],
  });
  run.status = "cancelled";
  run.error = `  ${diagnostic}  `;

  expect(validationPreparation(run, { allowCancelled: true }).limitations).toEqual([
    diagnostic,
    "Validation was stopped before every command completed; partial results were preserved.",
  ]);
});

test("validation output reader returns a bounded tail and rejects replaced artifacts", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "validation-output-reader-"));
  const outsideRoot = await mkdtemp(path.join(tmpdir(), "validation-output-outside-"));
  const run = newReviewValidationRun("review-validation-reader", {
    headRef: "a".repeat(40),
    commands: [
      {
        id: "check",
        command: "bun run check",
        cwd: ".",
        dependsOn: [],
        resources: [],
        weight: 1,
        timeoutMs: 1_000,
      },
    ],
    limitations: [],
  });
  const directory = path.join(root, ".orkestrator", "review-artifacts", run.id);
  const relativeArtifact = `.orkestrator/review-artifacts/${run.id}/validation-01.stdout.txt`;
  const artifact = path.join(root, relativeArtifact);
  const statePath = path.join(directory, "state.json");
  const content = Buffer.concat([
    Buffer.from("discarded-prefix"),
    Buffer.alloc(REVIEW_VALIDATION_OUTPUT_MAX_BYTES, "x"),
  ]);
  Object.assign(run, { status: "completed", completedAt: new Date().toISOString() });
  Object.assign(run.results[0]!, {
    status: "passed",
    exitCode: 0,
    stdoutPath: relativeArtifact,
  });
  const environment = {
    id: "env",
    status: "running",
    environmentType: "local",
    worktreePath: root,
  };
  const context = {
    storage: { getEnvironment: async () => environment },
    appRoot: root,
    resourceRoot: root,
    toolchainBinDir: path.dirname(process.execPath),
    runtime: new BackendRuntime({ emit: () => undefined }),
  } as unknown as CommandContext;

  try {
    await mkdir(directory, { recursive: true });
    await writeFile(artifact, content);
    await writeFile(statePath, JSON.stringify({ run }));

    const output = await readReviewValidationOutput("env", run.id, "check", context);
    expect(output.stdout).toMatchObject({
      totalBytes: content.byteLength,
      startOffset: Buffer.byteLength("discarded-prefix"),
    });
    expect(Buffer.from(output.stdout!.contentBase64, "base64")).toEqual(
      content.subarray(-REVIEW_VALIDATION_OUTPUT_MAX_BYTES),
    );

    run.results[0]!.stdoutPath = `.orkestrator/review-artifacts/${run.id}/other.txt`;
    await writeFile(statePath, JSON.stringify({ run }));
    await expect(readReviewValidationOutput("env", run.id, "check", context)).rejects.toThrow(
      "Validation artifact identity changed",
    );

    run.results[0]!.stdoutPath = relativeArtifact;
    await writeFile(statePath, JSON.stringify({ run }));
    const outsideArtifact = path.join(outsideRoot, "outside.txt");
    await writeFile(outsideArtifact, "outside");
    await rm(artifact);
    await symlink(outsideArtifact, artifact);
    await expect(readReviewValidationOutput("env", run.id, "check", context)).rejects.toThrow(
      "Validation artifact is not confined",
    );
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(outsideRoot, { recursive: true, force: true });
  }
});

test.each(["reserved", "failed"])(
  "real backend runner seals evidence with %s isolation and refuses changed artifacts",
  async (reservationMode) => {
    const root = await mkdtemp(path.join(tmpdir(), "validation-service-"));
    const git = (...args: string[]) =>
      execFileSync("git", args, {
        cwd: root,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      }).trim();
    git("init", "-b", "main");
    git("config", "user.name", "Test");
    git("config", "user.email", "test@example.invalid");
    await writeFile(path.join(root, "source"), "fixture");
    git("add", ".");
    git("commit", "-m", "fixture");
    const head = git("rev-parse", "HEAD");
    git("update-ref", "refs/remotes/origin/main", head);
    const environment = {
      id: "env",
      status: "running",
      environmentType: "local",
      worktreePath: root,
    };
    const reviews: unknown[] = [];
    let reservations = 0;
    const context = {
      storage: {
        getEnvironment: async () => environment,
        environmentIsolation: {
          assignEnvironmentPortBase: async () => {
            reservations++;
            if (reservationMode === "failed") throw new Error("reservation failed");
            return 21_000;
          },
        },
        listMultiReviewWorkflows: async () => reviews,
        listAllBuildPipelines: async () => [],
      },
      appRoot: root,
      resourceRoot: root,
      toolchainBinDir: path.dirname(process.execPath),
      runtime: new BackendRuntime({ emit: () => undefined }),
    } as unknown as CommandContext;
    const initial = newReviewValidationRun("review-validation-fixture", {
      headRef: head,
      commands: [
        {
          id: "check",
          command: `test "$COMPOSE_PROJECT_NAME" = ork-env && test "$ORKESTRATOR_ENVIRONMENT_ID" = env && test "\${ORKESTRATOR_PORT_BASE-unset}" = ${reservationMode === "reserved" ? "21000" : "unset"} && test "\${ORKESTRATOR_PORT_COUNT-unset}" = ${reservationMode === "reserved" ? "20" : "unset"} && test "\${ORKESTRATOR_PORT_MAX-unset}" = ${reservationMode === "reserved" ? "21019" : "unset"} && printf evidence`,
          cwd: ".",
          dependsOn: [],
          resources: [],
          weight: 1,
          timeoutMs: 1000,
        },
      ],
      limitations: [],
    });
    const previousScheduler = process.env.ORKESTRATOR_TEST_SCHEDULER_DIR;
    process.env.ORKESTRATOR_TEST_SCHEDULER_DIR = path.join(root, ".orkestrator", "test-scheduler");
    const inherited = ENVIRONMENT_ISOLATION_ENV_NAMES.map(
      (name) => [name, process.env[name]] as const,
    );
    Object.assign(process.env, environmentIsolationVariables("parent", 20_000));
    try {
      let run = await controlReviewValidation("env", initial, "start", context);
      const deadline = Date.now() + 10000;
      while (["planned", "running"].includes(run.status) && Date.now() < deadline) {
        await Bun.sleep(50);
        run = await controlReviewValidation("env", run, "status", context);
      }
      expect(run.status).toBe("completed");
      expect(reservations).toBe(1);
      const output = await readReviewValidationOutput("env", run.id, "check", context);
      expect(Buffer.from(output.stdout!.contentBase64, "base64").toString()).toBe("evidence");
      expect(output.stdout).toMatchObject({ totalBytes: 8, startOffset: 0 });
      expect(output.stderr).toMatchObject({ contentBase64: "", totalBytes: 0, startOffset: 0 });
      const preparation = validationPreparation(run);
      const validation = parseReviewPreparationValidation(preparation.validation, run.id);
      expect(validation[0]!.stdoutSha256).toHaveLength(64);
      const pkg = await generateReviewPackage(
        "env",
        run.id,
        1,
        "main",
        validation,
        [],
        [],
        context,
        {
          expectedHead: head,
          validationPlan: run.plan,
        },
      );
      // Both streams were hashed; the report counts them and their bytes.
      expect(await verifyEnvironmentReviewPackage("env", pkg, context)).toEqual({
        valid: true,
        artifacts: 2,
        artifactBytes: 8,
      });
      const slow = newReviewValidationRun("review-validation-stop-fixture", {
        ...initial.plan,
        commands: [{ ...initial.plan.commands[0]!, command: "sleep 20", timeoutMs: 30000 }],
      });
      reviews.push({
        environmentId: "env",
        snapshot: { environmentId: "env", validationRun: slow },
      });
      await controlReviewValidation("env", slow, "start", context);
      await stopEnvironmentReviewValidation("env", context);
      expect((await controlReviewValidation("env", slow, "status", context)).status).toBe(
        "cancelled",
      );
      expect(reservations).toBe(2);
      await expect(
        generateReviewPackage("env", run.id, 1, "main", validation, [], [], context, {
          expectedHead: "0".repeat(40),
        }),
      ).rejects.toThrow("HEAD changed");
      const stdout = path.join(root, run.results[0]!.stdoutPath!);
      await chmod(stdout, 0o600);
      await writeFile(stdout, "modified");
      expect(await verifyEnvironmentReviewPackage("env", pkg, context)).toMatchObject({
        valid: false,
        reason: "Validation artifact SHA-256 changed",
      });
    } finally {
      await stopEnvironmentReviewValidation("env", context).catch(() => {});
      await controlReviewValidation("env", initial, "cancel", context).catch(() => {});
      for (const [name, value] of inherited) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
      context.runtime.shutdown();
      if (previousScheduler === undefined) delete process.env.ORKESTRATOR_TEST_SCHEDULER_DIR;
      else process.env.ORKESTRATOR_TEST_SCHEDULER_DIR = previousScheduler;
      await rm(root, { recursive: true, force: true });
    }
  },
);

test("stop-command and run-now control one command through the backend runner and reject foreign IDs", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "validation-service-stop-"));
  const git = (...args: string[]) =>
    execFileSync("git", args, {
      cwd: root,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  git("init", "-b", "main");
  git("config", "user.name", "Test");
  git("config", "user.email", "test@example.invalid");
  await writeFile(path.join(root, "source"), "fixture");
  git("add", ".");
  git("commit", "-m", "fixture");
  const context = {
    storage: {
      getEnvironment: async () => ({
        id: "env",
        status: "running",
        environmentType: "local",
        worktreePath: root,
      }),
    },
    appRoot: root,
    resourceRoot: root,
    toolchainBinDir: path.dirname(process.execPath),
    runtime: new BackendRuntime({ emit: () => undefined }),
  } as unknown as CommandContext;
  const step = (id: string, command: string) => ({
    id,
    command,
    cwd: ".",
    dependsOn: [],
    resources: [],
    weight: 1 as const,
    timeoutMs: 30000,
  });
  const initial = newReviewValidationRun("review-validation-stop-one", {
    headRef: git("rev-parse", "HEAD"),
    commands: [step("slow", "sleep 20"), step("quick", "printf quick")],
    limitations: [],
  });
  const previousScheduler = process.env.ORKESTRATOR_TEST_SCHEDULER_DIR;
  process.env.ORKESTRATOR_TEST_SCHEDULER_DIR = path.join(root, ".orkestrator", "test-scheduler");
  try {
    await expect(
      controlReviewValidation("env", initial, "stop-command", context, { resultId: "../slow" }),
    ).rejects.toThrow("Invalid review validation result ID");
    await expect(
      controlReviewValidation("env", initial, "stop-command", context, { resultId: "other" }),
    ).rejects.toThrow("Review validation command is unavailable");
    await expect(
      controlReviewValidation("env", initial, "run-now", context, { resultId: "../slow" }),
    ).rejects.toThrow("Invalid review validation result ID");
    await expect(
      controlReviewValidation("env", initial, "run-now", context, { resultId: "other" }),
    ).rejects.toThrow("Review validation command is unavailable");
    let run = await controlReviewValidation("env", initial, "start", context);
    const deadline = Date.now() + 10000;
    while (run.results[0]!.status !== "running" && Date.now() < deadline) {
      await Bun.sleep(50);
      run = await controlReviewValidation("env", run, "status", context);
    }
    run = await controlReviewValidation("env", run, "stop-command", context, { resultId: "slow" });
    expect(run.results[0]).toMatchObject({ status: "incomplete" });
    while (["planned", "running"].includes(run.status) && Date.now() < deadline) {
      await Bun.sleep(50);
      run = await controlReviewValidation("env", run, "status", context);
    }
    expect(run.status).toBe("completed");
    expect(run.results.map((result) => result.status)).toEqual(["incomplete", "passed"]);
    // A settled command is left as it is.
    expect(
      await controlReviewValidation("env", run, "run-now", context, { resultId: "quick" }),
    ).toEqual(run);
  } finally {
    await controlReviewValidation("env", initial, "cancel", context).catch(() => {});
    if (previousScheduler === undefined) delete process.env.ORKESTRATOR_TEST_SCHEDULER_DIR;
    else process.env.ORKESTRATOR_TEST_SCHEDULER_DIR = previousScheduler;
    await rm(root, { recursive: true, force: true });
  }
});

test("stop-command uses Docker exec and accepts the matching container snapshot", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "validation-docker-stop-"));
  const bin = path.join(root, "bin");
  await mkdir(bin);
  const argsPath = path.join(root, "docker-args");
  const stdinPath = path.join(root, "docker-stdin");
  const snapshotPath = path.join(root, "snapshot.json");
  const initial = newReviewValidationRun("review-validation-docker-stop", {
    headRef: "a".repeat(40),
    commands: [
      {
        id: "check",
        command: "bun run check",
        cwd: ".",
        dependsOn: [],
        resources: [],
        weight: 1,
        timeoutMs: 30_000,
      },
    ],
    limitations: [],
  });
  const stopped = {
    ...initial,
    status: "running" as const,
    results: initial.results.map((result) => ({
      ...result,
      status: "incomplete" as const,
      limitation: "Stopped by the user before it started; validation is incomplete",
    })),
  };
  await writeFile(snapshotPath, JSON.stringify(stopped));
  await writeFile(
    path.join(bin, "docker"),
    `#!/bin/sh\nprintf '%s\\n' "$@" > ${JSON.stringify(argsPath)}\ncat > ${JSON.stringify(stdinPath)}\ncat ${JSON.stringify(snapshotPath)}\n`,
    { mode: 0o755 },
  );
  const context = {
    storage: {
      getEnvironment: async () => ({
        id: "env",
        status: "running",
        environmentType: "docker",
        containerId: "validation-container",
      }),
    },
    runtime: new BackendRuntime({ emit: () => undefined }),
  } as unknown as CommandContext;
  const previousPath = process.env.PATH;
  process.env.PATH = `${bin}:${previousPath}`;
  try {
    const next = await controlReviewValidation("env", initial, "stop-command", context, {
      resultId: "check",
    });
    expect(next.results[0]).toMatchObject({ status: "incomplete" });
    const dockerArgs = await readFile(argsPath, "utf8");
    const args = dockerArgs.trim().split("\n");
    expect(args.slice(0, 7)).toEqual([
      "exec",
      "-i",
      "--workdir",
      "/",
      "validation-container",
      "bash",
      "-lc",
    ]);
    expect(dockerArgs).not.toContain(initial.id);
    const request = JSON.parse(await readFile(stdinPath, "utf8"));
    expect(request.workerSource).toBeUndefined();
    expect(request.input).toMatchObject({
      action: "stop-command",
      resultId: "check",
      root: "/workspace",
    });
  } finally {
    process.env.PATH = previousPath;
    await rm(root, { recursive: true, force: true });
  }
});

test("environment stop drains a long check and publishes its incomplete outcome", async () => {
  const { root, run } = await fixture([command("check", "sleep 15")]);
  const runtime = new BackendRuntime({ emit: () => undefined });
  const check = newReviewValidationRun(`long-check-${crypto.randomUUID()}`, run.plan);
  const published: unknown[] = [];
  const context = {
    storage: {
      getEnvironment: async () => ({
        id: "env",
        environmentType: "local",
        status: "running",
        worktreePath: root,
        networkAccessMode: "restricted",
        agentSettings: {
          executionPolicy: { sandbox: "provider", networkAccess: "restricted", approvals: "deny" },
        },
      }),
      listMultiReviewWorkflows: async () => [],
      listAllBuildPipelines: async () => [
        { id: "pipeline", environmentId: "env", snapshot: { longChecks: [{ run: check }] } },
      ],
    },
    appRoot: root,
    resourceRoot: root,
    toolchainBinDir: path.dirname(process.execPath),
    runtime,
    buildPipelines: {
      recordStoppedLongChecks: async (...args: unknown[]) => {
        published.push(args);
      },
    },
  } as unknown as CommandContext;
  try {
    await expect(controlReviewValidation("env", check, "start", context)).rejects.toThrow(
      "require a container",
    );
    // Simulate an already admitted worker, without granting local tool execution.
    await control(root, check, "start", {}, undefined, undefined, undefined, true);
    await stopEnvironmentReviewValidation("env", context);
    const terminal = await controlReviewValidation("env", check, "status", context);
    expect(longCheckStatusFromRun(terminal)).toBe("incomplete");
    expect(published).toEqual([["pipeline", "env", [terminal]]]);
  } finally {
    await control(root, check, "cancel").catch(() => {});
    runtime.shutdown();
    await cleanupReviewValidationFixtures();
  }
}, 20_000);

test("preparation carries how many tests a command ran and rejects a negative count", () => {
  const packageId = "review-validation-counted";
  const { stdoutPath, stderrPath } = reviewValidationArtifactPaths(packageId, 0);
  const entry = {
    command: "cd . && mise run test:files -- ./a.test.ts",
    status: "passed",
    exitCode: 0,
    stdoutPath,
    stderrPath,
    durationMs: 10,
    limitation: null,
    testsRun: 17,
  };
  expect(parseReviewPreparationValidation([entry], packageId)[0]!.testsRun).toBe(17);
  expect(() => parseReviewPreparationValidation([{ ...entry, testsRun: -1 }], packageId)).toThrow(
    "testsRun",
  );
  // A changed-scope command that ran no tests fails with exit 0 and says why.
  expect(
    parseReviewPreparationValidation(
      [{ ...entry, status: "failed", testsRun: 0, limitation: "ran no tests" }],
      packageId,
    )[0]!.status,
  ).toBe("failed");
});

test.each([
  ["the default branch's setup commands", undefined, 1],
  [
    "setup commands only this branch has",
    '{"setupLocal":["echo other >> .orkestrator/installs"]}',
    0,
  ],
])(
  "a pipeline's run after a merge with changed packages, with %s",
  async (_name, ownConfig, expectedInstalls) => {
    const { root, git } = await fixture();
    const commitFile = async (file: string, contents: string) => {
      await writeFile(path.join(root, file), contents);
      git("add", ".");
      git("commit", "-m", file);
    };
    await commitFile("orkestrator-ai.json", '{"setupLocal":["echo run >> .orkestrator/installs"]}');
    await commitFile("package.json", "{}\n");
    const createdFromCommit = git("rev-parse", "HEAD");
    git("switch", "-c", "work");
    await commitFile("change.txt", "change\n");
    if (ownConfig) await commitFile("orkestrator-ai.json", ownConfig);
    git("switch", "main");
    await commitFile("package.json", '{"version":"2.0.0"}\n');
    git("update-ref", "refs/remotes/origin/main", "main");
    git("switch", "work");
    git("merge", "main", "-m", "take in the target");
    const context = {
      storage: {
        getEnvironment: async () => ({
          id: "env",
          projectId: "project",
          name: "env",
          status: "running",
          environmentType: "local",
          worktreePath: root,
          buildPipelineId: "pipeline",
          createdFromCommit,
        }),
        getBuildPipeline: async () => ({ id: "pipeline", environmentId: "env" }),
        getProject: async () => ({ id: "project", localPath: root }),
        getRepositoryConfig: async () => ({ defaultBranch: "main" }),
        setupApprovals: { isSetupCommandsApproved: () => false },
        environmentIsolation: { assignEnvironmentPortBase: async () => 21_000 },
      },
      appRoot: root,
      resourceRoot: root,
      toolchainBinDir: path.dirname(process.execPath),
      runtime: new BackendRuntime({ emit: () => undefined }),
    } as unknown as CommandContext;
    const initial = newReviewValidationRun(`review-validation-install-${expectedInstalls}`, {
      headRef: git("rev-parse", "HEAD"),
      commands: [command("check", "true")],
      limitations: [],
    });
    const previous = {
      ORKESTRATOR_TEST_SCHEDULER_DIR: process.env.ORKESTRATOR_TEST_SCHEDULER_DIR,
      SHELL: process.env.SHELL,
    };
    process.env.ORKESTRATOR_TEST_SCHEDULER_DIR = path.join(root, ".orkestrator", "test-scheduler");
    process.env.SHELL = "/bin/bash";
    try {
      let run = await controlReviewValidation("env", initial, "start", context, {
        targetBranch: "main",
      });
      const deadline = Date.now() + 10_000;
      while (["planned", "running"].includes(run.status) && Date.now() < deadline) {
        await Bun.sleep(50);
        run = await controlReviewValidation("env", run, "status", context);
      }
      const installs = await readFile(path.join(root, ".orkestrator/installs"), "utf8").catch(
        () => "",
      );
      expect(installs).toBe("run\n".repeat(expectedInstalls));
      expect(run.results[0]!.status).toBe(expectedInstalls ? "passed" : "incomplete");
      // The Test step and the review package read what kept the tests from running.
      const [validation] = parseReviewPreparationValidation(
        validationPreparation(run).validation,
        run.id,
      );
      if (!expectedInstalls) {
        expect(validation!.limitation).toContain("have not been approved on this machine");
      }
    } finally {
      await controlReviewValidation("env", initial, "cancel", context).catch(() => {});
      for (const [name, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
      await cleanupReviewValidationFixtures();
    }
  },
  30_000,
);
