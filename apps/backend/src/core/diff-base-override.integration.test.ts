import { expect, onTestFinished, spyOn, test } from "bun:test";
import { promises as fs } from "node:fs";
import path from "node:path";
import * as shell from "./shell.js";
import {
  diffBaseGitForEnvironment,
  listDiffBaseBranches,
  resolveDiffBaseOverride,
} from "./diff-base-override.js";
import { createEnvironment } from "./storage/service.js";
import { createPublicApiHarness, headCommit } from "./public-api/test-support.js";
import { environmentBaselineCommit } from "@orkestrator/protocol/diff-stats";
import { discardedRuntimeSetupUpdates } from "./commands/environment.js";
import {
  MAX_STEP_NAME_LENGTH,
  MAX_TIMED_STEPS,
  createStepTimings,
} from "../testing/step-timings.js";

// Exercise real Git, storage, command registration, scan targeting and file restoration.
test("saved/reset overrides retarget real scans and reverts; replacement drops an unpushed base", async () => {
  const timings = createStepTimings();
  onTestFinished(() => timings.report());
  const { step } = timings;
  const h = await step("createPublicApiHarness", () => createPublicApiHarness());
  try {
    const { projectPath, originPath } = await step("createRepository", () =>
      h.createRepository("comparison"),
    );
    const initial = await step("headCommit", () => headCommit(projectPath));
    const file = path.join(projectPath, "README.md");
    const git = (args: string[]) => shell.runCommand("git", ["-C", projectPath, ...args]);
    await step("write README", () => fs.writeFile(file, "unpushed base\n"));
    await step("git add", () => git(["add", "."]));
    await step("git commit", () =>
      git([
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.invalid",
        "commit",
        "-m",
        "Unpushed base",
      ]),
    );
    const unpushed = await step("headCommit", () => headCommit(projectPath));
    const environment = await step("addEnvironment", () =>
      h.storage.addEnvironment({
        ...createEnvironment("project", { environmentType: "local" }),
        worktreePath: projectPath,
        createdFromCommit: initial,
        status: "running",
      }),
    );
    const command = (name: string, args: Record<string, unknown>) =>
      step(name, async () => h.commands.get(name)!(args, h.context));
    const read = (worktreePath: string, comparisonRef: string) =>
      step("readFileList", () =>
        h.context.runtime.diffStats.service.readFileList({
          lookup: { worktreePath },
          comparisonRef,
          includeUncommitted: true,
          refresh: true,
        }),
      );
    await command("set_environment_diff_base", {
      environmentId: environment.id,
      ref: "refs/heads/main",
      commit: unpushed,
    });
    expect(
      (await step("getEnvironment", () => h.storage.getEnvironment(environment.id)))
        ?.diffBaseOverride?.commit,
    ).toBe(unpushed);
    await read(projectPath, unpushed);
    expect(
      h.context.runtime.diffStats.service
        .revisionedWorktreeSnapshot()
        .entries.find((e) => e.environmentId === environment.id)?.comparisonRef,
    ).toBe(unpushed);
    await step("write README", () => fs.writeFile(file, "dirty\n"));
    await command("revert_local_file", {
      environmentId: environment.id,
      filePath: "README.md",
      targetBranch: unpushed,
    });
    expect(await step("read README", () => fs.readFile(file, "utf8"))).toBe("unpushed base\n");
    await command("set_environment_diff_base", {
      environmentId: environment.id,
      ref: null,
      commit: null,
    });
    await read(projectPath, initial);
    expect(
      h.context.runtime.diffStats.service
        .revisionedWorktreeSnapshot()
        .entries.find((e) => e.environmentId === environment.id)?.comparisonRef,
    ).toBe(initial);
    await command("revert_local_file", {
      environmentId: environment.id,
      filePath: "README.md",
      targetBranch: initial,
    });
    expect(await step("read README", () => fs.readFile(file, "utf8"))).toBe("# comparison\n");
    await command("set_environment_diff_base", {
      environmentId: environment.id,
      ref: "refs/heads/main",
      commit: unpushed,
    });
    const replacement = path.join(h.root, "replacement");
    await step("git clone", () => shell.runCommand("git", ["clone", originPath, replacement]));
    const freshGit = diffBaseGitForEnvironment({
      environmentType: "local",
      worktreePath: replacement,
      containerId: null,
      status: "running",
    });
    await expect(
      step("git cat-file", () => freshGit(["cat-file", "-e", unpushed])),
    ).rejects.toThrow();
    const replaced = await step("updateEnvironment", () =>
      h.storage.updateEnvironment(environment.id, {
        ...discardedRuntimeSetupUpdates(),
        worktreePath: replacement,
      }),
    );
    expect(replaced.diffBaseOverride).toBeNull();
    expect(environmentBaselineCommit(replaced)).toBeUndefined();
    await step("diffStats.sync", () => h.context.runtime.diffStats.sync(h.context));
    await read(replacement, "main");
    await step("write replacement README", () =>
      fs.writeFile(path.join(replacement, "README.md"), "dirty again\n"),
    );
    await command("revert_local_file", {
      environmentId: environment.id,
      filePath: "README.md",
      targetBranch: "main",
    });
    expect(
      await step("read replacement README", () =>
        fs.readFile(path.join(replacement, "README.md"), "utf8"),
      ),
    ).toBe("# comparison\n");
    expect(await step("listDiffBaseBranches", () => listDiffBaseBranches(freshGit))).toContainEqual(
      {
        ref: "refs/heads/main",
        name: "main",
        kind: "local",
      },
    );
    await expect(
      step("resolveDiffBaseOverride", () =>
        resolveDiffBaseOverride(freshGit, { ref: "refs/heads/main", commit: unpushed }),
      ),
    ).rejects.toThrow("not in this environment's checkout");
    const missingGit = diffBaseGitForEnvironment({
      ...replaced,
      worktreePath: path.join(h.root, "missing"),
    });
    await expect(
      step("listDiffBaseBranches (missing checkout)", () => listDiffBaseBranches(missingGit)),
    ).rejects.toThrow();
    expect(() => diffBaseGitForEnvironment({ ...replaced, worktreePath: undefined })).toThrow(
      "no checkout",
    );
  } finally {
    await step("h.cleanup", () => h.cleanup());
  }
  timings.passed();
}, 30_000);

test("step timings name the unfinished step and every step's time, and only when not passed", async () => {
  let clock = 1_000;
  const reports: string[] = [];
  const timed = (work: (timings: ReturnType<typeof createStepTimings>) => Promise<void>) => {
    const timings = createStepTimings(
      (report) => reports.push(report),
      () => clock,
    );
    return { timings, done: work(timings) };
  };

  // A stall: the step never settles, as when the deadline abandons the body.
  const { timings: stalled } = timed(async (timings) => {
    await timings.step("fast step", async () => {
      clock += 5;
    });
    await timings.step("stuck step", () => new Promise<void>(() => undefined));
  });
  await Bun.sleep(0);
  clock += 30_000;
  stalled.report();
  stalled.report();
  expect(reports).toEqual([
    [
      "[step timings] test did not pass after 30005 ms; waiting on #2 stuck step",
      "  #1 ok 5 ms fast step",
      "  #2 WAITING 30000 ms stuck step",
    ].join("\n"),
  ]);

  // A failure between steps says so, and an error's text is never reported.
  reports.length = 0;
  const failing = timed(async (timings) => {
    await timings.step("failing step", async () => {
      clock += 1;
      throw new Error("secret file contents");
    });
  });
  await expect(failing.done).rejects.toThrow("secret file contents");
  failing.timings.report();
  expect(reports).toEqual([
    [
      "[step timings] test did not pass after 1 ms; no step unfinished",
      "  #1 rejected 1 ms failing step",
    ].join("\n"),
  ]);

  // A passing run prints nothing.
  reports.length = 0;
  const passing = timed(async (timings) => {
    await timings.step("only step", async () => undefined);
    timings.passed();
  });
  await passing.done;
  passing.timings.report();
  expect(reports).toEqual([]);

  // Output stays bounded however many steps ran and however long their names.
  const bounded = timed(async (timings) => {
    for (let index = 0; index < MAX_TIMED_STEPS + 10; index += 1) {
      await timings.step("x".repeat(MAX_STEP_NAME_LENGTH * 2), async () => undefined);
    }
  });
  await bounded.done;
  bounded.timings.report();
  const lines = reports[0]!.split("\n");
  expect(lines[1]).toBe("  (10 earlier steps dropped)");
  expect(lines.length).toBe(MAX_TIMED_STEPS + 2);
  expect(lines.at(-1)).toBe(
    `  #${MAX_TIMED_STEPS + 10} ok 0 ms ${"x".repeat(MAX_STEP_NAME_LENGTH)}`,
  );
});

// The probe runs in a child, because only a real Bun deadline shows that
// onTestFinished still runs when the awaited step never settles. It loads the
// step timings and nothing else of the backend, and its run has no deadline
// here: it ends by itself, and one that hangs is stopped with this test.
test("step timings report through Bun's deadline hook and stay silent on success", async () => {
  const stop = new AbortController();
  onTestFinished(() => stop.abort());
  for (const outcome of ["deadline", "passed"]) {
    let exitCode = 0;
    const result = await shell
      .runCommand(
        process.execPath,
        ["test", path.join(import.meta.dir, "../testing/step-timings-probe.ts"), "--parallel=1"],
        {
          cwd: import.meta.dir,
          env: { ...process.env, ORKESTRATOR_STEP_TIMINGS_PROBE: outcome },
          signal: stop.signal,
          timeoutMs: 0,
        },
      )
      .catch((error: unknown) => {
        if (!(error instanceof shell.CommandFailedError) || error.timedOut) throw error;
        exitCode = error.exitCode ?? -1;
        return { stdout: error.stdout, stderr: error.message };
      });
    const { stdout, stderr } = result;
    const output = stdout + stderr;
    expect(exitCode).toBe(outcome === "deadline" ? 1 : 0);
    if (outcome === "deadline") {
      expect(output).toContain("waiting on #2 probe stalled");
      expect(output).toMatch(/#1 ok \d+ ms probe completed/);
      expect(output).toMatch(/#2 WAITING \d+ ms probe stalled/);
      expect(output.match(/\[step timings\]/g)).toHaveLength(1);
    } else {
      expect(output).toMatch(/^ 1 pass$/m);
      expect(output).not.toContain("[step timings]");
    }
  }
});

test("container Git quotes arguments, selects /workspace and rejects stopped runtimes", async () => {
  const environment = {
    environmentType: "containerized" as const,
    worktreePath: undefined,
    containerId: "container",
    status: "running" as const,
  };
  const run = spyOn(shell, "runCommand").mockResolvedValue({ stdout: "result", stderr: "" });
  try {
    expect(
      await diffBaseGitForEnvironment(environment)(["log", "refs/heads/it's-main", "$(touch bad)"]),
    ).toBe("result");
    expect(run).toHaveBeenCalledWith(
      "docker",
      [
        "exec",
        "container",
        "bash",
        "-lc",
        `cd /workspace && git 'log' 'refs/heads/it'"'"'s-main' '$(touch bad)'`,
      ],
      { timeoutMs: 30_000, redactValues: undefined, signal: undefined },
    );
    expect(() => diffBaseGitForEnvironment({ ...environment, status: "stopped" })).toThrow(
      "Start the environment",
    );
    expect(() => diffBaseGitForEnvironment({ ...environment, containerId: null })).toThrow(
      "Start the environment",
    );
  } finally {
    run.mockRestore();
  }
});
