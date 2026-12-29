import { expect, test } from "bun:test";
import type { EnvironmentAttentionEvent } from "@orkestrator/protocol/environment-attention";
import { InterruptionNotice } from "./interruption-notice.js";
import type { Environment } from "./models.js";

const event = (attentionId: string, failureReason?: string): EnvironmentAttentionEvent => ({
  attentionId,
  environmentId: "env-1",
  projectId: "project-1",
  reason: "agent_failed",
  occurredAt: "2026-12-29T09:00:00.000Z",
  ...(failureReason ? { failureReason } : {}),
});

const notice = (...failureReasons: string[]) =>
  new InterruptionNotice(
    async () =>
      ({
        id: "env-1",
        unreadSessionEntries: failureReasons.map((failureReason) => ({ failureReason })),
      }) as unknown as Environment,
  );

test("keeps an interruption for the first caller, and nothing else", async () => {
  const held = notice("interrupted-restart");
  held.hold(event("failed", "usage-limit"));
  held.hold(event("unknown"));
  held.hold(event("cut-off", "interrupted-restart"));
  // Two callers at once still make one notification.
  const answers = await Promise.all([held.take(), held.take()]);
  expect(answers.map((answer) => answer?.attentionId ?? null)).toEqual(["cut-off", null]);
});

test("once a window has asked, windows hear an interruption live", async () => {
  const held = notice("interrupted-restart");
  expect(await held.take()).toBeNull();
  held.hold(event("late", "interrupted-restart"));
  expect(await held.take()).toBeNull();
});

test("says nothing of work that was looked at, carried on or removed since", async () => {
  for (const held of [notice(), notice("usage-limit"), new InterruptionNotice(async () => null)]) {
    held.hold(event("cut-off", "interrupted-update"));
    expect(await held.take()).toBeNull();
  }
});
