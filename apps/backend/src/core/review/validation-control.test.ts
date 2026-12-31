/**
 * What the real control program and the backend say of a run that is over, which
 * ends its workflow, beside a request that only failed, which is made again.
 */
import { afterEach, expect, test } from "bun:test";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import type { ReviewValidationRun } from "@orkestrator/protocol/review-workflow";
import { BackendRuntime } from "../backend-runtime.js";
import type { CommandContext } from "../commands/context.js";
import { controlReviewValidation } from "./validation-service.js";
import {
  askValidationRun,
  VALIDATION_IDENTITY_CHANGED,
  VALIDATION_STATE_MISSING,
  ValidationRunEndedError,
} from "./validation-status.js";
import {
  cleanupReviewValidationFixtures,
  command,
  control,
  fixture,
} from "./validation-worker-test-support.js";

afterEach(cleanupReviewValidationFixtures);

const running = async () => ({ status: "running" });

/** Waits for the run's end, after which its worker writes no state any more. */
async function completed(root: string, run: ReviewValidationRun): Promise<void> {
  const deadline = Date.now() + 30_000;
  let status = "";
  while (status !== "completed" && Date.now() < deadline) {
    await Bun.sleep(50);
    status = (await control(root, run, "status")).status;
  }
  expect(status).toBe("completed");
}

test("a second start after a lost answer finds the first run and starts nothing", async () => {
  const { root, run } = await fixture([
    command("count", "echo started >> .orkestrator/started.txt"),
  ]);
  let lost = true;
  const send = async () => {
    const answer = await control(root, run, "start");
    if (!lost) return answer;
    lost = false;
    throw new Error("Command timed out");
  };
  const unread = await askValidationRun({ run, request: "start", send, environment: running });
  expect(unread).toMatchObject({ status: "planned", unread: { tries: 1 } });
  const again = await askValidationRun({
    run: unread,
    request: "start",
    send,
    environment: running,
    now: () => Date.now() + 10_000,
  });
  expect(again.unread).toBeUndefined();
  await completed(root, run);
  const started = await readFile(path.join(root, ".orkestrator", "started.txt"), "utf8");
  expect(started).toBe("started\n");
});

test("the control names a state that is missing or another run's", async () => {
  const { root, run } = await fixture();
  await expect(control(root, run, "status")).rejects.toThrow(VALIDATION_STATE_MISSING);
  await control(root, run, "start");
  await completed(root, run);
  const state = path.join(root, ".orkestrator", "review-artifacts", run.id, "state.json");
  const stored = JSON.parse(await readFile(state, "utf8"));
  stored.run.id = "review-validation-other";
  await writeFile(state, JSON.stringify(stored));
  await expect(control(root, run, "status")).rejects.toThrow(VALIDATION_IDENTITY_CHANGED);
});

/** The backend beside one environment, whose record says that it is running. */
const contextOf = (root: string, environment: Record<string, unknown>) =>
  ({
    storage: { getEnvironment: async () => ({ id: "env", status: "running", ...environment }) },
    appRoot: root,
    resourceRoot: root,
    toolchainBinDir: path.dirname(process.execPath),
    runtime: new BackendRuntime({ emit: () => undefined }),
  }) as unknown as CommandContext;

test.each(["start", "status"] as const)(
  "a workspace that is gone ends the run at its %s, whatever the environment's record says",
  async (action) => {
    const { root, run } = await fixture();
    const context = contextOf(root, {
      environmentType: "local",
      worktreePath: path.join(root, "gone"),
    });
    const error = await controlReviewValidation("env", run, action, context).catch(
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(ValidationRunEndedError);
    expect((error as Error).message).toContain("worktree no longer exists");
  },
);

test("an environment without its container ends the run", async () => {
  const { root, run } = await fixture();
  const context = contextOf(root, { environmentType: "containerized", containerId: null });
  await expect(controlReviewValidation("env", run, "start", context)).rejects.toBeInstanceOf(
    ValidationRunEndedError,
  );
});
