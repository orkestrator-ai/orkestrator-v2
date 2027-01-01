import { afterEach, describe, expect, mock, spyOn, test } from "bun:test";
import { BackendRuntime } from "../backend-runtime.js";
import { createHash } from "node:crypto";
import { existsSync, promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  REVIEW_PACKAGE_FORMAT,
  type ReviewPackage,
  type ReviewPackageReference,
  type ReviewValidationRun,
} from "@orkestrator/protocol/review-workflow";
import type { CommandContext } from "./context.js";
import {
  createPipelineEnvironmentGit,
  createEnvironmentCommandRunner,
  createGitEnvironmentCommandRunner,
  generateReviewPackage,
  validationCommandCwd,
  parseGitPorcelainPaths,
  parseReviewArtifactStatOutput,
  REVIEW_ARTIFACT_STAT_SCRIPT,
  type ReviewArtifactSizes,
  statEnvironmentReviewArtifacts,
  writeContainerReviewPackage,
  writeEnvironmentReviewPackage,
} from "./review.js";
import { createCommandRegistry } from "./registry.js";
import { VALIDATION_FAILURE_CLASSIFIER_SCRIPT } from "../validation-failure-classifier.js";
import { StorageService } from "../storage/service.js";
import { EnvironmentUnavailableError } from "../workspace-code-rewind.js";
import { parsePrDetectionOutput } from "./review.js";
import { captureLogs } from "@orkestrator/protocol/testing/log-capture";
import { loseBunExitEvents } from "@orkestrator/protocol/testing/lost-exit";
import { runCommand } from "../command-capture.js";
import { configureLogger } from "@orkestrator/protocol/logger";
import * as shell from "../shell.js";
import { validationStallReason } from "../build-pipeline/validation-stall.js";
import { CHANGED_TESTS_NOTE_NO_PLAN } from "@orkestrator/protocol/validation-report";

const temporaryDirectories: string[] = [];
const digestOf = (text: string) => createHash("sha256").update(text).digest("hex");

test("unusable PR diagnostics retain counts without prompt-derived branch names", () => {
  const logs = captureLogs();
  configureLogger({ level: "debug" });
  try {
    expect(() => parsePrDetectionOutput("[{}]", "PRIVATE-PROMPT-BRANCH")).toThrow(
      "Failed to parse",
    );
    expect(
      logs.records().find((entry) => entry.event === "gh.pr-list-unparseable")?.fields,
    ).toEqual({ outputChars: 4, candidates: 0 });
    expect(logs.lines.join("\n")).not.toContain("PRIVATE-PROMPT-BRANCH");
  } finally {
    logs.restore();
  }
});

function packageFixture(): ReviewPackage {
  return {
    format: REVIEW_PACKAGE_FORMAT,
    id: "package-1",
    round: 1,
    preparedAt: "2026-08-31T00:00:00.000Z",
    targetBranch: "main",
    baseRef: "0".repeat(40),
    headRef: "1".repeat(40),
    commit: null,
    diffCommand: `git diff ${"0".repeat(40)}...${"1".repeat(40)}`,
    changedFiles: [],
    validation: [],
    uncommittedFiles: [],
    limitations: [],
  };
}

async function git(cwd: string, ...args: string[]): Promise<void> {
  const process = Bun.spawn(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
  const exitCode = await process.exited;
  if (exitCode !== 0) {
    throw new Error(await new Response(process.stderr).text());
  }
}

afterEach(async () => {
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((directory) => fs.rm(directory, { recursive: true, force: true })),
  );
});

/** A local environment whose worktree holds one commit on `origin/main`. */
async function reviewEnvironment(): Promise<{ worktree: string; storage: StorageService }> {
  const root = await fs.mkdtemp(path.join(tmpdir(), "orkestrator-review-package-"));
  temporaryDirectories.push(root);
  const worktree = path.join(root, "worktree");
  await fs.mkdir(worktree);
  await git(worktree, "init", "--initial-branch=main");
  await git(worktree, "config", "user.email", "test@example.com");
  await git(worktree, "config", "user.name", "Test User");
  await fs.writeFile(path.join(worktree, "tracked.txt"), "committed\n");
  await git(worktree, "add", "tracked.txt");
  await git(worktree, "commit", "-m", "feat: base");
  await git(worktree, "update-ref", "refs/remotes/origin/main", "HEAD");

  const storage = new StorageService(path.join(root, "data"));
  await storage.init();
  await storage.addEnvironment({
    id: "env-1",
    projectId: "project-1",
    name: "review",
    branch: "main",
    containerId: null,
    status: "running",
    prUrl: null,
    prState: null,
    hasMergeConflicts: null,
    createdAt: new Date(0).toISOString(),
    networkAccessMode: "full",
    order: 0,
    environmentType: "local",
    worktreePath: worktree,
    setupScriptsComplete: true,
  });
  return { worktree, storage };
}

const ARTIFACT_DIRECTORY = ".orkestrator/review-artifacts/package-1";

async function writeValidationArtifacts(
  worktree: string,
  stdout: string,
  stderr: string,
): Promise<void> {
  await fs.mkdir(path.join(worktree, ARTIFACT_DIRECTORY), { recursive: true });
  await fs.writeFile(path.join(worktree, ARTIFACT_DIRECTORY, "validation-01.stdout.txt"), stdout);
  await fs.writeFile(path.join(worktree, ARTIFACT_DIRECTORY, "validation-01.stderr.txt"), stderr);
}

function validationEntry(overrides: Record<string, unknown> = {}) {
  return {
    command: "bun test",
    status: "passed" as const,
    exitCode: 0,
    stdoutPath: `${ARTIFACT_DIRECTORY}/validation-01.stdout.txt`,
    stderrPath: `${ARTIFACT_DIRECTORY}/validation-01.stderr.txt`,
    durationMs: 1_500,
    limitation: null,
    ...overrides,
  };
}

describe("generateReviewPackage", () => {
  test("retries timed-out review package status without fsmonitor", async () => {
    const { worktree, storage } = await reviewEnvironment();
    const runtime = new BackendRuntime({ emit: () => undefined });
    const original = shell.runCommand;
    const calls: string[][] = [];
    const spy = spyOn(shell, "runCommand").mockImplementation(
      async (command, args = [], options) => {
        if (command === "git" && args.includes("status")) {
          calls.push(args);
          if (calls.length === 1) throw new shell.CommandFailedError("timeout", { timedOut: true });
        }
        return original(command, args, options);
      },
    );
    try {
      await fs.writeFile(path.join(worktree, "untracked.txt"), "new\n");
      const reference = await generateReviewPackage(
        "env-1",
        "timeout-package",
        1,
        "main",
        [],
        [{ path: "untracked.txt", reason: "Left behind." }],
        [],
        { storage, runtime } as never,
      );
      expect(calls).toHaveLength(2);
      expect(calls[1]).toEqual(["-c", "core.fsmonitor=false", ...calls[0]!]);
      const written = JSON.parse(
        await fs.readFile(path.join(worktree, reference.filePath), "utf8"),
      ) as ReviewPackage;
      expect(written.uncommittedFiles).toEqual([{ path: "untracked.txt", reason: "Left behind." }]);
    } finally {
      spy.mockRestore();
      runtime.shutdown();
    }
  });

  test("records remaining worktree changes instead of failing the package", async () => {
    const { worktree, storage } = await reviewEnvironment();
    await fs.writeFile(path.join(worktree, "tracked.txt"), "modified\n");
    await fs.writeFile(path.join(worktree, "untracked.txt"), "new\n");

    const reference = await generateReviewPackage(
      "env-1",
      "package-1",
      1,
      "main",
      [],
      [
        { path: "tracked.txt", reason: "Left behind." },
        { path: "untracked.txt", reason: "Left behind." },
      ],
      ["The worktree is not clean."],
      { storage, runtime: new BackendRuntime({ emit: () => undefined }) } as never,
    );
    const written = JSON.parse(
      await fs.readFile(path.join(worktree, reference.filePath), "utf8"),
    ) as ReviewPackage;
    expect(written.uncommittedFiles).toEqual([
      { path: "tracked.txt", reason: "Left behind." },
      { path: "untracked.txt", reason: "Left behind." },
    ]);
  });

  test("pins the range and points at validation artifacts without reading file bytes", async () => {
    const { worktree, storage } = await reviewEnvironment();
    await fs.writeFile(path.join(worktree, "tracked.txt"), "modified\n");
    await fs.writeFile(path.join(worktree, "added.ts"), "export const value = 1;\n");
    await git(worktree, "add", "tracked.txt", "added.ts");
    await git(worktree, "commit", "-m", "feat: change");
    await writeValidationArtifacts(worktree, "1 pass\n", "");

    const reference = await generateReviewPackage(
      "env-1",
      "package-1",
      1,
      "main",
      [validationEntry()],
      [],
      [],
      { storage, runtime: new BackendRuntime({ emit: () => undefined }) } as never,
    );

    expect(reference.changedFileCount).toBe(2);
    expect(reference).not.toHaveProperty("diffCharacters");

    const written = JSON.parse(
      await fs.readFile(path.join(worktree, reference.filePath), "utf8"),
    ) as ReviewPackage;
    expect(written.format).toBe(REVIEW_PACKAGE_FORMAT);
    expect(written.baseRef).toMatch(/^[a-f0-9]{40}$/);
    expect(written.headRef).toMatch(/^[a-f0-9]{40}$/);
    expect(written.baseRef).not.toBe(written.headRef);
    expect(written.diffCommand).toContain(`${written.baseRef}...${written.headRef}`);
    expect(written.commit).toEqual({ sha: written.headRef, subject: "feat: change" });
    expect(written.changedFiles).toEqual([
      { path: "added.ts", status: "A" },
      { path: "tracked.txt", status: "M" },
    ]);
    expect(written.validation[0]).toMatchObject({
      command: "bun test",
      status: "passed",
      exitCode: 0,
      stdoutPath: `${ARTIFACT_DIRECTORY}/validation-01.stdout.txt`,
      stderrPath: `${ARTIFACT_DIRECTORY}/validation-01.stderr.txt`,
      stdoutBytes: "1 pass\n".length,
      stderrBytes: 0,
      durationMs: 1_500,
    });

    // The point of the change: no diff text and no file contents travel in the
    // package, so its size no longer tracks the size of the change.
    const serialized = JSON.stringify(written);
    expect(serialized).not.toContain("export const value");
    expect(serialized).not.toContain("diff --git");
  });

  test("records a skipped command without pointing at artifacts it never wrote", async () => {
    const { worktree, storage } = await reviewEnvironment();
    await fs.writeFile(path.join(worktree, "tracked.txt"), "modified\n");
    await git(worktree, "commit", "-am", "feat: change");

    const reference = await generateReviewPackage(
      "env-1",
      "package-1",
      1,
      "main",
      [
        validationEntry({
          status: "skipped",
          exitCode: null,
          stdoutPath: null,
          stderrPath: null,
          limitation: "No browser runner in this environment.",
        }),
      ],
      [],
      [],
      { storage, runtime: new BackendRuntime({ emit: () => undefined }) } as never,
    );

    const written = JSON.parse(
      await fs.readFile(path.join(worktree, reference.filePath), "utf8"),
    ) as ReviewPackage;
    expect(written.validation[0]).toMatchObject({
      status: "skipped",
      stdoutPath: null,
      stderrPath: null,
      stdoutBytes: 0,
      stderrBytes: 0,
      limitation: "No browser runner in this environment.",
    });
  });

  test("refuses to publish a package whose validation artifact is missing", async () => {
    const { worktree, storage } = await reviewEnvironment();
    await fs.writeFile(path.join(worktree, "tracked.txt"), "modified\n");
    await git(worktree, "commit", "-am", "feat: change");
    await fs.mkdir(path.join(worktree, ARTIFACT_DIRECTORY), { recursive: true });
    await fs.writeFile(
      path.join(worktree, ARTIFACT_DIRECTORY, "validation-01.stdout.txt"),
      "1 pass\n",
    );

    await expect(
      generateReviewPackage("env-1", "package-1", 1, "main", [validationEntry()], [], [], {
        storage,
        runtime: new BackendRuntime({ emit: () => undefined }),
      } as never),
    ).rejects.toThrow("was not written by preparation");
  });

  test("refuses a validation artifact that resolves outside the workspace", async () => {
    const { worktree, storage } = await reviewEnvironment();
    await fs.writeFile(path.join(worktree, "tracked.txt"), "modified\n");
    await git(worktree, "commit", "-am", "feat: change");
    const outside = path.join(worktree, "..", "outside.txt");
    await fs.writeFile(outside, "secret\n");
    await fs.mkdir(path.join(worktree, ARTIFACT_DIRECTORY), { recursive: true });
    await fs.writeFile(
      path.join(worktree, ARTIFACT_DIRECTORY, "validation-01.stdout.txt"),
      "1 pass\n",
    );
    await fs.symlink(outside, path.join(worktree, ARTIFACT_DIRECTORY, "validation-01.stderr.txt"));

    await expect(
      generateReviewPackage("env-1", "package-1", 1, "main", [validationEntry()], [], [], {
        storage,
        runtime: new BackendRuntime({ emit: () => undefined }),
      } as never),
    ).rejects.toThrow("escapes the environment worktree");
  });

  test("keeps validation drift that is no longer dirty when the package is sealed", async () => {
    const { worktree, storage } = await reviewEnvironment();

    const reference = await generateReviewPackage(
      "env-1",
      "package-1",
      1,
      "main",
      [],
      [{ path: "source.txt", reason: "Changed since the review snapshot" }],
      [],
      { storage, runtime: new BackendRuntime({ emit: () => undefined }) } as never,
    );
    const written = JSON.parse(
      await fs.readFile(path.join(worktree, reference.filePath), "utf8"),
    ) as ReviewPackage;
    expect(written.uncommittedFiles).toEqual([
      { path: "source.txt", reason: "Changed during validation and no longer present" },
    ]);
  });

  test("records both paths of an uncommitted rename", async () => {
    const { worktree, storage } = await reviewEnvironment();
    await git(worktree, "mv", "tracked.txt", "renamed.txt");

    const reference = await generateReviewPackage("env-1", "package-1", 1, "main", [], [], [], {
      storage,
      runtime: new BackendRuntime({ emit: () => undefined }),
    } as never);
    const written = JSON.parse(
      await fs.readFile(path.join(worktree, reference.filePath), "utf8"),
    ) as ReviewPackage;
    expect(written.uncommittedFiles.map((note) => note.path)).toEqual([
      "renamed.txt",
      "tracked.txt",
    ]);
  });

  test("records a limitation when sealed uncommitted files exceed the evidence bound", async () => {
    const { worktree, storage } = await reviewEnvironment();
    const notes = Array.from({ length: 1025 }, (_, index) => ({
      path: `drift-${String(index).padStart(4, "0")}.txt`,
      reason: "Changed since the review snapshot",
    }));

    const reference = await generateReviewPackage("env-1", "package-1", 1, "main", [], notes, [], {
      storage,
      runtime: new BackendRuntime({ emit: () => undefined }),
    } as never);
    const written = JSON.parse(
      await fs.readFile(path.join(worktree, reference.filePath), "utf8"),
    ) as ReviewPackage;
    expect(written.uncommittedFiles).toHaveLength(1024);
    expect(written.uncommittedFiles[0]).toEqual({
      path: "drift-0000.txt",
      reason: "Changed during validation and no longer present",
    });
    expect(written.uncommittedFiles.at(-1)?.path).toBe("drift-1023.txt");
    expect(written.limitations).toEqual([
      "Uncommitted file list was truncated; 1 additional paths observed during validation were omitted",
    ]);
  });

  test("refuses a command that ran but names no verified artifacts", async () => {
    const { worktree, storage } = await reviewEnvironment();
    await fs.writeFile(path.join(worktree, "tracked.txt"), "modified\n");
    await git(worktree, "commit", "-am", "feat: change");
    await writeValidationArtifacts(worktree, "1 pass\n", "");

    // Only an entry carrying both paths is stat'ed, so a half-populated entry
    // would otherwise reach the package with a path nothing verified and a null
    // beside it. The guard has to reject it rather than publish either.
    for (const overrides of [
      { stdoutPath: null, stderrPath: null },
      { stderrPath: null },
      { stdoutPath: null },
    ]) {
      await expect(
        generateReviewPackage(
          "env-1",
          "package-1",
          1,
          "main",
          [validationEntry(overrides)],
          [],
          [],
          { storage, runtime: new BackendRuntime({ emit: () => undefined }) } as never,
        ),
      ).rejects.toThrow("Review package failed runtime validation");
    }
  });
});

describe("parseGitPorcelainPaths", () => {
  test("records rename and copy destinations from NUL porcelain pairs", () => {
    expect(parseGitPorcelainPaths("R  old.txt\0new.txt\0")).toEqual(["old.txt", "new.txt"]);
    expect(parseGitPorcelainPaths("C  src.txt\0copy.txt\0")).toEqual(["src.txt", "copy.txt"]);
    expect(parseGitPorcelainPaths(" M file.txt\0")).toEqual(["file.txt"]);
  });

  test("rejects a rename pair that is missing its destination", () => {
    expect(() => parseGitPorcelainPaths("R  old.txt\0")).toThrow(
      "Git returned malformed renamed worktree status",
    );
  });
});

describe("parseReviewArtifactStatOutput", () => {
  const stdoutPath = `${ARTIFACT_DIRECTORY}/validation-01.stdout.txt`;

  test("reads sizes for every reported artifact", () => {
    const sizes = parseReviewArtifactStatOutput(
      `file\t/workspace/${stdoutPath}\t42\t${stdoutPath}\n`,
      [stdoutPath],
    );
    expect(sizes.get(stdoutPath)).toBe(42);
  });

  test("rejects missing, unreported, and escaping artifacts", () => {
    expect(() =>
      parseReviewArtifactStatOutput(`missing\t\t\t${stdoutPath}\n`, [stdoutPath]),
    ).toThrow("was not written by preparation");
    expect(() => parseReviewArtifactStatOutput("", [stdoutPath])).toThrow(
      "was not written by preparation",
    );
    // Outside the workspace and inside-but-symlinked are different mistakes and
    // a retrying agent fixes them differently.
    expect(() =>
      parseReviewArtifactStatOutput(`file\t/etc/passwd\t42\t${stdoutPath}\n`, [stdoutPath]),
    ).toThrow("escapes the environment worktree");
    expect(() =>
      parseReviewArtifactStatOutput(`file\t/workspace/elsewhere.txt\t42\t${stdoutPath}\n`, [
        stdoutPath,
      ]),
    ).toThrow("must not traverse symbolic links");
    expect(() =>
      parseReviewArtifactStatOutput(`file\t/workspace/${stdoutPath}\tnope\t${stdoutPath}\n`, [
        stdoutPath,
      ]),
    ).toThrow("size could not be read");
  });
});

describe("statEnvironmentReviewArtifacts in a container", () => {
  const stdoutPath = `${ARTIFACT_DIRECTORY}/validation-01.stdout.txt`;
  const stderrPath = `${ARTIFACT_DIRECTORY}/validation-01.stderr.txt`;
  const containerEnvironment = {
    id: "env-1",
    environmentType: "container",
    containerId: "container-1",
  } as never;

  /**
   * A workspace the real stat script can run against.
   *
   * The script and the parser both hardcode `/workspace`, so the root is
   * relocated on the way in and restored on the way out. Everything between —
   * the `-f` test, `realpath`, `wc -c`, and the tab-separated `printf` — is the
   * shipped script under a real shell, which is the half a stubbed runner
   * cannot cover.
   */
  async function statInWorkspace(
    build: (root: string) => Promise<void>,
    relativePaths: string[],
  ): Promise<{ sizes: ReviewArtifactSizes; calls: Array<{ command: string; args: string[] }> }> {
    const base = await fs.mkdtemp(path.join(tmpdir(), "orkestrator-review-container-"));
    temporaryDirectories.push(base);
    await fs.mkdir(path.join(base, "workspace"));
    // `realpath` in the script reports the resolved root, so the substitution
    // has to start from the resolved root too or every path looks relocated.
    const root = await fs.realpath(path.join(base, "workspace"));
    await build(root);

    const calls: Array<{ command: string; args: string[] }> = [];
    const sizes = await statEnvironmentReviewArtifacts(
      containerEnvironment,
      async (command, args) => {
        calls.push({ command, args });
        const child = Bun.spawn(["sh", ...args.map((arg) => arg.replace("/workspace", root))], {
          stdout: "pipe",
          stderr: "pipe",
        });
        const output = await new Response(child.stdout).text();
        expect(await child.exited).toBe(0);
        return output.replaceAll(root, "/workspace");
      },
      relativePaths,
    );
    return { sizes, calls };
  }

  test("sends one argv-quoted command and reads back what the shell printed", async () => {
    const { sizes, calls } = await statInWorkspace(
      async (root) => {
        await fs.mkdir(path.join(root, ARTIFACT_DIRECTORY), { recursive: true });
        await fs.writeFile(path.join(root, stdoutPath), "1 pass\n");
        await fs.writeFile(path.join(root, stderrPath), "warn\n");
      },
      [stdoutPath, stderrPath],
    );

    // One command for the whole round, with every path passed as an argument
    // rather than interpolated into the script.
    expect(calls).toHaveLength(1);
    expect(calls[0]!.command).toBe("sh");
    expect(calls[0]!.args).toEqual([
      "-c",
      REVIEW_ARTIFACT_STAT_SCRIPT,
      "sh",
      stdoutPath,
      stderrPath,
    ]);
    expect(sizes.get(stdoutPath)).toBe("1 pass\n".length);
    expect(sizes.get(stderrPath)).toBe("warn\n".length);
  });

  test("reports a path the shell never wrote as a preparation failure", async () => {
    await expect(
      statInWorkspace(
        async (root) => {
          await fs.mkdir(path.join(root, ARTIFACT_DIRECTORY), { recursive: true });
          await fs.writeFile(path.join(root, stdoutPath), "1 pass\n");
        },
        [stdoutPath, stderrPath],
      ),
    ).rejects.toThrow(`Review artifact was not written by preparation: ${stderrPath}`);
  });

  test("refuses artifacts the shell resolved outside the workspace or through a symlink", async () => {
    await expect(
      statInWorkspace(
        async (root) => {
          await fs.mkdir(path.join(root, ARTIFACT_DIRECTORY), { recursive: true });
          await fs.writeFile(path.join(root, stdoutPath), "1 pass\n");
          const outside = path.join(root, "..", "outside.txt");
          await fs.writeFile(outside, "secret\n");
          await fs.symlink(outside, path.join(root, stderrPath));
        },
        [stdoutPath, stderrPath],
      ),
    ).rejects.toThrow("escapes the environment worktree");

    await expect(
      statInWorkspace(
        async (root) => {
          await fs.mkdir(path.join(root, ARTIFACT_DIRECTORY), { recursive: true });
          await fs.writeFile(path.join(root, stdoutPath), "1 pass\n");
          await fs.writeFile(path.join(root, ARTIFACT_DIRECTORY, "elsewhere.txt"), "moved\n");
          await fs.symlink(
            path.join(root, ARTIFACT_DIRECTORY, "elsewhere.txt"),
            path.join(root, stderrPath),
          );
        },
        [stdoutPath, stderrPath],
      ),
    ).rejects.toThrow("must not traverse symbolic links");
  });

  test("asks the environment nothing when the round ran no commands", async () => {
    const calls: Array<{ command: string; args: string[] }> = [];
    const sizes = await statEnvironmentReviewArtifacts(
      containerEnvironment,
      async (command, args) => {
        calls.push({ command, args });
        return "";
      },
      [],
    );
    expect(sizes.size).toBe(0);
    expect(calls).toHaveLength(0);
  });
});

describe("container review package publication", () => {
  const container = {
    id: "env-1",
    environmentType: "container",
    containerId: "container-1",
  } as never;

  test("wires docker publication and delivers the package on stdin", async () => {
    const calls: unknown[][] = [];
    let stdin: string | Buffer | undefined;
    const run = ((command: string, args: string[], options: { stdin?: string | Buffer }) => {
      calls.push([command, args]);
      stdin = options.stdin;
      return Promise.resolve({ stdout: "", stderr: "" });
    }) as never;
    const runnerCalls: Array<{ command: string; args: string[] }> = [];
    const reference = await writeEnvironmentReviewPackage(
      container,
      async (command, args) => {
        runnerCalls.push({ command, args });
        return "";
      },
      packageFixture(),
      { run, timeoutMs: 1_000 },
    );

    expect(calls[0]?.[0]).toBe("docker");
    expect(calls[0]?.[1]).toEqual(
      expect.arrayContaining(["exec", "-i", "container-1", "overwrite"]),
    );
    expect(Buffer.from(String(stdin), "base64").byteLength).toBe(reference.bytes);
    expect(runnerCalls.some((call) => call.command === "git")).toBe(true);
    expect(runnerCalls.some((call) => call.command === "chmod")).toBe(false);
  });

  const running =
    (script: string): typeof runCommand =>
    (_command, _args, options) =>
      runCommand("sh", ["-c", script], options);

  test("reports the helper's own diagnostic", async () => {
    await expect(
      writeContainerReviewPackage(
        running("cat >/dev/null; printf ENOSPC >&2; exit 76"),
        "c1",
        "dir",
        "file",
        Buffer.from("x"),
      ),
    ).rejects.toThrow("exited with 76: ENOSPC");
  });

  test("times out a wedged helper and refuses publication when Git exclusion fails", async () => {
    await expect(
      writeContainerReviewPackage(
        running("exec sleep 30"),
        "c1",
        "dir",
        "file",
        Buffer.from("x"),
        50,
      ),
    ).rejects.toThrow("timed out");

    const run = mock(() => Promise.resolve({ stdout: "", stderr: "" }));
    await expect(
      writeEnvironmentReviewPackage(
        container,
        async (command) => {
          if (command === "git") throw new Error("not ignored");
          return "";
        },
        packageFixture(),
        { run: run as never },
      ),
    ).rejects.toThrow("not Git-excluded");
    expect(run).not.toHaveBeenCalled();
  });

  test("a lost completion event fails the write at its deadline", async () => {
    const restore = loseBunExitEvents();
    try {
      await expect(
        writeContainerReviewPackage(
          running("cat >/dev/null"),
          "c1",
          "dir",
          "file",
          Buffer.from("x"),
          200,
        ),
      ).rejects.toThrow("timed out");
    } finally {
      restore();
    }
  });
});

describe("pipeline environment Git wiring", () => {
  test.each(["local", "containerized"] as const)(
    "resolves %s environments, reserves the runner and uses its worktree",
    async (environmentType) => {
      const environment = {
        id: "git-env",
        environmentType,
        worktreePath: "/tmp/pipeline-worktree",
        containerId: "container-git",
      } as Awaited<ReturnType<StorageService["getEnvironment"]>>;
      const events: string[] = [];
      const fence = {
        beginMutation: (id: string) => {
          events.push(`begin:${id}`);
          return () => {
            events.push("release");
          };
        },
      };
      const execute = mock(async () => {
        events.push("git");
        return { stdout: "head-sha\n", stderr: "", exitCode: 0 };
      });
      const lookup = mock(async () => environment);
      const git = createPipelineEnvironmentGit({ getEnvironment: lookup }, fence, (env, guard) =>
        createEnvironmentCommandRunner(env, guard, undefined, undefined, execute),
      );
      expect(await git("git-env", ["rev-parse", "HEAD"])).toBe("head-sha\n");
      expect(lookup).toHaveBeenCalledWith("git-env");
      expect(events).toEqual(["begin:git-env", "git", "release"]);
      if (environmentType === "local") {
        expect(execute).toHaveBeenCalledWith("git", ["rev-parse", "HEAD"], {
          cwd: "/tmp/pipeline-worktree",
          timeoutMs: 60_000,
          env: undefined,
        });
      } else {
        expect(execute).toHaveBeenCalledWith(
          "docker",
          ["exec", "-w", "/workspace", "container-git", "git", "rev-parse", "HEAD"],
          { timeoutMs: 60_000 },
        );
      }
      execute.mockImplementationOnce(async () => {
        throw new Error("runner failed");
      });
      await expect(git("git-env", ["status", "--porcelain"])).rejects.toThrow("runner failed");
      expect(events.at(-1)).toBe("release");
    },
  );

  test("says why a container environment cannot run Git, instead of Docker's text", async () => {
    const container = {
      id: "git-env",
      environmentType: "containerized",
      worktreePath: "/tmp/pipeline-worktree",
      containerId: "container-git",
    } as Awaited<ReturnType<StorageService["getEnvironment"]>>;
    const local = { ...container!, environmentType: "local" as const };
    const refusal = new shell.CommandFailedError(
      "Error response from daemon: Container 0123abcd is paused, unpause the container before exec",
      { exitCode: 1 },
    );
    const timeout = new shell.CommandFailedError("", { timedOut: true });
    let failure: Error = refusal;
    let status: () => Promise<string> = async () => "paused";
    const readStatus = mock((id: string) => {
      expect(id).toBe("container-git");
      return status();
    });
    const gitFor = (environment: typeof container) =>
      createPipelineEnvironmentGit(
        { getEnvironment: async () => environment },
        { beginMutation: () => () => {} },
        (env, guard) =>
          createEnvironmentCommandRunner(env, guard, undefined, undefined, async () => {
            throw failure;
          }),
        readStatus,
      );
    const git = gitFor(container);

    const paused = await git("git-env", ["rev-parse", "HEAD"]).catch((error: unknown) => error);
    expect(paused).toBeInstanceOf(EnvironmentUnavailableError);
    expect((paused as Error).message).toBe(
      "The environment's container is paused. Unpause it, then try again.",
    );
    expect((paused as Error).cause).toBe(refusal);
    for (const state of ["exited", "created", "dead", "restarting"]) {
      status = async () => state;
      await expect(git("git-env", ["status"])).rejects.toThrow(
        "The environment's container is not running. Start the environment, then try again.",
      );
    }
    for (const inspectFailure of [
      new shell.CommandFailedError("", { timedOut: true }),
      new shell.CommandFailedError("Cannot connect to the Docker daemon", { exitCode: 1 }),
      new shell.CommandFailedError("Error: No such object: container-git", { exitCode: 1 }),
    ]) {
      status = async () => {
        throw inspectFailure;
      };
      const unavailable = await git("git-env", ["status"]).catch((error: unknown) => error);
      expect(unavailable).toBeInstanceOf(EnvironmentUnavailableError);
      expect((unavailable as Error).message).toBe(
        "The environment's container status could not be checked. Check that Docker is running and the environment is available, then try again.",
      );
      expect((unavailable as Error).message).not.toContain("could not be found");
      expect((unavailable as Error).cause).toBe(refusal);
    }

    // A running container's failure is Git's own answer, kept as it is.
    status = async () => "running";
    await expect(git("git-env", ["status"])).rejects.toBe(refusal);
    // A timeout or a local worktree never asks Docker.
    readStatus.mockClear();
    failure = timeout;
    await expect(git("git-env", ["status"])).rejects.toBe(timeout);
    failure = refusal;
    await expect(gitFor(local)("git-env", ["status"])).rejects.toBe(refusal);
    expect(readStatus).not.toHaveBeenCalled();
  });

  test("refuses a missing environment before creating a runner", async () => {
    const runner = mock(createGitEnvironmentCommandRunner);
    const git = createPipelineEnvironmentGit(
      { getEnvironment: async () => null },
      { beginMutation: () => () => {} },
      runner,
    );
    await expect(git("missing", ["status"])).rejects.toThrow("Environment not found");
    expect(runner).not.toHaveBeenCalled();
  });
});

test("validation command cwd decodes shell quoted prefixes", () => {
  expect(validationCommandCwd("cd 'apps/backend' && bun test")).toBe("apps/backend");
  expect(validationCommandCwd(`cd 'a'"'"'b directory' && bun test`)).toBe("a'b directory");
  expect(validationCommandCwd("bun test")).toBe(".");
});

test("sealed triage includes incomplete commands with no artifacts", async () => {
  const { worktree, storage } = await reviewEnvironment();
  const runtime = new BackendRuntime({ emit: () => undefined });
  await fs.writeFile(path.join(worktree, "a.test.ts"), 'test("already failing", () => {});');
  await git(worktree, "add", "a.test.ts");
  await git(worktree, "commit", "-m", "base test");
  await git(worktree, "update-ref", "refs/remotes/origin/main", "HEAD");
  await writeValidationArtifacts(worktree, "a.test.ts:\n(fail) already failing\n 1 fail\n", "");
  try {
    const reference = await generateReviewPackage(
      "env-1",
      "package-1",
      1,
      "main",
      [
        validationEntry({ status: "failed", exitCode: 1 }),
        validationEntry({
          command: "never started",
          status: "incomplete",
          exitCode: null,
          stdoutPath: null,
          stderrPath: null,
          limitation: "Never started",
        }),
      ],
      [],
      [],
      { storage, runtime, appRoot: "/missing-app", resourceRoot: "/missing-resources" } as never,
    );
    const written = JSON.parse(
      await fs.readFile(path.join(worktree, reference.filePath), "utf8"),
    ) as ReviewPackage;
    expect(written.failureTriage!.commands).toHaveLength(2);
    expect(written.failureTriage!.commands[1]).toMatchObject({
      command: "never started",
      unattributed: true,
    });
    expect(reference.failureSummary).toMatchObject({ unrelated: 1, unattributedCommands: 1 });
    // No plan: the report says why it has no changed-tests result.
    expect(written.validationReport).toMatchObject({
      changedTests: [],
      changedTestsNote: CHANGED_TESTS_NOTE_NO_PLAN,
      unexplainedCommands: ["never started"],
    });
    expect(
      validationStallReason({ reviewPackage: reference, iteration: 0 }, [
        { id: "criterion", status: "passed", evidence: "done" },
      ]),
    ).toBeNull();
  } finally {
    runtime.shutdown();
  }
});

// A failing unrelated suite used to bury whether the change's own tests passed.
test("the sealed package reports the changed tests on their own and labels each failure", async () => {
  const { worktree, storage } = await reviewEnvironment();
  const runtime = new BackendRuntime({ emit: () => undefined });
  await fs.writeFile(path.join(worktree, "a.test.ts"), 'test("already failing", () => {});');
  await git(worktree, "add", "a.test.ts");
  await git(worktree, "commit", "-m", "base test");
  await git(worktree, "update-ref", "refs/remotes/origin/main", "HEAD");
  await writeValidationArtifacts(worktree, "pairing passed\n", "");
  await fs.writeFile(
    path.join(worktree, ARTIFACT_DIRECTORY, "validation-02.stdout.txt"),
    "a.test.ts:\n(fail) already failing\n 1 fail\n",
  );
  await fs.writeFile(path.join(worktree, ARTIFACT_DIRECTORY, "validation-02.stderr.txt"), "");
  const head = Bun.spawnSync(["git", "rev-parse", "HEAD"], { cwd: worktree })
    .stdout.toString()
    .trim();
  const planned = (id: string, command: string, scope: "changed" | "general") => ({
    id,
    command,
    cwd: ".",
    dependsOn: [],
    resources: [],
    weight: 1 as const,
    timeoutMs: 60_000,
    scope,
  });
  try {
    const reference = await generateReviewPackage(
      "env-1",
      "package-1",
      1,
      "main",
      [
        validationEntry({ command: "cd . && bun test pairing.test.ts" }),
        validationEntry({
          command: "cd . && bun test",
          status: "failed",
          exitCode: 1,
          stdoutPath: `${ARTIFACT_DIRECTORY}/validation-02.stdout.txt`,
          stderrPath: `${ARTIFACT_DIRECTORY}/validation-02.stderr.txt`,
        }),
      ],
      [],
      [],
      { storage, runtime, appRoot: "/missing-app", resourceRoot: "/missing-resources" } as never,
      {
        validationPlan: {
          headRef: head,
          commands: [
            planned("changed", "bun test pairing.test.ts", "changed"),
            planned("suite", "bun test", "general"),
          ],
          limitations: [],
        },
      },
    );
    const written = JSON.parse(
      await fs.readFile(path.join(worktree, reference.filePath), "utf8"),
    ) as ReviewPackage;
    expect(written.validationReport!.changedTests).toEqual([
      { id: "changed", command: "cd . && bun test pairing.test.ts", status: "passed", exitCode: 0 },
    ]);
    expect(written.validationReport!.failures).toEqual([
      {
        command: "cd . && bun test",
        runner: "bun",
        file: "a.test.ts",
        name: "already failing",
        label: "unrelated",
      },
    ]);
    expect(written.validationReport!.mergeBase).toBe(written.failureTriage!.mergeBase);
  } finally {
    runtime.shutdown();
  }
});

test("the sealed package says why a failed check of the plan failed", async () => {
  const { worktree, storage } = await reviewEnvironment();
  const runtime = new BackendRuntime({ emit: () => undefined });
  await git(worktree, "update-ref", "refs/remotes/origin/main", "HEAD");
  await fs.writeFile(path.join(worktree, "added.ts"), "const unused = 1;\n");
  await git(worktree, "add", "added.ts");
  await git(worktree, "commit", "-m", "the change");
  await writeValidationArtifacts(worktree, "added.ts:1:7: error: unused variable\n", "");
  const head = Bun.spawnSync(["git", "rev-parse", "HEAD"], { cwd: worktree })
    .stdout.toString()
    .trim();
  const planned = (id: string, command: string) => ({
    id,
    command,
    cwd: ".",
    dependsOn: [],
    resources: [],
    weight: 1 as const,
    timeoutMs: 60_000,
    scope: "general" as const,
  });
  const failed = (command: string) => validationEntry({ command, status: "failed", exitCode: 1 });
  const { stdoutPath, stderrPath, durationMs } = validationEntry();
  try {
    const reference = await generateReviewPackage(
      "env-1",
      "package-1",
      1,
      "main",
      [failed("cd '.' && npm run lint"), failed("cd '.' && npm test")],
      [],
      [],
      { storage, runtime, appRoot: "/missing-app", resourceRoot: "/missing-resources" } as never,
      {
        validationPlan: {
          headRef: head,
          commands: [planned("lint", "npm run lint"), planned("suite", "npm test")],
          limitations: [],
        },
        failedChecks: [
          {
            key: "cd '.' && npm run lint",
            command: "npm run lint",
            cwd: ".",
            stdoutPath,
            stderrPath,
            stdoutSha256: digestOf("added.ts:1:7: error: unused variable\n"),
            stderrSha256: digestOf(""),
            durationMs,
          },
        ],
      },
    );
    const written = JSON.parse(
      await fs.readFile(path.join(worktree, reference.filePath), "utf8"),
    ) as ReviewPackage;
    const [lint, suite] = written.failureTriage!.commands;
    expect(lint).toMatchObject({
      command: "cd '.' && npm run lint",
      check: {
        cause: "change",
        tried: "Its error names `added.ts`, which this change added.",
        error: "added.ts:1:7: error: unused variable",
      },
    });
    // A suite is explained by the tests it names.
    expect(suite!.check).toBeUndefined();
  } finally {
    runtime.shutdown();
  }
});

/**
 * A change whose lint check failed, as its run recorded it. The planned command and
 * the one that ran in its place both note on `marker` that they ran.
 */
async function failedLint(executed?: string) {
  const { worktree, storage } = await reviewEnvironment();
  const runtime = new BackendRuntime({ emit: () => undefined });
  const marker = path.join(path.dirname(worktree), "marker");
  const says = "legacy.ts:1:7: error: unused variable\n";
  await fs.writeFile(path.join(worktree, "added.ts"), "export {};\n");
  await git(worktree, "add", "added.ts");
  await git(worktree, "commit", "-m", "the change");
  await writeValidationArtifacts(worktree, says, "");
  const headRef = Bun.spawnSync(["git", "rev-parse", "HEAD"], { cwd: worktree })
    .stdout.toString()
    .trim();
  const noting = (name: string) =>
    `echo ${name} >> '${marker}'; echo 'legacy.ts:1:7: error: unused variable'; exit 1`;
  const command = noting("planned");
  const { stdoutPath, stderrPath, durationMs } = validationEntry();
  const at = new Date(0).toISOString();
  const run: ReviewValidationRun = {
    id: "package-1",
    status: "completed",
    startedAt: at,
    completedAt: at,
    plan: {
      headRef,
      commands: [
        {
          id: "lint",
          command,
          cwd: ".",
          dependsOn: [],
          resources: [],
          weight: 1,
          timeoutMs: 60_000,
        },
      ],
      limitations: [],
    },
    results: [
      {
        id: "lint",
        command,
        ...(executed ? { executedCommand: noting(executed) } : {}),
        status: "failed",
        exitCode: 1,
        stdoutPath,
        stderrPath,
        stdoutBytes: says.length,
        stderrBytes: 0,
        stdoutSha256: digestOf(says),
        stderrSha256: digestOf(""),
        durationMs,
        limitation: null,
      },
    ],
  };
  const context = {
    storage,
    runtime,
    appRoot: "/missing-app",
    resourceRoot: "/missing-resources",
  } as unknown as CommandContext;
  const previous = process.env.ORKESTRATOR_TEST_SCHEDULER_DIR;
  process.env.ORKESTRATOR_TEST_SCHEDULER_DIR = path.join(path.dirname(worktree), "scheduler");
  return {
    run,
    /** What ran again, in order. */
    repeated: async () =>
      existsSync(marker) ? (await fs.readFile(marker, "utf8")).trim().split("\n") : [],
    async invoke(name: string, args: Record<string, unknown>) {
      const reference = (await createCommandRegistry().get(name)!(
        { environmentId: "env-1", round: 1, targetBranch: "main", ...args },
        context,
      )) as ReviewPackageReference;
      return JSON.parse(
        await fs.readFile(path.join(worktree, reference.filePath), "utf8"),
      ) as ReviewPackage;
    },
    done() {
      runtime.shutdown();
      if (previous === undefined) delete process.env.ORKESTRATOR_TEST_SCHEDULER_DIR;
      else process.env.ORKESTRATOR_TEST_SCHEDULER_DIR = previous;
    },
  };
}

test("a caller's own package metadata never runs a command, a recorded run's check does", async () => {
  const lint = await failedLint();
  try {
    const { plan, results } = lint.run;
    const [result] = results;
    const claimed = await lint.invoke("generate_review_package", {
      packageId: "package-1",
      preparation: {
        validation: [
          validationEntry({
            command: `cd '.' && ${result!.command}`,
            status: "failed",
            exitCode: 1,
            stdoutSha256: result!.stdoutSha256,
            stderrSha256: result!.stderrSha256,
          }),
        ],
        uncommittedFiles: [],
        limitations: [],
      },
      validationPlan: plan,
      expectedHead: plan.headRef,
      targetCi: false,
      checkIds: ["lint"],
      failedChecks: [{ key: "lint", command: result!.command, cwd: ".", durationMs: 1 }],
    });
    expect(claimed.failureTriage!.commands[0]!.check).toBeUndefined();
    expect(await lint.repeated()).toEqual([]);

    const sealed = await lint.invoke("seal_change_test_run", {
      run: lint.run,
      checkIds: ["lint"],
      additionalLimitations: [],
    });
    expect(sealed.failureTriage!.commands[0]!.check).toMatchObject({ cause: "target" });
    expect(await lint.repeated()).toEqual(["planned"]);
  } finally {
    lint.done();
  }
}, 30_000);

test("a check that another command stood in for is repeated as that command", async () => {
  const lint = await failedLint("stand-in");
  try {
    const seal = () =>
      lint.invoke("seal_change_test_run", {
        run: lint.run,
        checkIds: ["lint"],
        additionalLimitations: [],
      });
    const sealed = await seal();
    expect(sealed.failureTriage!.commands[0]).toMatchObject({
      command: `cd '.' && ${lint.run.plan.commands[0]!.command}`,
      check: { cause: "target" },
    });
    expect(await lint.repeated()).toEqual(["stand-in"]);
    // A record that only notes the swap does not say what to repeat.
    const [result] = lint.run.results;
    delete result!.executedCommand;
    result!.limitation = "Ran something in its place: the change does not touch it";
    expect((await seal()).failureTriage!.commands[0]!.check).toMatchObject({
      cause: "unclear",
      tried: expect.stringContaining("Another command ran in its place"),
    });
    expect(await lint.repeated()).toEqual(["stand-in"]);
  } finally {
    lint.done();
  }
}, 30_000);

test("a failed check is explained in the package although the classifier cannot run", async () => {
  const lint = await failedLint();
  const original = shell.runCommand;
  const spy = spyOn(shell, "runCommand").mockImplementation(async (command, args = [], options) => {
    if (args[1] === VALIDATION_FAILURE_CLASSIFIER_SCRIPT) throw new Error("unavailable");
    return original(command, args, options);
  });
  try {
    const sealed = await lint.invoke("seal_change_test_run", {
      run: lint.run,
      checkIds: ["lint"],
      additionalLimitations: [],
    });
    expect(sealed.limitations).toContain(
      "Failure triage was skipped: the classifier could not run",
    );
    expect(sealed.failureTriage!.commands).toMatchObject([
      { failures: [], unattributed: true, check: { cause: "target" } },
    ]);
  } finally {
    spy.mockRestore();
    lint.done();
  }
}, 30_000);

test("classifier execution failure seals a package with a limitation", async () => {
  const { worktree, storage } = await reviewEnvironment();
  const runtime = new BackendRuntime({ emit: () => undefined });
  const original = shell.runCommand;
  const spy = spyOn(shell, "runCommand").mockImplementation(async (command, args = [], options) => {
    if (args[0] === "-e") throw new Error("classifier unavailable");
    return original(command, args, options);
  });
  try {
    const reference = await generateReviewPackage(
      "env-1",
      "package-1",
      1,
      "main",
      [
        validationEntry({
          status: "incomplete",
          exitCode: null,
          stdoutPath: null,
          stderrPath: null,
          limitation: "Never started",
        }),
      ],
      [],
      [],
      { storage, runtime, appRoot: "/missing-app", resourceRoot: "/missing-resources" } as never,
    );
    const written = JSON.parse(
      await fs.readFile(path.join(worktree, reference.filePath), "utf8"),
    ) as ReviewPackage;
    expect(written.failureTriage).toBeUndefined();
    expect(written.limitations).toContain(
      "Failure triage was skipped: the classifier could not run",
    );
  } finally {
    spy.mockRestore();
    runtime.shutdown();
  }
});

test.each([
  [{ executableMissing: true }, "Docker executable not found"],
  [{ outputLimitExceeded: true }, "Container review package write output limit exceeded"],
  [
    { signal: "SIGKILL" as const },
    "Container review package write terminated without an exit status",
  ],
])("review writes retain the non-exit failure cause %j", async (details, message) => {
  await expect(
    writeContainerReviewPackage(
      async () => {
        throw new shell.CommandFailedError("private argv", details);
      },
      "c1",
      "dir",
      "file",
      Buffer.from("x"),
    ),
  ).rejects.toThrow(message);
});
