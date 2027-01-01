import { describe, expect, test } from "bun:test";
import {
  isPassingProviderCause,
  isPipelineProviderRecovery,
  pipelineAccountWait,
} from "./pipeline-provider-recovery.js";

const since = "2027-01-01T00:00:00.000Z";
const account = { state: "account", cause: "authentication", agent: "claude", since };
const valid = (value: unknown) => isPipelineProviderRecovery(value, (phase) => phase === "fixing");

describe("isPipelineProviderRecovery", () => {
  test("accepts counts alone and each waiting state", () => {
    expect(valid({ phase: "fixing", iteration: 0 })).toBe(true);
    expect(
      valid({
        phase: "fixing",
        iteration: 1,
        retries: 2,
        accountContinuations: 1,
        pending: account,
      }),
    ).toBe(true);
    expect(
      valid({
        phase: "fixing",
        iteration: 1,
        continuedAt: since,
        pending: { ...account, state: "retry", cause: "network-problem", retryAt: since },
      }),
    ).toBe(true);
  });

  test.each([
    null,
    { phase: "nowhere", iteration: 0 },
    { phase: "fixing", iteration: -1 },
    { phase: "fixing", iteration: 0, retries: 1.5 },
    { phase: "fixing", iteration: 0, pending: { ...account, state: "later" } },
    { phase: "fixing", iteration: 0, pending: { ...account, cause: "billing" } },
    { phase: "fixing", iteration: 0, pending: { ...account, agent: "someone" } },
    // A try with no time would never come.
    { phase: "fixing", iteration: 0, pending: { ...account, state: "retry" } },
    { phase: "fixing", iteration: 0, pending: { ...account, loginKey: "" } },
  ])("refuses %j", (value) => {
    expect(valid(value)).toBe(false);
  });
});

test("only a failed build waits for an account", () => {
  const providerRecovery = { phase: "fixing", iteration: 0, pending: account };
  expect(pipelineAccountWait({ phase: "failed", providerRecovery })?.agent).toBe("claude");
  expect(pipelineAccountWait({ phase: "building", providerRecovery })).toBeUndefined();
  expect(pipelineAccountWait({ phase: "failed" })).toBeUndefined();
  expect(
    pipelineAccountWait({
      phase: "failed",
      providerRecovery: { ...providerRecovery, pending: { ...account, state: "continue" } },
    }),
  ).toBeUndefined();
});

test("billing, content and unknown causes never pass by themselves", () => {
  for (const cause of [
    "billing",
    "context-exhausted",
    "model-unavailable",
    "usage-limit",
    undefined,
  ])
    expect(isPassingProviderCause(cause)).toBe(false);
});
