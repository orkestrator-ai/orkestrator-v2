import { expect, test } from "bun:test";
import { isEnvironmentAttentionEvent } from "./environment-attention.js";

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
});
