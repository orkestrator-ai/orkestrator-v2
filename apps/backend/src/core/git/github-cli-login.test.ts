import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import { captureLogs, type LogCapture } from "@orkestrator/protocol/testing/log-capture";
import type { AgentAccountLoginHandle } from "../agent-accounts/index.js";
import { GitHubCliLoginSlot } from "./github-cli-login.js";

let logs: LogCapture;
beforeEach(() => {
  logs = captureLogs();
});
afterEach(() => {
  logs.restore();
});

function handle(completion: Promise<void>, cancel = mock(() => {})): AgentAccountLoginHandle {
  return {
    url: "https://github.com/login/device",
    needsCode: false,
    completion,
    submitCode: () => {},
    cancel,
  };
}

test("a follow-up that rejects after a completed sign-in is logged, not reported as a failed sign-in", async () => {
  const slot = new GitHubCliLoginSlot();
  const onSuccess = mock(async () => {
    throw new Error("synthetic lock timeout");
  });
  await slot.start(async () => handle(Promise.resolve()), onSuccess);
  const record = await logs.waitForRecord((r) => r.event === "github-cli.login-follow-up-failed");
  expect(onSuccess).toHaveBeenCalledTimes(1);
  expect(slot.progress()).toMatchObject({ state: "succeeded" });
  expect(slot.progress().error).toBeUndefined();
  expect(JSON.stringify(record)).not.toContain("synthetic lock timeout");
});

test("a cancelled sign-in never runs the follow-up", async () => {
  const slot = new GitHubCliLoginSlot();
  const onSuccess = mock(async () => {});
  const exit = Promise.withResolvers<void>();
  const cancel = mock(() => exit.reject(new Error("killed")));
  const started = await slot.start(async () => handle(exit.promise, cancel), onSuccess);
  expect(started.state).toBe("pending");
  slot.cancel(started.operationId);
  await exit.promise.catch(() => {});
  await Bun.sleep(0);
  expect(cancel).toHaveBeenCalledTimes(1);
  expect(onSuccess).not.toHaveBeenCalled();
  expect(slot.progress()).toEqual({ state: "idle" });
});
