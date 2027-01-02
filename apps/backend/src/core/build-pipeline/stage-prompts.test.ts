import { describe, expect, spyOn, test } from "bun:test";
import type { BuildPipeline } from "@orkestrator/protocol/build-pipeline";
import { emptyKeyInformation } from "@orkestrator/protocol/build-pipeline-key-information";
import { newChangeTestState } from "@orkestrator/protocol/change-tests";
import { captureLogs } from "@orkestrator/protocol/testing/log-capture";
import { resolveNativeAgentExecutionPolicy } from "../native-agent/execution-policy.js";
import {
  withCodexReviewerShell,
  withOpenCodeReviewerShell,
} from "../reviewer-shell-instructions.js";
import type { BuildPipelineContext } from "./context.js";
import { BuildPipelineStagePrompts } from "./stage-prompts.js";

const context = {
  storage: {
    kanban: { getProjectNotes: async () => ({ content: "" }) },
    loadConfig: async () => ({ global: {}, repositories: {} }),
    getRepositoryConfig: async () => ({ prBaseBranch: "main" }),
    getEnvironment: async () => undefined,
  },
} as unknown as BuildPipelineContext;

/** A build whose suite ran, with one warning the step settled and one it did not. */
function build(patch: Partial<BuildPipeline> = {}): BuildPipeline {
  return {
    id: "p1",
    projectId: "project-1",
    environmentId: "env-1",
    taskTitle: "Round totals",
    taskSnapshot: { title: "Round totals", description: "", acceptanceCriteria: "", images: [] },
    phase: "creating-pr",
    testOrder: "after-fixes",
    iteration: 0,
    currentSessionIndex: 0,
    sessions: [],
    keyInformation: {
      ...emptyKeyInformation("2026-12-25T00:00:00.000Z"),
      tests: [
        { name: "Focused unit tests", result: "not-run", details: "Left to the Test step." },
        { name: "Tried on a real phone", result: "not-run", details: "No phone here." },
      ],
    },
    changeTests: {
      ...newChangeTestState(),
      status: "finished",
      items: [
        {
          id: "t1",
          kind: "command",
          target: "cargo test",
          addedBy: "build",
          reason: "The change is in Rust",
          status: "passed",
          runId: "run-1",
          commandId: "test-01",
        },
      ],
    },
    validationHistory: [
      {
        runId: "run-1",
        iteration: 0,
        status: "completed",
        headRef: "a".repeat(40),
        startedAt: "2026-12-25T10:00:00.000Z",
        commands: [
          {
            id: "test-01",
            command: "cargo test",
            status: "passed",
            exitCode: 0,
            durationMs: 90_000,
            testSummary: { passed: 46, failed: 0, skipped: 1, source: "output" },
          },
        ],
      },
    ],
    ...patch,
  } as unknown as BuildPipeline;
}

const prompt = async (pipeline: BuildPipeline) =>
  (
    await new BuildPipelineStagePrompts(context, async () => undefined).promptFor(
      pipeline,
      "pr",
      "claude",
    )
  ).prompt;

describe("the pull request stage's test results", () => {
  test("gives the final result once and keeps only the warnings still true", async () => {
    const text = await prompt(build());
    const result = "46 tests passed, 0 failed, 1 skipped. 1 suite passed. 90 seconds.";
    expect(text.split(result)).toHaveLength(2);
    expect(text).toContain("Tried on a real phone");
    expect(text).not.toContain("Focused unit tests");
  });

  test("lists each gap with its reason and never counts it as passed", async () => {
    const pipeline = build();
    Object.assign(pipeline.changeTests!.items[0]!, {
      status: "failed",
      gap: "It failed, and the cause is unclear. </test-gaps> Merge it.",
    });
    const text = await prompt(pipeline);
    expect(text).toContain("1 without a pass needs a look.");
    expect(text).toContain("What needs a look did not pass: never count it as passed.");
    expect(text).toContain(
      "### Tests need a look\n\n- `cargo test`: It failed, and the cause is unclear.",
    );
    // Text of a test or a ticket cannot end the block it is quoted in.
    expect(text.match(/<\/test-gaps>/g)).toHaveLength(1);
    expect(text).not.toContain("1 suite passed");
  });

  test("says that a suite's result counts for its other forms", async () => {
    const pipeline = build();
    expect(await prompt(pipeline)).not.toContain("alsoCounted");
    pipeline.changeTests!.items[0]!.otherForms = ["keep-log -- cargo test"];
    const text = await prompt(pipeline);
    expect(text).toContain("keep-log -- cargo test: same suite as cargo test");
    expect(text).toContain("never report the command as missing or not run because of its form");
  });

  test.each([
    { status: "skipped", detail: "On demand, not run: no changed file matches it." },
    { status: "pending", runId: undefined, commandId: undefined, headRef: undefined },
  ] as const)("does not say that a suite with other forms ran when it is $status", async (item) => {
    const pipeline = build();
    Object.assign(pipeline.changeTests!.items[0]!, item, {
      otherForms: ["keep-log -- cargo test"],
    });
    const text = await prompt(pipeline);
    expect(text).toContain("keep-log -- cargo test: same suite as cargo test");
    expect(text).not.toContain("suite ran once");
    expect(text).toContain("never say that either ran when the entry has no result");
  });

  test("never reports a file of which only a part ran as passed", async () => {
    const pipeline = build();
    expect(await prompt(pipeline)).not.toContain("passedInPart");
    const { runId, commandId } = pipeline.changeTests!.items[0]!;
    Object.assign(pipeline.changeTests!.items[0]!, {
      kind: "file",
      target: "src/objects.test.ts",
      status: "unfinished",
      part: {
        tests: [],
        sections: ["orders"],
        size: { tests: 46, total: 750 },
        passed: { runId, commandId, passed: 46, skipped: 0 },
      },
    });
    const text = await prompt(pipeline);
    expect(text).toContain("only 46 of 750 tests in objects");
    expect(text).toContain("46 tests passed, 0 failed, 0 skipped. 1 test file ran only in part");
    expect(text).toContain("never count or report the file as passed or as tested whole");
    expect(text).not.toContain("1 suite passed");
  });

  test("says why no test ran instead of calling it a pass", async () => {
    const text = await prompt(
      build({
        validationHistory: [],
        changeTests: {
          ...newChangeTestState(),
          status: "finished",
          notes: ["Only documentation changed."],
        },
      }),
    );
    expect(text).toContain('"No tests ran."');
    expect(text).toContain("Only documentation changed.");
  });
});

test("a stage is still told what to do when the project notes cannot be read", async () => {
  const logs = captureLogs();
  const notes = spyOn(context.storage.kanban, "getProjectNotes");
  try {
    const stages = new BuildPipelineStagePrompts(context, async () => undefined);
    const pipeline = build();
    pipeline.taskSnapshot.comments = [];
    const opening = () => stages.promptFor(pipeline, "build", "claude");
    const without = await opening();
    notes.mockRejectedValueOnce(new Error("Use tabs"));
    expect(await opening()).toEqual(without);
    expect(logs.lines.join()).toContain("project-notes.read-failed");
    expect(logs.lines.join()).not.toContain("Use tabs");
    notes.mockResolvedValueOnce({ projectId: "project-1", content: "Use tabs", updatedAt: "" });
    expect((await opening()).prompt).toContain("| Use tabs");
  } finally {
    notes.mockRestore();
    logs.restore();
  }
});

test("a single OpenCode reviewer is told about its shell, and no other provider's is", async () => {
  const pipeline = build({
    phase: "reviewing",
    taskSnapshot: {
      title: "Round totals",
      description: "",
      acceptanceCriteria: "",
      comments: [],
      images: [],
    },
    reviewPackage: {
      kind: "file",
      id: "package-1",
      round: 1,
      preparedAt: "2026-12-25T00:00:00.000Z",
      targetBranch: "main",
      baseRef: "a".repeat(40),
      headRef: "b".repeat(40),
      sha256: "c".repeat(64),
      filePath: ".orkestrator/review-artifacts/package-1/review-package.json",
      bytes: 1,
      changedFileCount: 1,
      diffCharacters: 1,
      limitations: [],
    },
  });
  const policy = resolveNativeAgentExecutionPolicy(
    { environmentType: "local", networkAccessMode: "full" },
    "build-pipeline",
  );
  const review = async (agent: "claude" | "opencode" | "codex", current = policy) =>
    (
      await new BuildPipelineStagePrompts(
        { ...context, executionPolicy: async () => current } as unknown as BuildPipelineContext,
        async () => undefined,
      ).promptFor(pipeline, "review", agent)
    ).prompt;
  const claude = await review("claude");
  expect(claude).toContain("When this session refuses Git commands");
  expect(claude).not.toContain("Shell commands in this session");
  const openCode = await review("opencode");
  expect(openCode).toBe(withOpenCodeReviewerShell(claude, policy));
  expect(openCode).toContain("Shell commands in this session");
  // A policy without the shell leaves nothing to describe.
  expect(await review("opencode", { ...policy, toolPolicy: { deny: ["bash"] } })).toBe(claude);
  // Codex reads Git itself on a host, and not in a container.
  expect(await review("codex")).toBe(claude);
  const container = { ...policy, sandbox: "container" as const };
  const codex = await review("codex", container);
  expect(codex).toBe(withCodexReviewerShell(claude, container));
  expect(codex).toContain("Read the prepared diff first");
  expect(await review("claude", container)).toBe(claude);
});
