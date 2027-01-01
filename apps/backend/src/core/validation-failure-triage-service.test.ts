import { describe, expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createHostTestScheduler } from "@orkestrator/protocol/node/host-test-scheduler";
import {
  isValidationFailureTriage,
  summarizeValidationFailureTriage,
  validationFailureId,
  validationFailureKey,
  type ValidationFailureTriage,
} from "@orkestrator/protocol/validation-failure-triage";
import {
  applySharedBaseEvidence,
  CHECK_QUEUE_TIMEOUT_MS,
  classifierPayload,
  MAX_TRIAGE_PAYLOAD_BASE64_BYTES,
  withMergeBaseAdmission,
  sharedFailureSummaries,
  triageValidationFailures,
} from "./validation-failure-triage-service.js";
import type { ValidationFailureClassifierInput } from "./validation-failure-classifier.js";

import * as shell from "./shell.js";
import { CommandFailedError } from "./shell.js";
import { mergeBaseRerunExec } from "./validation-merge-base-process.js";

const BASE = "c".repeat(40);
const HEAD = "d".repeat(40);
const TARGET = "e".repeat(40);
const e2eKey = validationFailureKey("playwright", "e2e/a.spec.ts", "opens the pane");

function triage(
  verdict: "related" | "unrelated" | "undetermined" = "undetermined",
): ValidationFailureTriage {
  return {
    version: 1,
    mergeBase: BASE,
    commands: [
      {
        command: "mise run test:browser",
        failures: [
          {
            key: e2eKey,
            runner: "playwright",
            file: "e2e/a.spec.ts",
            name: "opens the pane",
            outcome: "failed",
            verdict,
            reasons: ["not-import-traceable"],
          },
        ],
        omittedFailures: 0,
        unattributed: false,
      },
    ],
    limitations: [],
  };
}

describe("classifierPayload", () => {
  const input: ValidationFailureClassifierInput = {
    root: "/workspace",
    commands: [],
    changedFiles: ["src/a.ts"],
    mergeBase: null,
    ci: null,
  };

  test("passes a small input through unchanged", () => {
    const decoded = JSON.parse(Buffer.from(classifierPayload(input), "base64").toString());
    expect(decoded).toEqual(input);
  });

  test("cuts a changed-file list that would not fit and says so", () => {
    const changedFiles = Array.from({ length: 5_000 }, (_, i) => `src/module-${i}/file.ts`);
    const payload = classifierPayload({ ...input, changedFiles });
    expect(payload.length).toBeLessThanOrEqual(MAX_TRIAGE_PAYLOAD_BASE64_BYTES);
    const decoded = JSON.parse(Buffer.from(payload, "base64").toString());
    expect(decoded.changedFilesTruncated).toBe(true);
    expect(decoded.changedFiles.length).toBeGreaterThan(0);
    expect(decoded.changedFiles.length).toBeLessThan(changedFiles.length);
  });
});

describe("failures shared on the same merge-base", () => {
  const otherSummary = summarizeValidationFailureTriage(triage("unrelated"));

  test("another pipeline's independently unrelated failure supplies evidence", () => {
    const result = applySharedBaseEvidence(triage(), [otherSummary]);
    expect(result.commands[0]!.failures[0]).toMatchObject({
      verdict: "unrelated",
      reasons: ["not-import-traceable", "failed-on-same-base"],
    });
  });

  test("a failure the other branch caused, or one on another base, is not evidence", () => {
    const caused = summarizeValidationFailureTriage(triage("related"));
    expect(applySharedBaseEvidence(triage(), [caused]).commands[0]!.failures[0]!.verdict).toBe(
      "undetermined",
    );
    const elsewhere = { ...otherSummary, mergeBase: "d".repeat(40) };
    expect(applySharedBaseEvidence(triage(), [elsewhere]).commands[0]!.failures[0]!.verdict).toBe(
      "undetermined",
    );
  });

  test("summaries come from other environments in the project only", async () => {
    const record = (environmentId: string, projectId: string) => ({
      environmentId,
      projectId,
      snapshot: { validationHistory: [{ failures: otherSummary }, { failures: "bad" }] },
    });
    const storage = {
      listAllBuildPipelines: async () => [
        record("env-self", "project-1"),
        record("env-other", "project-1"),
        record("env-foreign", "project-2"),
      ],
    };
    const summaries = await sharedFailureSummaries({ storage } as never, {
      id: "env-self",
      projectId: "project-1",
    });
    expect(summaries).toEqual([otherSummary]);
    expect(summaries[0]!.ids).toEqual([validationFailureId(e2eKey)]);
  });
});

test("shared-base evidence neither launders uncertainty nor overrides related evidence", () => {
  const uncertain = summarizeValidationFailureTriage(triage());
  expect(applySharedBaseEvidence(triage(), [uncertain])).toEqual(triage());
  const base = summarizeValidationFailureTriage(triage("unrelated"));
  expect(applySharedBaseEvidence(triage("related"), [base])).toEqual(triage("related"));
  const flipped = summarizeValidationFailureTriage(applySharedBaseEvidence(triage(), [base]));
  expect(flipped.baseIds).toEqual([]);
  expect(applySharedBaseEvidence(triage(), [flipped])).toEqual(triage());
  const { baseIds: _legacy, ...legacy } = base;
  expect(applySharedBaseEvidence(triage(), [legacy])).toEqual(triage());
});

for (const environmentType of ["local", "container"] as const) {
  test(`triage resolves merge-base and execution root for ${environmentType}`, async () => {
    let input: ValidationFailureClassifierInput | undefined;
    const outcome = await triageValidationFailures({
      environment: {
        id: "env",
        projectId: "project",
        environmentType,
        worktreePath: "/test-worktree",
        containerId: "test-container",
      } as never,
      runner: async (command, args) => {
        expect(command).toBe("git");
        expect(args).toEqual(["merge-base", HEAD, TARGET]);
        return BASE;
      },
      context: {
        storage: { getProject: async () => null, listAllBuildPipelines: async () => [] },
      } as never,
      headRef: HEAD,
      baseRef: TARGET,
      changedFiles: [],
      commands: [
        { command: "test", cwd: ".", status: "incomplete", stdoutPath: null, stderrPath: null },
      ],
      execute: async (_script, payload) => {
        input = JSON.parse(Buffer.from(payload, "base64").toString());
        return JSON.stringify(triage());
      },
    });
    expect(input).toMatchObject({
      root: environmentType === "local" ? "/test-worktree" : "/workspace",
      mergeBase: BASE,
    });
    expect(outcome.triage).toEqual(triage());
  });
}
for (const failure of ["merge-base", "invalid", "exec"] as const) {
  test(`triage records ${failure} failure conservatively`, async () => {
    const outcome = await triageValidationFailures({
      environment: {
        id: "env",
        projectId: "project",
        environmentType: "container",
        containerId: "test-container",
      } as never,
      runner: async () => {
        if (failure === "merge-base") throw new Error("git unavailable");
        return BASE;
      },
      context: {
        storage: { getProject: async () => null, listAllBuildPipelines: async () => [] },
      } as never,
      headRef: HEAD,
      baseRef: TARGET,
      changedFiles: [],
      commands: [
        { command: "test", cwd: ".", status: "incomplete", stdoutPath: null, stderrPath: null },
      ],
      execute: async (_script, payload) => {
        if (failure === "exec") throw new Error("exec failed");
        if (failure === "invalid") return "{}";
        expect(JSON.parse(Buffer.from(payload, "base64").toString()).mergeBase).toBeNull();
        return JSON.stringify({ ...triage(), mergeBase: null });
      },
    });
    if (failure === "merge-base") expect(outcome.triage!.mergeBase).toBeNull();
    else
      expect(outcome.limitation).toContain(
        failure === "invalid" ? "invalid result" : "could not run",
      );
  });
}

for (const environmentType of ["local", "container"] as const) {
  test(`executes classifier through the ${environmentType} transport`, async () => {
    const spy = spyOn(shell, "runCommand").mockResolvedValue({
      stdout: JSON.stringify(triage()),
      stderr: "",
    });
    try {
      const outcome = await triageValidationFailures({
        environment: {
          id: "env",
          projectId: "project",
          environmentType,
          worktreePath: "/workspace-fixture",
          containerId: "owned-container",
        } as never,
        runner: async () => BASE,
        context: {
          appRoot: "/missing-app",
          resourceRoot: "/missing-resources",
          storage: { getProject: async () => null, listAllBuildPipelines: async () => [] },
        } as never,
        headRef: HEAD,
        baseRef: TARGET,
        changedFiles: [],
        commands: [
          { command: "test", cwd: ".", status: "incomplete", stdoutPath: null, stderrPath: null },
        ],
      });
      expect(outcome.triage).toEqual(triage());
      expect(spy).toHaveBeenCalledTimes(1);
      const [binary, args, options] = spy.mock.calls[0]!;
      if (environmentType === "container") {
        expect(binary).toBe("docker");
        expect(args!.slice(0, 6)).toEqual([
          "exec",
          "--workdir",
          "/",
          "owned-container",
          "bash",
          "-lc",
        ]);
      } else {
        expect(args![0]).toBe("-e");
        expect(options!.cwd).toBe("/");
      }
      expect(options!.timeoutMs).toBe(90000);
    } finally {
      spy.mockRestore();
    }
  });
}

describe("merge-base rerun", () => {
  const bunKey = validationFailureKey("bun", "tests/a.test.ts", "suite > breaks");
  const bunTriage: ValidationFailureTriage = {
    version: 1,
    mergeBase: BASE,
    commands: [
      {
        command: "mise run test",
        failures: [
          {
            key: bunKey,
            runner: "bun",
            file: "tests/a.test.ts",
            name: "suite > breaks",
            outcome: "failed",
            verdict: "undetermined",
            reasons: ["reaches-changed-file-indirectly"],
          },
        ],
        omittedFailures: 0,
        unattributed: false,
      },
    ],
    limitations: [],
  };

  test("requires an acknowledgement from the runner before the removal step", async () => {
    const exec = mergeBaseRerunExec(async () => {
      throw new CommandFailedError("client went away", {
        stdout: "",
        exitCode: null,
        timedOut: true,
      });
    });
    expect(await exec("true", [], 10)).toMatchObject({ timedOut: true, quiescent: false });
  });

  test("runs through the service with the pinned merge base and strips diagnostic fingerprints", async () => {
    const input = structuredClone(bunTriage);
    const fingerprint = createHash("sha256").update("error: same failure").digest("hex");
    const result = await triageValidationFailures({
      environment: {
        id: "env",
        projectId: "project",
        environmentType: "container",
        containerId: "c",
      } as never,
      runner: async (command, args) => {
        expect(command).toBe("git");
        expect(args).toEqual(["merge-base", HEAD, TARGET]);
        return BASE;
      },
      context: {
        storage: { getProject: async () => null, listAllBuildPipelines: async () => [] },
      } as never,
      headRef: HEAD,
      baseRef: TARGET,
      changedFiles: [],
      commands: [
        { command: "test", cwd: ".", status: "failed", stdoutPath: null, stderrPath: null },
      ],
      execute: async () => JSON.stringify({ triage: input, fingerprints: [[fingerprint]] }),
      mergeBaseExec: async (script, args) => {
        let output = "";
        let exitCode = 0;
        if (script.includes("worktree add")) {
          expect(args[1]).toBe(BASE);
          output = BASE;
        } else if (script.includes("ls-files")) {
          output = "package.json\0bun.lock\0tests/a.test.ts\0";
        } else if (script.includes("manifestPath")) {
          output = '{"build":null,"preloads":[]}';
        } else if (script.includes(' test "./')) {
          exitCode = 1;
          output =
            "bun test v1.4.4\n\ntests/a.test.ts:\nerror: same failure\n(fail) suite > breaks\n\n 0 pass\n 1 fail\nRan 1 test across 1 file. [1ms]";
        }
        return { exitCode, output, timedOut: false };
      },
    });
    expect(result.limitation).toBeUndefined();
    const observation = result.triage!.commands[0]!.failures[0]!;
    expect(observation.reasons).toContain("failed-on-merge-base");
    expect(observation).not.toHaveProperty("baselineFingerprint");
  });

  test("waits for scheduler admission and releases an expired ticket", async () => {
    let polls = 0;
    const ticket = "a-b-c-d-e" as const;
    const released: string[] = [];
    const scheduler = {
      capacity: () => ({ workers: 1, memoryMiB: 1024 }),
      enqueue: () => ticket,
      poll: () =>
        ({ state: ++polls < 2 ? "queued" : "running" }) as ReturnType<
          Parameters<typeof withMergeBaseAdmission>[0]["poll"]
        >,
      release: (ticket: string) => {
        released.push(ticket);
      },
    };
    expect(await withMergeBaseAdmission(scheduler, TARGET, async () => polls)).toBe(2);
    expect(
      await withMergeBaseAdmission(scheduler, TARGET, async () => "unexpected", 0),
    ).toBeUndefined();
    expect(released).toEqual([ticket, ticket]);
  });

  test("asks a busy or full queue again, and reports any other error of it", async () => {
    const answers = [
      "Test capacity queue is busy; try again in a moment",
      "Test capacity queue is full; validation is unavailable",
    ];
    let error: string | undefined;
    const scheduler = {
      capacity: () => ({ workers: 1, memoryMiB: 1024 }),
      enqueue: () => {
        error = answers.shift();
        if (error) throw new Error(error);
        return "a-b-c-d-e" as const;
      },
      poll: () =>
        ({ state: "running" }) as ReturnType<Parameters<typeof withMergeBaseAdmission>[0]["poll"]>,
      release: () => {},
    };
    expect(await withMergeBaseAdmission(scheduler, TARGET, async () => "ran")).toBe("ran");
    answers.push("database disk image is malformed");
    await expect(withMergeBaseAdmission(scheduler, TARGET, async () => "ran")).rejects.toThrow(
      "malformed",
    );
  });

  test.each([
    ["passes", 0, "change", "It passes on the commit this change started from"],
    ["fails the same way", 1, "target", "fails there with the same errors"],
  ] as const)(
    "a failed check that %s on the merge base says so",
    async (_, exitCode, cause, why) => {
      const error = "src/old.ts:1:1: error: unused variable";
      const command = "make lint";
      const outcome = await triageValidationFailures({
        environment: {
          id: "env",
          projectId: "project",
          environmentType: "container",
          containerId: "c",
        } as never,
        runner: async () => BASE,
        readCheckOutput: async () => [error],
        context: {
          storage: { getProject: async () => null, listAllBuildPipelines: async () => [] },
        } as never,
        headRef: HEAD,
        baseRef: TARGET,
        changedFiles: ["src/app.ts"],
        commands: [{ command, cwd: ".", status: "failed", stdoutPath: "out", stderrPath: null }],
        checks: {
          failed: [
            {
              key: command,
              command,
              cwd: ".",
              stdoutPath: "out",
              stderrPath: null,
              durationMs: 10,
            },
          ],
          addedFiles: [],
        },
        execute: async () =>
          JSON.stringify({
            version: 1,
            mergeBase: BASE,
            commands: [{ command, failures: [], omittedFailures: 0, unattributed: true }],
            limitations: [],
          }),
        mergeBaseExec: async (script) => ({
          exitCode: script.includes("eval") ? exitCode : 0,
          output: script.includes("worktree add") ? BASE : script.includes("eval") ? error : "",
          timedOut: false,
        }),
      });
      expect(outcome.limitation).toBeUndefined();
      expect(outcome.triage!.commands[0]!.check).toMatchObject({
        cause,
        tried: expect.stringContaining(why),
        error,
      });
    },
  );

  const lint = "make lint";
  /** One failed check of a container, whose output names no changed file. */
  const failedCheck = (resources: string[] = []) => ({
    environment: {
      id: "env",
      projectId: "project",
      environmentType: "container",
      containerId: "c",
    } as never,
    context: {
      storage: { getProject: async () => null, listAllBuildPipelines: async () => [] },
    } as never,
    headRef: HEAD,
    baseRef: TARGET,
    changedFiles: ["src/app.ts"],
    commands: [
      {
        command: lint,
        cwd: ".",
        status: "failed" as const,
        stdoutPath: "out",
        stderrPath: null,
      },
    ],
    readCheckOutput: async () => ["src/app.ts:1:1: error: bad"],
    checks: {
      failed: [
        {
          key: lint,
          command: lint,
          cwd: ".",
          stdoutPath: "out",
          stderrPath: null,
          durationMs: 10,
          resources,
        },
      ],
      addedFiles: ["src/app.ts"],
    },
  });

  test.each([
    ["cannot run", () => Promise.reject(new Error("no bun")), "could not run"],
    ["answers something else", async () => "{}", "invalid result"],
  ] as const)("a check is explained although the classifier %s", async (_, execute, why) => {
    const outcome = await triageValidationFailures({
      ...failedCheck(),
      runner: async () => BASE,
      execute,
      mergeBaseExec: false,
    });
    expect(outcome.limitation).toContain(why);
    expect(isValidationFailureTriage(outcome.triage)).toBe(true);
    expect(outcome.triage!.commands).toMatchObject([
      { command: lint, failures: [], unattributed: true, check: { cause: "change" } },
    ]);
  });

  test("a repeat waits for room and for the labels of its check longer than for a test", async () => {
    const directory = mkdtempSync(path.join(tmpdir(), "check-admission-"));
    const label = "host:emulator";
    /** Repeats the check while another workspace holds its label for `heldMs`. */
    const repeatWhileHeld = async (heldMs: number) => {
      let now = 0;
      const startedAt: number[] = [];
      const queue = () =>
        createHostTestScheduler({
          directory: path.join(directory, String(heldMs)),
          workers: 4,
          memoryMiB: 4_096,
          hardware: { cores: 8, memoryMiB: 16_384 },
          // How busy this machine is decides nothing here.
          readLoad: () => undefined,
        });
      const other = queue();
      const owner = "a".repeat(64);
      const ticket = other.enqueue({
        owner,
        workers: 1,
        memoryMiB: 64,
        resources: other.resources(owner, [label]),
      });
      expect(other.poll(ticket).state).toBe("running");
      try {
        const outcome = await triageValidationFailures({
          ...failedCheck([label]),
          checks: { ...failedCheck([label]).checks, addedFiles: [] },
          execute: async () => "{}",
          runner: async (program, args) => {
            if (program === "git") return args[0] === "merge-base" ? BASE : "src/app.ts\0";
            startedAt.push(now);
            const script = args.join(" ");
            return JSON.stringify({
              exitCode: 0,
              output: script.includes("worktree add") ? BASE : "",
              stderr: "",
              timedOut: false,
              truncated: false,
              quiescent: true,
            });
          },
          admission: {
            scheduler: queue,
            clock: {
              now: () => now,
              sleep: async () => {
                now += 5_000;
                if (now >= heldMs) other.release(ticket);
              },
            },
          },
        });
        return { startedAt, check: outcome.triage!.commands[0]!.check! };
      } finally {
        other.release(ticket);
        other.close();
      }
    };
    try {
      // Longer than the rerun of a failing test file waits.
      const waited = await repeatWhileHeld(60_000);
      expect(Math.min(...waited.startedAt)).toBeGreaterThanOrEqual(60_000);
      expect(waited.check).toMatchObject({
        cause: "change",
        tried: "It passes on the commit this change started from, and fails with the change.",
      });
      const never = await repeatWhileHeld(CHECK_QUEUE_TIMEOUT_MS * 2);
      expect(never.startedAt).toEqual([]);
      expect(never.check.tried).toContain("timed out waiting for host validation capacity");
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  }, 20_000);

  test("mergeBaseExec false skips the rerun", async () => {
    const outcome = await triageValidationFailures({
      environment: {
        id: "env",
        projectId: "project",
        environmentType: "container",
        containerId: "c",
      } as never,
      runner: async (command) => {
        expect(command).toBe("git");
        return BASE;
      },
      context: {
        storage: { getProject: async () => null, listAllBuildPipelines: async () => [] },
      } as never,
      headRef: HEAD,
      baseRef: TARGET,
      changedFiles: [],
      commands: [
        {
          command: "mise run test",
          cwd: ".",
          status: "failed",
          stdoutPath: null,
          stderrPath: null,
        },
      ],
      execute: async () => JSON.stringify(bunTriage),
      mergeBaseExec: false,
    });
    expect(outcome.triage).toEqual(bunTriage);
  });
});
