import { expect, test } from "bun:test";
import { stopFailureCause } from "./stop-failure.js";

const cause = (error: unknown, text?: string) =>
  stopFailureCause({
    hook_event_name: "StopFailure",
    error,
    ...(text ? { last_assistant_message: text } : {}),
  });

test("a hook's error code names the cause", () => {
  expect(cause("authentication_failed")).toBe("authentication");
  expect(cause("billing_error")).toBe("billing");
  expect(cause("rate_limit", "API Error: Rate limit reached")).toBe("rate-limit");
  expect(cause("server_error", "API Error: 500")).toBe("provider-unavailable");
  expect(cause("model_not_found")).toBe("model-unavailable");
});

test("its text tells a spent allowance and a dead network apart", () => {
  expect(cause("rate_limit", "You've hit your usage limit · resets 3pm")).toBe("usage-limit");
  expect(cause("server_error", "API Error: Unable to connect to API (ECONNREFUSED)")).toBe(
    "network-problem",
  );
  expect(cause("unknown", "Unable to connect to API")).toBe("network-problem");
});

test("a code or payload it does not know names no cause", () => {
  expect(cause("unknown", "Something odd in /home/someone/project")).toBeUndefined();
  expect(cause("toString")).toBeUndefined();
  expect(cause(undefined)).toBeUndefined();
  expect(stopFailureCause("not json")).toBeUndefined();
  expect(stopFailureCause(null)).toBeUndefined();
});
