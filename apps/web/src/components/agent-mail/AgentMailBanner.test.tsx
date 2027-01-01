import { COORDINATOR_DELEGATION_HOLD_REASON } from "@orkestrator/protocol/coordinator";
import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { renderInAppCommandScope } from "@/test/render-in-node-scope";
import type {
  AgentMailMailboxSnapshot,
  AgentMailMessageSummary,
  AgentMailSummaryEntry,
  MailboxPresence,
} from "@orkestrator/protocol/agent-mail";
import { agentMailStore } from "@/stores/agentMailStore";
import { FloatingNoticeLayer } from "@/components/ui/floating-notice";
import { formatAgentMailTime } from "./agent-mail-ui";
import { AgentMailBanner } from "./AgentMailBanner";

import * as backend from "@/lib/backend/agent-mail";
import { appCommandStore } from "@/test/app-command-store";

const mailboxId = "env-1\0tab-1";

function message(
  placement: AgentMailMessageSummary["placement"],
  placementReason?: string,
): AgentMailMessageSummary {
  return {
    version: 1,
    id: `message-${placement}`,
    threadId: "thread-1",
    requestId: "request-1",
    createdAt: new Date(0).toISOString(),
    from: { kind: "user" },
    toEnvironmentId: "env-1",
    toTabId: "tab-1",
    toIncarnationId: "incarnation-1",
    bodyBytes: 5,
    trust: "user",
    injectDepth: 0,
    threadDepth: 0,
    placement,
    ...(placementReason ? { placementReason } : {}),
    revision: 1,
  };
}

function install(
  placement: AgentMailMessageSummary["placement"],
  options: {
    placementReason?: string;
    presence?: MailboxPresence;
    policy?: "off" | "idle";
    noAgent?: boolean;
  } = {},
): void {
  const pending = placement === "pending-inject" || placement === "inject-held" ? 1 : 0;
  const failed = placement === "inject_failed" ? 1 : 0;
  const summary: AgentMailSummaryEntry = {
    mailboxId,
    projectId: "project-1",
    environmentId: "env-1",
    tabId: "tab-1",
    unreadCount: 1,
    userUnseenCount: 1,
    agentUnackedCount: 1,
    pendingInjectCount: pending,
    failedInjectCount: failed,
    revision: 2,
  };
  const snapshot: AgentMailMailboxSnapshot = {
    descriptor: {
      mailboxId,
      incarnationId: "incarnation-1",
      projectId: "project-1",
      projectName: "Project",
      environmentId: "env-1",
      environmentName: "Environment",
      environmentStatus: "running",
      tabId: "tab-1",
      tabType: "agent-native",
      title: "Claude 1",
      displayName: "Claude 1",
      tabOrdinal: 1,
      agent: "claude",
      kind: "native",
      presence: options.presence ?? "idle",
      injectPolicy: options.policy ?? "off",
      injectOverride: options.policy ?? "off",
      mutedInbound: false,
      mutedOutbound: false,
      unreadCount: 1,
      userUnseenCount: 1,
      agentUnackedCount: 1,
      pendingInjectCount: pending,
      failedInjectCount: failed,
      capabilities: options.noAgent
        ? { canPull: false, canSend: false, canInject: false }
        : { canPull: true, canSend: true, canInject: true },
    },
    messages: [message(placement, options.placementReason)],
    total: 1,
    offset: 0,
    limit: 100,
    revision: 2,
  };
  appCommandStore(agentMailStore).setState({
    revision: 2,
    summary: new Map([[mailboxId, summary]]),
    mailboxes: new Map([[mailboxId, snapshot]]),
    refreshSummary: async () => undefined,
    refreshMailbox: async () => undefined,
  });
}

describe("AgentMailBanner", () => {
  afterEach(() => mock.restore());
  beforeEach(() => {
    cleanup();
    appCommandStore(agentMailStore).setState(appCommandStore(agentMailStore).getInitialState());
  });

  test.each(["pending-inject", "stored", "inject_failed"] as const)(
    "a platform hold explains %s mail and prevents delivery until released",
    (placement) => {
      install(placement, { policy: placement === "stored" ? "off" : "idle" });
      const view = renderInAppCommandScope(
        <AgentMailBanner
          environmentId="env-1"
          tabId="tab-1"
          deliveryHeldReason="Codex is turned off. Turn it on to send."
        />,
      );
      if (placement !== "inject_failed")
        expect(
          screen.getByText("Delivery waiting: Codex is turned off. Turn it on to send."),
        ).toBeTruthy();
      expect(screen.queryByRole("button", { name: "Deliver now" }) === null).toBe(true);
      if (placement === "inject_failed")
        expect((screen.getByRole("button", { name: "Retry" }) as HTMLButtonElement).disabled).toBe(
          true,
        );
      view.rerender(<AgentMailBanner environmentId="env-1" tabId="tab-1" />);
      expect(screen.queryByText(/Delivery waiting: Codex/) === null).toBe(true);
      expect(
        screen.getByRole("button", {
          name: placement === "inject_failed" ? "Retry" : "Deliver now",
        }),
      ).toBeTruthy();
    },
  );

  test("a platform hold disables budget Resume until released and keeps the reason visible", async () => {
    install("inject-held", { placementReason: "loop-budget-exhausted" });
    const retry = spyOn(backend, "retryAgentMailInject").mockResolvedValue({
      ...message("pending-inject"),
      body: "hello",
    });
    const view = renderInAppCommandScope(
      <AgentMailBanner
        environmentId="env-1"
        tabId="tab-1"
        deliveryHeldReason="Codex is turned off. Turn it on to send."
      />,
    );
    expect(
      screen.getByText("Delivery paused: loop budget · Codex is turned off. Turn it on to send."),
    ).toBeTruthy();
    const resume = screen.getByRole("button", { name: "Resume" }) as HTMLButtonElement;
    expect(resume.disabled).toBe(true);
    fireEvent.click(resume);
    expect(retry).not.toHaveBeenCalled();
    expect(screen.queryByRole("button", { name: "Deliver now" }) === null).toBe(true);

    view.rerender(<AgentMailBanner environmentId="env-1" tabId="tab-1" />);
    expect(screen.getByText("Delivery paused: loop budget")).toBeTruthy();
    expect((screen.getByRole("button", { name: "Resume" }) as HTMLButtonElement).disabled).toBe(
      false,
    );
    fireEvent.click(screen.getByRole("button", { name: "Resume" }));
    await waitFor(() =>
      expect(retry).toHaveBeenCalledWith("env-1", "tab-1", "message-inject-held"),
    );
  });

  test.each([
    ["stored", undefined, "bg-primary"],
    ["inject_failed", undefined, "bg-failure"],
    ["inject-held", "loop-budget-exhausted", "bg-yellow-300"],
  ] as const)("uses the expected tone for %s", (placement, placementReason, color) => {
    install(placement, { placementReason });
    renderInAppCommandScope(<AgentMailBanner environmentId="env-1" tabId="tab-1" />);
    expect(
      screen.getByRole("region", { name: "Agent mail" }).querySelector(`.${color}`),
    ).toBeTruthy();
  });

  test("shows the inbox count in a collapsed pill and newest sender, time and subject in the card", () => {
    install("stored");
    const mailbox = appCommandStore(agentMailStore).getState().mailboxes.get(mailboxId)!;
    mailbox.messages = [
      {
        ...message("stored"),
        id: "newest",
        subject: "Newest subject",
        createdAt: "2026-11-06T10:00:00.000Z",
        from: { kind: "user" },
      },
      { ...message("stored"), id: "oldest", subject: "Old subject" },
    ];
    const original = globalThis.ResizeObserver;
    globalThis.ResizeObserver = class {
      observe() {}
      disconnect() {}
      unobserve() {}
    } as unknown as typeof ResizeObserver;
    try {
      // The zero-layout happy-dom anchor is measured as an overlay; fold it explicitly.
      renderInAppCommandScope(
        <FloatingNoticeLayer>
          <AgentMailBanner environmentId="env-1" tabId="tab-1" />
        </FloatingNoticeLayer>,
      );
      expect(screen.getByText("Newest subject")).toBeTruthy();
      expect(
        screen.getByText(`You · ${formatAgentMailTime(mailbox.messages[0]!.createdAt)}`),
      ).toBeTruthy();
      expect(screen.queryByText("Old subject") === null).toBe(true);
      fireEvent.click(screen.getByRole("button", { name: "Minimize Agent mail" }));
      const pill = screen.getByRole("button", {
        name: "Agent mail: 2 messages in inbox · pull only",
      });
      expect(pill.textContent).toBe("2");
      fireEvent.click(pill);
      expect(screen.getByText("Newest subject")).toBeTruthy();
    } finally {
      globalThis.ResizeObserver = original;
    }
  });

  test("surfaces pull-only pending delivery in the recipient tab", () => {
    install("stored", { policy: "off" });
    renderInAppCommandScope(<AgentMailBanner environmentId="env-1" tabId="tab-1" />);
    expect(screen.getByText("1 message in inbox · pull only")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Deliver now" })).toBeTruthy();
    // Mail is read inline in the transcript; the banner links to no panel.
    expect(screen.queryByRole("button", { name: "View" }) === null).toBe(true);
  });

  test("releases newest-first snapshots oldest first, preserving send order for timestamp ties", async () => {
    install("stored");
    const snapshot = appCommandStore(agentMailStore).getState().mailboxes.get(mailboxId)!;
    snapshot.messages = [
      { ...message("stored"), id: "newer", createdAt: "2026-11-03T12:00:01.000Z" },
      { ...message("stored"), id: "earlier-tie", createdAt: "2026-11-03T12:00:00.000Z" },
      { ...message("stored"), id: "later-tie", createdAt: "2026-11-03T12:00:00.000Z" },
    ];
    const deliver = spyOn(backend, "deliverAgentMailNow").mockResolvedValue({
      ...message("injected"),
      body: "hello",
    });
    renderInAppCommandScope(<AgentMailBanner environmentId="env-1" tabId="tab-1" />);
    fireEvent.click(screen.getByRole("button", { name: "Deliver now" }));
    await waitFor(() => expect(deliver).toHaveBeenCalledTimes(3));
    expect(deliver.mock.calls.map((call) => call[2])).toEqual([
      "earlier-tie",
      "later-tie",
      "newer",
    ]);
  });

  test.each([
    ["Deliver now", "stored", "deliverAgentMailNow"],
    ["Retry", "inject_failed", "retryAgentMailInject"],
    ["Discard", "pending-inject", "discardAgentMailInject"],
  ] as const)(
    "%s pressed twice quickly sends one request and is busy until it settles",
    async (name, placement, method) => {
      install(placement, { policy: placement === "stored" ? "off" : "idle" });
      let release!: () => void;
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      const request = spyOn(backend, method).mockImplementation((async () => {
        await held;
        return { ...message("injected"), body: "hello" };
      }) as never);
      renderInAppCommandScope(<AgentMailBanner environmentId="env-1" tabId="tab-1" />);
      const button = screen.getByRole("button", { name }) as HTMLButtonElement;
      fireEvent.click(button);
      fireEvent.click(button);
      expect(request).toHaveBeenCalledTimes(1);
      await waitFor(() => expect(button.disabled).toBe(true));
      release();
      await waitFor(() => expect(button.disabled).toBe(false));
      expect(request).toHaveBeenCalledTimes(1);
    },
  );

  test("continues after a refusal and refreshes partial success while showing the refused item", async () => {
    install("stored");
    const snapshot = appCommandStore(agentMailStore).getState().mailboxes.get(mailboxId)!;
    snapshot.messages = ["first", "refused", "last"].map((id) => ({ ...message("stored"), id }));
    const deliver = spyOn(backend, "deliverAgentMailNow")
      .mockResolvedValueOnce({ ...message("injected"), body: "hello" })
      .mockRejectedValueOnce(new Error("Thread reply limit reached"))
      .mockResolvedValueOnce({ ...message("injected"), body: "hello" });
    const refreshMailbox = mock(async () => undefined);
    const refreshSummary = mock(async () => undefined);
    appCommandStore(agentMailStore).setState({ refreshMailbox, refreshSummary });
    renderInAppCommandScope(<AgentMailBanner environmentId="env-1" tabId="tab-1" />);
    await waitFor(() => expect(refreshMailbox).toHaveBeenCalled());
    const mailboxCalls = refreshMailbox.mock.calls.length;
    const summaryCalls = refreshSummary.mock.calls.length;
    fireEvent.click(screen.getByRole("button", { name: "Deliver now" }));
    await waitFor(() =>
      expect(screen.getByRole("alert").textContent).toContain(
        "refused: Thread reply limit reached",
      ),
    );
    expect(deliver.mock.calls.map((call) => call[2])).toEqual(["first", "refused", "last"]);
    expect(refreshMailbox.mock.calls.length).toBeGreaterThan(mailboxCalls);
    expect(refreshSummary.mock.calls.length).toBeGreaterThan(summaryCalls);
  });

  test("describes the pending action when pending and inherited pull-only inbox mail coexist", async () => {
    install("pending-inject");
    const snapshot = appCommandStore(agentMailStore).getState().mailboxes.get(mailboxId)!;
    snapshot.descriptor.injectOverride = "inherit";
    snapshot.messages.push(message("stored"));
    const deliver = spyOn(backend, "deliverAgentMailNow").mockResolvedValue({
      ...message("injected"),
      body: "hello",
    });
    renderInAppCommandScope(<AgentMailBanner environmentId="env-1" tabId="tab-1" />);
    expect(screen.getByText("1 message waiting · delivers when this agent is idle")).toBeTruthy();
    expect(screen.queryByText(/pull only/) === null).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Deliver now" }));
    await waitFor(() =>
      expect(deliver).toHaveBeenCalledWith("env-1", "tab-1", "message-pending-inject"),
    );
    expect(deliver).toHaveBeenCalledTimes(1);
  });

  test("says mail for a tab with no agent is waiting, and offers no delivery it cannot make", () => {
    for (const policy of ["off", "idle"] as const) {
      install("stored", { placementReason: "recipient-cannot-inject", policy, noAgent: true });
      const view = renderInAppCommandScope(<AgentMailBanner environmentId="env-1" tabId="tab-1" />);
      expect(screen.getByText("1 message in inbox · waiting for an agent")).toBeTruthy();
      expect(screen.queryByRole("button", { name: "Deliver now" }) === null).toBe(true);
      view.unmount();
    }
  });

  test("stored external mail makes no promise of automatic delivery", () => {
    install("stored", { noAgent: true });
    const snapshot = appCommandStore(agentMailStore).getState().mailboxes.get(mailboxId)!;
    snapshot.messages[0]!.trust = "external";
    renderInAppCommandScope(<AgentMailBanner environmentId="env-1" tabId="tab-1" />);
    expect(screen.getByText("1 message in inbox · waiting for an agent")).toBeTruthy();
    expect(screen.queryByText(/send a first message|and deliver/) === null).toBe(true);
    expect(screen.queryByRole("button", { name: "Deliver now" }) === null).toBe(true);
  });

  test("counts only inbox mail, not delivered or expired mail the agent never acknowledged", () => {
    install("stored", { policy: "off" });
    const state = appCommandStore(agentMailStore).getState();
    state.summary.get(mailboxId)!.agentUnackedCount = 27;
    state.mailboxes
      .get(mailboxId)!
      .messages.push(
        { ...message("injected"), id: "delivered" },
        { ...message("expired", "sender-deleted"), id: "expired" },
      );
    renderInAppCommandScope(<AgentMailBanner environmentId="env-1" tabId="tab-1" />);
    expect(screen.getByText("1 message in inbox · pull only")).toBeTruthy();
  });

  test("untrusted inbox mail says why it is not delivered and offers no Deliver now", () => {
    install("stored", { policy: "off" });
    const messages = appCommandStore(agentMailStore).getState().mailboxes.get(mailboxId)!.messages;
    messages[0]!.trust = "external";
    messages.push({ ...message("stored"), id: "cross", trust: "cross-project" });
    renderInAppCommandScope(<AgentMailBanner environmentId="env-1" tabId="tab-1" />);
    const text = screen.getByText(/^2 messages in inbox · Mail from another project/);
    expect(text.classList.contains("truncate")).toBe(false);
    expect(screen.queryByRole("button", { name: "Deliver now" }) === null).toBe(true);
  });

  test("a muted tab's inbox mail offers no Deliver now", () => {
    install("stored", { policy: "off" });
    appCommandStore(agentMailStore).getState().mailboxes.get(mailboxId)!.descriptor.mutedInbound =
      true;
    renderInAppCommandScope(<AgentMailBanner environmentId="env-1" tabId="tab-1" />);
    expect(
      screen.getByText("1 message in inbox · Incoming mail is muted for this tab."),
    ).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Deliver now" }) === null).toBe(true);
  });

  test("counts deliverable and undeliverable inbox mail separately", () => {
    install("stored", { policy: "off" });
    appCommandStore(agentMailStore)
      .getState()
      .mailboxes.get(mailboxId)!
      .messages.push({ ...message("stored"), id: "external", trust: "external" });
    renderInAppCommandScope(<AgentMailBanner environmentId="env-1" tabId="tab-1" />);
    expect(screen.getByText("1 message in inbox · pull only · 1 can't be delivered")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Deliver now" })).toBeTruthy();
  });

  test("explains that a delegation report waits for the worker turn", () => {
    install("inject-held", { placementReason: COORDINATOR_DELEGATION_HOLD_REASON });
    renderInAppCommandScope(<AgentMailBanner environmentId="env-1" tabId="tab-1" />);
    expect(
      screen
        .getByText("Worker report waiting · delivers when the worker turn ends")
        .classList.contains("truncate"),
    ).toBe(false);
    expect(screen.queryByText(/agent is idle/) === null).toBe(true);
    expect(screen.queryByRole("button", { name: "Deliver now" }) === null).toBe(true);
  });

  test("a held worker report speaks for the card over account notices waiting to ride along", () => {
    install("inject-held", { placementReason: COORDINATOR_DELEGATION_HOLD_REASON });
    const state = appCommandStore(agentMailStore).getState();
    const snapshot = state.mailboxes.get(mailboxId)!;
    snapshot.messages[0] = {
      ...snapshot.messages[0]!,
      from: {
        kind: "node",
        nodeId: "bk_leaf",
        nodeName: "mbp3",
        role: "agent",
        projectId: "project-1",
        environmentId: "worker-env",
        tabId: "startup-agent",
        title: "search-workflows-plan",
      },
      subject: "Search workflows: implementation plan",
    };
    // Newer than the report, as the account notices in the reported case were.
    for (const index of [1, 2]) {
      snapshot.messages.unshift({
        ...message("pending-inject"),
        id: `rider-${index}`,
        createdAt: new Date(index * 60_000).toISOString(),
        from: {
          kind: "system",
          projectId: "project-1",
          source: "workflow",
          resourceId: "account-auto-switch:claude",
        },
        subject: "Claude Code moved to b@example.com on mini",
        rideAlong: true,
      });
    }
    state.summary.get(mailboxId)!.pendingInjectCount = 3;
    renderInAppCommandScope(<AgentMailBanner environmentId="env-1" tabId="tab-1" />);
    expect(
      screen.getByText("Worker report waiting · delivers when the worker turn ends"),
    ).toBeTruthy();
    expect(screen.getByText("Search workflows: implementation plan")).toBeTruthy();
    expect(screen.queryByText(/moved to b@example.com/) === null).toBe(true);
    expect(screen.queryByRole("button", { name: "Deliver now" }) === null).toBe(true);
  });

  test("account notices waiting to ride along alone show no card", () => {
    install("pending-inject", { policy: "idle" });
    const snapshot = appCommandStore(agentMailStore).getState().mailboxes.get(mailboxId)!;
    snapshot.messages[0] = { ...snapshot.messages[0]!, rideAlong: true };
    renderInAppCommandScope(<AgentMailBanner environmentId="env-1" tabId="tab-1" />);
    expect(screen.queryByText(/waiting/) === null).toBe(true);
    expect(screen.queryByRole("button", { name: "Deliver now" }) === null).toBe(true);
  });

  test("counts and previews use one mailbox snapshot while a newer summary is hydrating", () => {
    install("pending-inject", { policy: "idle" });
    const state = appCommandStore(agentMailStore).getState();
    const snapshot = state.mailboxes.get(mailboxId)!;
    snapshot.messages[0] = { ...snapshot.messages[0]!, rideAlong: true };
    state.summary.get(mailboxId)!.pendingInjectCount = 120;
    state.summary.get(mailboxId)!.failedInjectCount = 1;
    state.summary.get(mailboxId)!.revision = snapshot.revision + 1;
    renderInAppCommandScope(<AgentMailBanner environmentId="env-1" tabId="tab-1" />);
    expect(screen.queryByRole("region", { name: "Agent mail" }) === null).toBe(true);
  });

  test("one ordinary pending message and two riders count as one waiting message", async () => {
    install("pending-inject", { policy: "idle" });
    const state = appCommandStore(agentMailStore).getState();
    const snapshot = state.mailboxes.get(mailboxId)!;
    snapshot.messages.push(
      ...[1, 2].map((index) => ({
        ...message("pending-inject"),
        id: `rider-${index}`,
        rideAlong: true as const,
      })),
    );
    snapshot.total = 3;
    state.summary.get(mailboxId)!.pendingInjectCount = 3;
    const deliver = spyOn(backend, "deliverAgentMailNow").mockResolvedValue({
      ...message("injected"),
      body: "hello",
    });
    renderInAppCommandScope(<AgentMailBanner environmentId="env-1" tabId="tab-1" />);
    expect(screen.getByText("1 message waiting · delivers when this agent is idle")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Deliver now" }));
    await waitFor(() =>
      expect(deliver).toHaveBeenCalledWith("env-1", "tab-1", "message-pending-inject"),
    );
    expect(deliver).toHaveBeenCalledTimes(1);
  });

  test.each([false, true])(
    "rehydrates 120 riders from a default page before showing a card (older report: %s)",
    async (withReport) => {
      install("pending-inject", { policy: "idle" });
      const store = appCommandStore(agentMailStore);
      const state = store.getState();
      const snapshot = state.mailboxes.get(mailboxId)!;
      const riders = Array.from({ length: 120 }, (_, index) => ({
        ...message("pending-inject"),
        id: `rider-${index}`,
        rideAlong: true as const,
        createdAt: new Date((120 - index) * 60_000).toISOString(),
      }));
      const report = {
        ...message("inject-held", COORDINATOR_DELEGATION_HOLD_REASON),
        subject: "Older worker report",
      };
      const complete = {
        ...snapshot,
        messages: withReport ? [...riders, report] : riders,
        total: withReport ? 121 : 120,
        limit: 200,
      };
      snapshot.messages = riders.slice(0, 100);
      snapshot.total = complete.total;
      state.summary.get(mailboxId)!.pendingInjectCount = complete.total;
      let finish!: () => void;
      const refreshMailbox = mock(
        () =>
          new Promise<void>((resolve) => {
            finish = () => {
              store.getState().setMailbox(complete);
              resolve();
            };
          }),
      );
      store.setState({ refreshMailbox });
      renderInAppCommandScope(<AgentMailBanner environmentId="env-1" tabId="tab-1" />);
      expect(screen.queryByRole("region", { name: "Agent mail" }) === null).toBe(true);
      expect(refreshMailbox).toHaveBeenCalledWith("env-1", "tab-1");
      finish();
      await waitFor(() => expect(store.getState().mailboxes.get(mailboxId)).toBe(complete));
      if (withReport) {
        await waitFor(() => expect(screen.getByText("Older worker report")).toBeTruthy());
        expect(
          screen.getByText("Worker report waiting · delivers when the worker turn ends"),
        ).toBeTruthy();
      } else {
        expect(screen.queryByRole("region", { name: "Agent mail" }) === null).toBe(true);
      }
      expect(screen.queryByText(/20 messages waiting/) === null).toBe(true);
      expect(screen.queryByRole("button", { name: "Deliver now" }) === null).toBe(true);
    },
  );

  test("rehydrates its authoritative summary even when cached state has a revision", async () => {
    install("stored", { policy: "off" });
    const refreshSummary = mock(async () => undefined);
    appCommandStore(agentMailStore).setState({ refreshSummary });
    renderInAppCommandScope(<AgentMailBanner environmentId="env-1" tabId="tab-1" />);
    await waitFor(() => expect(refreshSummary).toHaveBeenCalledTimes(1));
  });

  test("surfaces failed and loop-paused delivery actions", () => {
    install("inject_failed", { placementReason: "rejected" });
    const view = renderInAppCommandScope(<AgentMailBanner environmentId="env-1" tabId="tab-1" />);
    expect(screen.getByText("Delivery failed: rejected")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Retry" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Discard" })).toBeTruthy();

    install("inject-held", { placementReason: "loop-budget-exhausted" });
    view.rerender(<AgentMailBanner environmentId="env-1" tabId="tab-1" />);
    expect(screen.getByText("Delivery paused: loop budget")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Resume" })).toBeTruthy();
  });

  test.each([
    ["pending-inject", undefined],
    ["inject-held", "loop-budget-exhausted"],
    ["inject-held", "hourly-limit"],
  ] as const)(
    "discards the displayed %s delivery (%s) and refreshes the banner",
    async (placement, placementReason) => {
      install(placement, { placementReason });
      const store = appCommandStore(agentMailStore);
      const snapshot = store.getState().mailboxes.get(mailboxId)!;
      const discarded = { ...snapshot.messages[0]!, discardedAt: new Date(1).toISOString() };
      const discard = spyOn(backend, "discardAgentMailInject").mockResolvedValue({
        ...discarded,
        body: "hello",
      });
      const refreshSummary = mock(async () => undefined);
      store.setState({
        refreshSummary,
        refreshMailbox: async () => {
          if (discard.mock.calls.length > 0) {
            store.setState({
              mailboxes: new Map([[mailboxId, { ...snapshot, messages: [discarded] }]]),
            });
          }
        },
      });
      renderInAppCommandScope(<AgentMailBanner environmentId="env-1" tabId="tab-1" />);
      await waitFor(() => expect(refreshSummary).toHaveBeenCalledTimes(1));

      fireEvent.click(screen.getByRole("button", { name: "Discard" }));

      await waitFor(() =>
        expect(screen.queryByRole("region", { name: "Agent mail" }) === null).toBe(true),
      );
      expect(discard).toHaveBeenCalledWith("env-1", "tab-1", discarded.id);
      expect(refreshSummary).toHaveBeenCalledTimes(2);
    },
  );

  test.each(["Retry", "Discard"])("shows the error when %s is refused", async (action) => {
    install("inject_failed", { placementReason: "rejected" });
    const command = spyOn(
      backend,
      action === "Retry" ? "retryAgentMailInject" : "discardAgentMailInject",
    ).mockRejectedValue(new Error("Delivery changed. Try again."));
    renderInAppCommandScope(<AgentMailBanner environmentId="env-1" tabId="tab-1" />);
    fireEvent.click(screen.getByRole("button", { name: action }));

    expect((await screen.findByRole("alert")).textContent).toBe("Delivery changed. Try again.");
    expect(command).toHaveBeenCalledWith("env-1", "tab-1", "message-inject_failed");
    expect(screen.getByRole("button", { name: action })).toBeTruthy();
  });

  for (const [placement, placementReason, text] of [
    ["inject-held", "hourly-limit", "Delivery paused: hourly limit · resumes on its own"],
    ["pending-inject", "retrying", "Delivery was refused · retrying automatically"],
    ["pending-inject", "plan-mode", "Delivery waits while this tab is in Plan mode"],
    [
      "pending-inject",
      "verifying",
      "Checking whether the last delivery arrived · retries automatically",
    ],
  ] as const)
    test(`explains ${placementReason} delivery`, () => {
      install(placement, { placementReason });
      renderInAppCommandScope(<AgentMailBanner environmentId="env-1" tabId="tab-1" />);
      expect(screen.getByText(text)).toBeTruthy();
    });

  test("explains a compose draft hold", () => {
    install("pending-inject", { presence: "draft", policy: "idle" });
    renderInAppCommandScope(<AgentMailBanner environmentId="env-1" tabId="tab-1" />);
    expect(screen.getByText("Delivery waits while this draft has focus")).toBeTruthy();
  });
});
