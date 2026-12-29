// Review validation worker: a workspace whose lock an earlier worker left behind.
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { fakePid } from "@orkestrator/protocol/testing/fake-pids";
import {
  cleanupReviewValidationFixtures,
  command,
  completed,
  control,
  fixture,
} from "./validation-worker-test-support.js";
import { heldLock, lockIn, SECOND, stateOf } from "./workspace-lock-test-support.js";

setDefaultTimeout(60_000);
afterEach(cleanupReviewValidationFixtures);

test.each([
  ["was killed while it ran", { status: "running", silentMs: 60 * SECOND, pid: fakePid(1) }],
  ["was killed after it recorded its end", { status: "completed", silentMs: 60 * SECOND }],
])("a new run goes on after a worker that %s, and gives the lock back", async (_name, state) => {
  const { root, run } = await fixture([command("check", "printf ran")]);
  const artifacts = path.join(root, ".orkestrator", "review-artifacts");
  await stateOf(artifacts, "review-validation-earlier", state);
  await heldLock(artifacts, "review-validation-earlier");
  expect((await completed(root, run)).results[0]!.status).toBe("passed");
  expect(existsSync(lockIn(artifacts))).toBe(false);
});

test("cancelling a lost run frees its workspace", async () => {
  const { root, run } = await fixture([command("check", "printf ran")]);
  const artifacts = path.join(root, ".orkestrator", "review-artifacts");
  await mkdir(path.join(artifacts, run.id), { recursive: true });
  await writeFile(
    path.join(artifacts, run.id, "state.json"),
    JSON.stringify({
      run: { ...run, status: "running" },
      heartbeat: Date.now() - 60 * SECOND,
      pid: fakePid(1),
    }),
  );
  await heldLock(artifacts, run.id);
  expect((await control(root, run, "cancel")).status).toBe("cancelled");
  expect(existsSync(lockIn(artifacts))).toBe(false);
});
