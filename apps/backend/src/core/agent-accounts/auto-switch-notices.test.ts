import { describe, expect, mock, test } from "bun:test";
import { AgentMailError } from "@orkestrator/protocol/agent-mail";
import { ORKESTRATOR_WORKSPACE_ID } from "@orkestrator/protocol/coordinator";
import { mailAutoSwitchNotice } from "./auto-switch-notices.js";

const NOTICE = {
  platform: "codex" as const,
  from: "a@example.com",
  to: "b@example.com",
  reason: "limit" as const,
  at: "2026-11-01T12:00:00.000Z",
};

const JUST_NOW = new Date().toISOString();
const DAY = 24 * 60 * 60_000;
const daysAgo = (days: number) => new Date(Date.now() - days * DAY).toISOString();

function storageWith(
  sendAgentMail: (...args: unknown[]) => Promise<unknown>,
  { lastTurn = JUST_NOW, more = [] as object[], workflows = [] as object[] } = {},
) {
  return {
    sendAgentMail,
    coordinators: {
      getCoordinatorReconciliationState: async () => ({
        workflows,
        workspaces: [
          {
            id: "coordinator-1",
            projectId: "project-1",
            lifecycleState: "ready",
            conversations: [
              { id: "main-1", tabId: "main-tab", role: "main", lastTurnStartedAt: lastTurn },
              { id: "side-1", tabId: "side-tab", role: "side" },
            ],
          },
          {
            id: "coordinator-2",
            projectId: "project-2",
            lifecycleState: "ready",
            conversations: [
              { id: "main-2", tabId: "main-tab-2", role: "main", lastTurnStartedAt: lastTurn },
            ],
          },
          ...more,
        ],
      }),
    },
  } as never;
}

describe("the notice of an automatic switch", () => {
  test("reaches each main coordinator, and no side agent", async () => {
    const send = mock(async () => ({}));
    await mailAutoSwitchNotice(storageWith(send), NOTICE, "this machine");
    expect(send).toHaveBeenCalledTimes(2);
    const [sender, message] = send.mock.calls[0] as unknown as [
      Record<string, unknown>,
      Record<string, string>,
    ];
    expect(sender).toMatchObject({ kind: "system", projectId: "project-1", source: "workflow" });
    expect(message.toTabId).toBe("main-tab");
    expect(message.subject).toContain("b@example.com");
    expect(message.body).toContain("a@example.com");
    expect(message.body).toContain("confirmed");
    expect(JSON.stringify(send.mock.calls)).not.toContain("side-tab");
  });

  test("carries the two accounts as facts and rides along instead of waking the coordinator", async () => {
    const send = mock(async () => ({}));
    await mailAutoSwitchNotice(storageWith(send), NOTICE, "mini");
    const [, , options] = send.mock.calls[0] as unknown as [
      unknown,
      unknown,
      { notice: unknown; rideAlong: boolean },
    ];
    expect(options.rideAlong).toBe(true);
    expect(options.notice).toEqual({
      resource: { kind: "account-switch", id: "codex", label: "mini" },
      accountSwitch: { provider: "Codex", from: "a@example.com", to: "b@example.com" },
      state: "account-switched",
      tone: "info",
    });
  });

  test("one coordinator refusing mail does not stop the others hearing", async () => {
    const send = mock(async (_sender: unknown, message: unknown) => {
      if ((message as { toTabId: string }).toTabId === "main-tab") throw new Error("mail is off");
      return {};
    });
    await mailAutoSwitchNotice(storageWith(send), NOTICE, "this machine");
    expect(send).toHaveBeenCalledTimes(2);
  });

  test("the same switch reaches a coordinator under one request id, so a retry cannot repeat it", async () => {
    const send = mock(async () => ({}));
    await mailAutoSwitchNotice(storageWith(send), NOTICE, "leaf");
    await mailAutoSwitchNotice(storageWith(send), NOTICE, "leaf");
    const ids = (send.mock.calls as unknown as Array<[unknown, { requestId: string }]>).map(
      ([, message]) => message.requestId,
    );
    expect(ids[0]).toBe(ids[2]);
    expect(ids[1]).toBe(ids[3]);
  });
});

describe("who the notice skips", () => {
  test("the coordinator a move was made for, whose own notice says so", async () => {
    const send = mock(async () => ({}));
    await mailAutoSwitchNotice(storageWith(send), NOTICE, "this machine", {
      quietProjectId: "project-1",
    });
    expect(send).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(send.mock.calls)).not.toContain('"main-tab"');
  });

  test("coordinators whose repository the command node hears about instead", async () => {
    const send = mock(async () => ({}));
    await mailAutoSwitchNotice(storageWith(send), NOTICE, "this machine", {
      hearsHere: async (projectId) => projectId === "project-2",
    });
    expect(send).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(send.mock.calls)).toContain('"main-tab-2"');
  });

  test("a sender that must retry is told a delivery failed", async () => {
    const send = mock(async () => {
      throw new Error("mail is off");
    });
    await expect(
      mailAutoSwitchNotice(storageWith(send), NOTICE, "leaf", { requireDelivery: true }),
    ).rejects.toThrow("mail is off");
  });

  test("a full mailbox is not a failure to retry: the others still hear, and it resolves", async () => {
    const send = mock(async (...args: unknown[]) => {
      const message = args[1] as { toTabId: string };
      if (message.toTabId === "main-tab")
        throw new AgentMailError("mailbox-backlog-full", "Recipient mailbox is full");
      return {};
    });
    await mailAutoSwitchNotice(storageWith(send), NOTICE, "leaf", { requireDelivery: true });
    expect(send).toHaveBeenCalledTimes(2);
  });

  test("a refusal that cannot change is not raised or asked again, whoever else must be retried", async () => {
    let storeFull = true;
    const send = mock(async (...args: unknown[]) => {
      const message = args[1] as { toTabId: string };
      if (message.toTabId === "main-tab") throw new AgentMailError("policy-denied", "refused");
      if (storeFull) throw new AgentMailError("store-full", "no room");
      return {};
    });
    const refusedBy = new Set<string>();
    const deliver = () =>
      mailAutoSwitchNotice(storageWith(send), NOTICE, "leaf", { requireDelivery: true, refusedBy });
    await expect(deliver()).rejects.toMatchObject({ code: "store-full" });
    expect(send).toHaveBeenCalledTimes(2);
    expect([...refusedBy]).toEqual(["main-1"]);
    storeFull = false;
    await deliver();
    expect(send).toHaveBeenCalledTimes(3);
    expect(send.mock.calls.at(-1)![1]).toMatchObject({ toTabId: "main-tab-2" });
  });

  test("a switch already placed in other words was delivered, so a retry resolves", async () => {
    const send = mock(async () => {
      throw new AgentMailError(
        "idempotency-conflict",
        "requestId was already used with different content",
      );
    });
    await mailAutoSwitchNotice(storageWith(send), NOTICE, "leaf", { requireDelivery: true });
    expect(send).toHaveBeenCalledTimes(2);
  });

  test("Orkestrator's own conversation, which refuses every such notice", async () => {
    const send = mock(async (...args: unknown[]) => {
      const { toTabId } = args[1] as { toTabId: string };
      if (toTabId === "home-tab") throw new AgentMailError("policy-denied", "refused");
      return {};
    });
    const home = {
      id: "home",
      projectId: ORKESTRATOR_WORKSPACE_ID,
      lifecycleState: "ready",
      conversations: [
        { id: "home-main", tabId: "home-tab", role: "main", lastTurnStartedAt: JUST_NOW },
      ],
    };
    // Raised, it would keep the notice in the leaf's outbox for good.
    await mailAutoSwitchNotice(storageWith(send, { more: [home] }), NOTICE, "leaf", {
      requireDelivery: true,
    });
    expect(send).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(send.mock.calls)).not.toContain("home-tab");
  });

  test("coordinators with no open work and no turn in the last day", async () => {
    const send = mock(async () => ({}));
    const running = {
      coordinatorId: "coordinator-2",
      kind: "environment",
      delegation: { state: "running" },
    };
    const finished = {
      coordinatorId: "coordinator-1",
      kind: "build-pipeline",
      terminalNotifiedAt: daysAgo(3),
    };
    await mailAutoSwitchNotice(
      storageWith(send, { lastTurn: daysAgo(2), workflows: [running, finished] }),
      NOTICE,
      "this machine",
    );
    expect(send).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(send.mock.calls)).toContain('"main-tab-2"');
  });

  test("a leaf's switch over a day old: it is no news, and may have been told before", async () => {
    const send = mock(async () => ({}));
    const from = { requireDelivery: true, outboxItem: { nodeId: "leaf", seq: 3 } };
    await mailAutoSwitchNotice(storageWith(send), { ...NOTICE, at: daysAgo(2) }, "leaf", from);
    expect(send).not.toHaveBeenCalled();
    await mailAutoSwitchNotice(storageWith(send), { ...NOTICE, at: JUST_NOW }, "leaf", from);
    expect(send).toHaveBeenCalledTimes(2);
    expect((send.mock.calls[0] as unknown[])[2]).toMatchObject({ outboxItem: from.outboxItem });
  });

  test("a switch delivered so long ago that its message is gone, so a retry resolves", async () => {
    const send = mock(async () => {
      throw new AgentMailError("already-delivered", "This request was already delivered");
    });
    await mailAutoSwitchNotice(storageWith(send), NOTICE, "leaf", { requireDelivery: true });
    expect(send).toHaveBeenCalledTimes(2);
  });
});
