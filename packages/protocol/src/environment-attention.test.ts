import { expect, test } from "bun:test";
import { failureWords, isEnvironmentAttentionEvent } from "./environment-attention.js";

test("an attention event may name its tab, bounded, and older ones without it stay valid", () => {
  const event = {
    attentionId: "attention-1",
    environmentId: "e",
    projectId: "p",
    reason: "agent_failed",
    occurredAt: "2026-12-22T10:00:00Z",
  };
  expect(isEnvironmentAttentionEvent(event)).toBe(true);
  expect(isEnvironmentAttentionEvent({ ...event, tabId: "worker" })).toBe(true);
  for (const tabId of ["", 7, null, "x".repeat(2049)])
    expect(isEnvironmentAttentionEvent({ ...event, tabId })).toBe(false);
  expect(isEnvironmentAttentionEvent({ ...event, failureReason: "a-newer-code" })).toBe(true);
  for (const failureReason of ["", 7, null, "x".repeat(257)])
    expect(isEnvironmentAttentionEvent({ ...event, failureReason })).toBe(false);
});

test("a failure is worded by its source, and never by text that is not a known reason", () => {
  expect(failureWords("agent")).toBe("Agent failed");
  expect(failureWords("build-pipeline")).toBe("Build failed");
  expect(failureWords("unknown", "  ")).toBe("Failed");
  expect(failureWords("agent", "usage-limit")).toBe("Agent failed: usage limit reached");
  expect(failureWords("agent", "fatal: /home/someone/key")).toBe("Agent failed");
});
