import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import { canonicalJson } from "@orkestrator/protocol/canonical-json";
import { graphBuiltInType, validateGraphArtifactValue } from "@orkestrator/protocol/graphs/types";
import type { GraphActivationReport } from "./run-executors.js";
import { GRAPH_NO_VALIDATION_LIMITATION, graphValidationRunId } from "./system-validation.js";
import { systemTemplate, systemWorld, type SystemWorld } from "./system-test-support.js";

const worlds: SystemWorld[] = [];
afterEach(async () => {
  for (const world of worlds.splice(0)) await world.cleanup();
});

async function world(options?: Parameters<typeof systemWorld>[0]): Promise<SystemWorld> {
  const created = await systemWorld(options);
  worlds.push(created);
  return created;
}

/** A poll wait of 5 ms that a stop cuts short. */
const slowSleep = (_ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, 5);
    signal.addEventListener("abort", () => {
      clearTimeout(timer);
      resolve();
    });
  });

function outputsOf(report: GraphActivationReport): Record<string, string> {
  if (report.state !== "complete")
    throw new Error(`expected complete, got ${JSON.stringify(report)}`);
  return report.outputs;
}

async function valueOf(w: SystemWorld, id: string): Promise<unknown> {
  const artifact = await w.artifacts.requireVerified(w.run.id, id);
  return "value" in artifact.body ? artifact.body.value : undefined;
}

describe("run-validation", () => {
  test("runs the plan through the validation worker and reports the failures", async () => {
    const w = await world();
    w.commands.validationOutcome = { typecheck: "passed", test: "failed" };
    w.commands.validationReadsToSettle = 2;
    const outputs = outputsOf(await w.executor().start(w.context(w.activation("validate"))));
    const results = (await valueOf(w, outputs.results!)) as {
      state: string;
      failures: Array<{ id: string; output: string; summary: string; command: string }>;
    };
    expect(results).toMatchObject({ headRef: w.head, state: "failed", total: 2, passed: 1 });
    expect(results.failures).toHaveLength(1);
    expect(results.failures[0]).toMatchObject({
      id: "test",
      command: "cd . && bun test src/reports",
      state: "failed",
      exitCode: 1,
      summary: "Exited with code 1",
    });
    // The tail of stdout then stderr, bounded by the default 8 KiB.
    expect(results.failures[0]!.output.endsWith("expected 3 rows, received 2")).toBe(true);
    expect(Buffer.byteLength(results.failures[0]!.output)).toBeLessThanOrEqual(8_192);
    expect(validateGraphArtifactValue(graphBuiltInType("validation-results@1")!, results)).toEqual(
      [],
    );
    expect(await valueOf(w, outputs.code!)).toEqual({
      branch: "feature/csv",
      headRef: w.head,
      baseRef: null,
    });
    // One worker run, started once and read until it settled.
    expect(w.commands.validations.size).toBe(1);
    expect(w.commands.count("start_review_validation")).toBe(1);
    const dispatched = w.commands.calls.find((call) => call.command === "start_review_validation")!;
    expect(
      (dispatched.args.run as { plan: { commands: { scope: string }[] } }).plan.commands.map(
        (command) => command.scope,
      ),
    ).toEqual(["general", "changed"]);
  });

  test("a retry or restart reads the same validation run instead of running the commands again", async () => {
    const w = await world();
    const first = outputsOf(await w.executor().start(w.context(w.activation("validate"))));
    const second = outputsOf(
      await w
        .executor({ owner: "process-2" })
        .recover(w.context(w.activation("validate", { attempt: 2 }))),
    );
    expect(w.commands.validations.size).toBe(1);
    expect(w.commands.count("start_review_validation")).toBe(1);
    expect(await valueOf(w, second.results!)).toEqual(await valueOf(w, first.results!));
  });

  test("a crash while the commands ran joins the same worker run", async () => {
    const w = await world();
    w.commands.validationReadsToSettle = 5;
    const crashed = w.executor({ inlineWaitMs: 1, sleep: slowSleep });
    expect((await crashed.start(w.context(w.activation("validate")))).state).toBe("running");
    crashed.shutdown();
    await new Promise((resolve) => setTimeout(resolve, 10));
    outputsOf(
      await w.executor({ owner: "process-2" }).recover(w.context(w.activation("validate"))),
    );
    expect(w.commands.validations.size).toBe(1);
  });

  test("a cancelled validation is started afresh on the next attempt", async () => {
    const w = await world();
    w.commands.cancelValidations = true;
    const failed = await w.executor().start(w.context(w.activation("validate")));
    expect(failed).toMatchObject({ state: "failed" });
    w.commands.cancelValidations = false;
    outputsOf(await w.executor().start(w.context(w.activation("validate", { attempt: 2 }))));
    const ids = [...w.commands.validations.keys()];
    expect(ids).toEqual([
      graphValidationRunId("run-1", "validate#iter=1", planDigest(w), 1),
      graphValidationRunId("run-1", "validate#iter=1", planDigest(w), 2),
    ]);
  });

  test("a request without an answer is made again, and starts no second run", async () => {
    const w = await world();
    const failures = ["start_review_validation", "status_review_validation"];
    w.commands.onCommand = (command) => {
      const at = failures.indexOf(command);
      if (at < 0) return undefined;
      failures.splice(at, 1);
      throw new Error("Command timed out");
    };
    const executor = w.executor({
      sleep: async (ms) => {
        w.now = new Date(w.now.getTime() + ms);
      },
    });
    outputsOf(await executor.start(w.context(w.activation("validate"))));
    expect(failures).toEqual([]);
    expect(w.commands.validations.size).toBe(1);
  });

  test("a retry after the limit joins the run that nobody could ask about", async () => {
    const w = await world();
    w.commands.onCommand = (command) => {
      if (command === "status_review_validation") throw new Error("Command timed out");
      return undefined;
    };
    const executor = w.executor({
      sleep: async (ms) => {
        w.now = new Date(w.now.getTime() + ms);
      },
      inlineWaitMs: 30_000,
    });
    const failed = await executor.start(w.context(w.activation("validate")));
    expect(failed).toMatchObject({ state: "failed" });
    expect(JSON.stringify(failed)).toContain("status of the tests");
    expect(JSON.stringify(failed)).not.toContain("Resume");
    w.commands.onCommand = undefined;
    outputsOf(await executor.start(w.context(w.activation("validate", { attempt: 2 }))));
    expect(w.commands.validations.size).toBe(1);
  });

  test("cancelling reaches the run that took the place of one nobody could ask about", async () => {
    const w = await world();
    w.commands.validationReadsToSettle = 100;
    w.commands.onCommand = (command) => {
      if (command === "status_review_validation") throw new Error("Command timed out");
      return undefined;
    };
    const asking = w.executor({
      sleep: async (ms) => {
        w.now = new Date(w.now.getTime() + ms);
      },
      inlineWaitMs: 30_000,
    });
    expect(await asking.start(w.context(w.activation("validate")))).toMatchObject({
      state: "failed",
    });
    w.commands.onCommand = undefined;
    const [first] = [...w.commands.validations.values()];
    w.commands.validations.set(first!.id, { ...first!, status: "cancelled" });

    const executor = w.executor({ inlineWaitMs: 1, sleep: slowSleep });
    const activation = w.activation("validate", { attempt: 2 });
    await executor.start(w.context(activation));
    const second = graphValidationRunId("run-1", "validate#iter=1", planDigest(w), 2);
    const deadline = Date.now() + 5_000;
    while (!w.commands.validations.has(second) && Date.now() < deadline) await Bun.sleep(5);
    const running = { ...activation, state: "running" as const };
    expect((await executor.cancel(w.context(running), "timeout")).state).toBe("unchanged");
    while (executor.runningJobs() > 0 && Date.now() < deadline) await Bun.sleep(5);
    expect(await executor.cancel(w.context(running), "timeout")).toEqual({ state: "cancelled" });
    const cancels = w.commands.calls.filter(
      ({ command }) => command === "cancel_review_validation",
    );
    expect(cancels.map(({ args }) => (args.run as { id: string }).id)).toEqual([second]);
    expect(w.commands.validations.get(second)!.status).toBe("cancelled");
  });

  test("an environment that was stopped fails the node at once", async () => {
    const w = await world();
    w.commands.onCommand = (command, args) =>
      command === "start_review_validation"
        ? w.storage
            .updateEnvironment(args.environmentId as string, { status: "stopped" })
            .then(() => Promise.reject(new Error("Command timed out")))
        : undefined;
    const failed = await w.executor().start(w.context(w.activation("validate")));
    expect(failed).toMatchObject({ state: "failed" });
    expect(JSON.stringify(failed)).toContain("environment was stopped");
    expect(w.commands.count("start_review_validation")).toBe(1);
  });

  test("cancelling the node stops the worker's run", async () => {
    const w = await world();
    w.commands.validationReadsToSettle = 100;
    const executor = w.executor({ inlineWaitMs: 1, sleep: slowSleep });
    const activation = w.activation("validate");
    await executor.start(w.context(activation));
    const running = { ...activation, state: "running" as const };
    expect((await executor.cancel(w.context(running), "timeout")).state).toBe("unchanged");
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(await executor.cancel(w.context(running), "timeout")).toEqual({ state: "cancelled" });
    expect(w.commands.count("cancel_review_validation")).toBe(1);
    expect([...w.commands.validations.values()][0]!.status).toBe("cancelled");
  });

  test("a plan for another commit, or an environment that moved, is refused", async () => {
    const w = await world();
    w.shell.head = "f".repeat(40);
    const report = await w.executor().start(w.context(w.activation("validate")));
    expect(report).toMatchObject({ state: "failed", cause: "system-error" });
    expect((report as { error: string }).error).toContain("not the commit to validate");
    expect(w.commands.validations.size).toBe(0);
  });

  test("a plan for an ancestor runs on the later commit a repair loop carries", async () => {
    const w = await world();
    const fixed = "a".repeat(40);
    w.shell.head = fixed;
    w.shell.commits.add(fixed);
    w.shell.ancestry.add(`${w.head}>${fixed}`);
    const code = await w.artifacts.putValue({
      runId: w.run.id,
      type: "workspace@1",
      producer: { nodeId: "fix", activation: "fix#iter=1#attempt=1", port: "code" },
      value: { branch: "feature/csv", headRef: fixed, baseRef: null },
    });
    const activation = w.activation("validate", { iteration: 2 });
    activation.inputs = { ...activation.inputs, code: code.id };
    const outputs = outputsOf(await w.executor().start(w.context(activation)));
    // The worker ran the same commands, on the fixed commit.
    const start = w.commands.calls.find((call) => call.command === "start_review_validation")!;
    expect((start.args.run as { plan: { headRef: string } }).plan.headRef).toBe(fixed);
    expect(await valueOf(w, outputs.results!)).toMatchObject({ headRef: fixed });
    expect(await valueOf(w, outputs.code!)).toMatchObject({ headRef: fixed });
  });

  test("a plan for a commit outside the workspace's history is refused", async () => {
    const w = await world();
    const other = "b".repeat(40);
    w.shell.head = other;
    w.shell.commits.add(other);
    const code = await w.artifacts.putValue({
      runId: w.run.id,
      type: "workspace@1",
      producer: { nodeId: "fix", activation: "fix#iter=1#attempt=1", port: "code" },
      value: { branch: "feature/csv", headRef: other, baseRef: null },
    });
    const activation = w.activation("validate", { iteration: 2 });
    activation.inputs = { ...activation.inputs, code: code.id };
    const report = await w.executor().start(w.context(activation));
    expect(report).toMatchObject({ state: "failed", cause: "system-error" });
    expect((report as { error: string }).error).toContain("or one of its ancestors");
    expect(w.commands.validations.size).toBe(0);
  });
});

function planDigest(w: SystemWorld): string {
  const plan = { ...(graphBuiltInType("validation-plan@2")!.example as object), headRef: w.head };
  return createHash("sha256").update(canonicalJson(plan, 64)).digest("hex").slice(0, 16);
}

describe("run-validation-and-seal", () => {
  test.each([undefined, "main"])(
    "validates and seals against the same pinned target with override %s",
    async (override) => {
      const template = systemTemplate();
      const seal = template.nodes.find((node) => node.id === "seal");
      if (seal?.kind !== "system") throw new Error("Missing seal action");
      if (override) seal.params = { targetBranch: override };
      const w = await world({ template });
      await w.storage.updateRepositoryConfig(w.run.projectId, {
        defaultBranch: "dev",
        prBaseBranch: "",
      });
      const targetBranch = override ?? "dev";
      const executor = w.executor({
        sleep: async () => {
          await w.storage.updateRepositoryConfig(w.run.projectId, {
            defaultBranch: "other",
            prBaseBranch: "",
          });
        },
      });
      const output = outputsOf(await executor.start(w.context(w.activation("seal"))));
      expect(
        w.commands.calls.find((call) => call.command === "start_review_validation")?.args,
      ).toMatchObject({ targetBranch });
      expect(
        w.commands.calls.find((call) => call.command === "generate_review_package")?.args,
      ).toMatchObject({ targetBranch });
      const artifact = await w.artifacts.requireVerified(w.run.id, output.package!);
      expect(artifact.body).toMatchObject({ value: { targetBranch } });
      outputsOf(
        await w
          .executor({ owner: "process-2" })
          .recover(w.context(w.activation("seal", { attempt: 2 }))),
      );
      expect(w.commands.count("start_review_validation")).toBe(1);
      expect(w.commands.packages).toHaveLength(1);
    },
  );

  test("validates, seals one package and stores it as a hash-verified reference artifact", async () => {
    const w = await world();
    const outputs = outputsOf(await w.executor().start(w.context(w.activation("seal"))));
    const artifact = await w.artifacts.requireVerified(w.run.id, outputs.package!);
    expect(artifact.type).toBe("review-package@2");
    expect("file" in artifact.body).toBe(true);
    const body = artifact.body as {
      file: { path: string; sha256: string };
      value: Record<string, unknown>;
    };
    expect(body.value).toMatchObject({
      kind: "file",
      round: 1,
      targetBranch: "main",
      headRef: w.head,
    });
    expect(body.value).not.toHaveProperty("diffCharacters");
    const sealed = await fs.readFile(path.join(w.worktree, body.file.path));
    expect(createHash("sha256").update(sealed).digest("hex")).toBe(body.file.sha256);
    expect(w.commands.packages).toHaveLength(1);

    // A retry replays the validation and the seal.
    outputsOf(await w.executor().start(w.context(w.activation("seal", { attempt: 2 }))));
    expect(w.commands.packages).toHaveLength(1);
    expect(w.commands.count("start_review_validation")).toBe(1);
    const generate = w.commands.calls.find((call) => call.command === "generate_review_package")!;
    expect(generate.args).toMatchObject({ expectedHead: w.head, round: 1, targetBranch: "main" });
  });

  test("sealing refuses a plan made for an ancestor: the package names the plan's commit", async () => {
    const w = await world();
    const fixed = "a".repeat(40);
    w.shell.head = fixed;
    w.shell.commits.add(fixed);
    w.shell.ancestry.add(`${w.head}>${fixed}`);
    const code = await w.artifacts.putValue({
      runId: w.run.id,
      type: "workspace@1",
      producer: { nodeId: "fix", activation: "fix#iter=1#attempt=1", port: "code" },
      value: { branch: "feature/csv", headRef: fixed, baseRef: null },
    });
    const activation = w.activation("seal");
    activation.inputs = { ...activation.inputs, code: code.id };
    const report = await w.executor().start(w.context(activation));
    expect(report).toMatchObject({ state: "failed", cause: "system-error" });
    expect((report as { error: string }).error).toContain("the workspace is at");
    expect(w.commands.validations.size).toBe(0);
    expect(w.commands.packages).toHaveLength(0);
  });

  test("without a plan port it runs nothing, and the package says so", async () => {
    const template = systemTemplate();
    const seal = template.nodes.find((node) => node.id === "seal")!;
    seal.inputs = seal.inputs!.filter((port) => port.type === "workspace@1");
    template.edges = template.edges!.filter(
      (edge) => !(edge.to.node === "seal" && edge.to.port !== "code"),
    );
    const w = await world({ template });
    const activation = w.activation("seal");
    activation.inputs = { code: activation.inputs.code! };
    const outputs = outputsOf(await w.executor().start(w.context(activation)));
    expect((await w.artifacts.requireVerified(w.run.id, outputs.package!)).type).toBe(
      "review-package@2",
    );
    expect(w.commands.count("start_review_validation")).toBe(0);
    const generate = w.commands.calls.find((call) => call.command === "generate_review_package")!;
    expect(generate.args).toMatchObject({
      expectedHead: w.head,
      preparation: { validation: [], limitations: [GRAPH_NO_VALIDATION_LIMITATION] },
    });
    expect(generate.args).not.toHaveProperty("validationPlan");
  });

  test("a declared plan that did not arrive is still an error", async () => {
    const w = await world();
    const activation = w.activation("seal");
    activation.inputs = { code: activation.inputs.code! };
    expect(await w.executor().start(w.context(activation))).toMatchObject({ state: "failed" });
    expect(w.commands.packages).toHaveLength(0);
  });
});
