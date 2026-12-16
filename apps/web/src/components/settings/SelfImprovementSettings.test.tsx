import { afterEach, describe, expect, mock, test } from "bun:test";
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import type {
  SelfImprovementRunStart,
  SelfImprovementRunSummary,
  SelfImprovementStatus,
} from "@orkestrator/protocol/self-improvement";
import { renderInAppCommandScope } from "@/test/render-in-node-scope";
import type { AppConfig } from "@/types";
import { AccountMachineProvider } from "./account-machine";
import {
  SelfImprovementSettings,
  type SelfImprovementSettingsProps,
} from "./SelfImprovementSettings";

afterEach(cleanup);

const RUN: SelfImprovementRunSummary = {
  digestId: "20261109T090000Z-abc",
  trigger: "manual",
  startedAt: "2026-11-09T09:00:00.000Z",
  finishedAt: "2026-11-09T09:04:00.000Z",
  outcome: "succeeded",
  created: [
    {
      ticket: "418",
      signature: "insight:use-mise-not-npm",
      title: "Agents keep reaching for npm",
    },
  ],
  linked: [],
  verified: [{ ticket: "412", signature: "local-server:bridge.exited:codex:SIGKILL" }],
  fixFailed: [{ ticket: "414", signature: "storage:snapshot.failed:ENOSPC", verdict: "unchanged" }],
  partly: [],
  markedFixed: [],
  reopenedFromBoard: [],
  ignoredDeleted: [],
  wouldCreate: [],
  heldForTomorrow: 0,
  belowBar: 4,
  conversations: {
    enabled: true,
    read: 12,
    waiting: 0,
    notesAdded: 9,
    themes: 3,
    costUsd: 0.41,
    heldForTomorrow: 1,
    errors: [],
  },
};

function status(overrides: Partial<SelfImprovementStatus> = {}): SelfImprovementStatus {
  return {
    enabled: true,
    settings: { projectId: "p1", conversationReview: true, dailyRun: false },
    project: { id: "p1", name: "orkestrator-v2" },
    running: null,
    lastRun: RUN,
    nextDailyRunAt: null,
    tracked: [
      {
        signature: "insight:use-mise-not-npm",
        title: "Agents keep reaching for npm",
        kind: "insight",
        status: "tracking",
        ticket: "418",
        verdict: "tracking",
        baseline: 0.25,
        unit: "of conversations",
        createdAt: "2026-11-02T14:30:00.000Z",
        updatedAt: "2026-11-09T09:04:00.000Z",
      },
      {
        signature: "local-server:bridge.exited:codex:SIGKILL",
        title: "local-server bridge.exited (codex): SIGKILL",
        kind: "diagnostics",
        status: "verified",
        ticket: "412",
        verdict: "improved",
        baseline: 5.1,
        unit: "per day",
        updatedAt: "2026-11-09T09:04:00.000Z",
      },
    ],
    themes: [
      {
        slug: "use-mise-not-npm",
        title: "Agents keep reaching for npm",
        kind: "repeated-instruction",
        fixWhere: "instructions",
        summary: "You keep telling agents to use mise for tests and installs.",
        conversations: 3,
        severity: 2,
        updatedAt: "2026-11-09T09:04:00.000Z",
      },
    ],
    models: { notes: "claude-sonnet-5-5", themes: "claude-opus-5-5" },
    limits: { diagnosticsTicketsPerDay: 3, insightTicketsPerDay: 2, conversationPartsPerRun: 30 },
    ...overrides,
  };
}

function fakeApi(initial: SelfImprovementStatus) {
  let current = initial;
  const api = {
    getSelfImprovementStatus: mock(async () => current),
    runSelfImprovement: mock(
      async (_options?: { dryRun?: boolean }): Promise<SelfImprovementRunStart> => ({
        started: true,
        status: (current = {
          ...current,
          running: { trigger: "manual", startedAt: RUN.startedAt, step: "reading-conversations" },
        }),
      }),
    ),
    getProjects: mock(async () => [
      { id: "p1", name: "orkestrator-v2" },
      { id: "p2", name: "my-app" },
    ]),
    patchGlobalConfig: mock(
      async (patch: { selfImprovement?: SelfImprovementStatus["settings"] }) => {
        current = { ...current, settings: { ...current.settings, ...patch.selfImprovement } };
        return { global: { selfImprovement: patch.selfImprovement } } as unknown as AppConfig;
      },
    ),
    set(next: SelfImprovementStatus) {
      current = next;
    },
  };
  return api;
}

function render(
  api: ReturnType<typeof fakeApi>,
  machine?: string | null,
  openTicket?: SelfImprovementSettingsProps["openTicket"],
  pollMs?: SelfImprovementSettingsProps["pollMs"],
) {
  const props = { api: api as unknown as SelfImprovementSettingsProps["api"], openTicket, pollMs };
  return renderInAppCommandScope(
    machine === undefined ? (
      <SelfImprovementSettings {...props} />
    ) : (
      <AccountMachineProvider value={{ machine, name: null }}>
        <SelfImprovementSettings {...props} />
      </AccountMachineProvider>
    ),
  );
}

describe("Settings → Self-improvement", () => {
  test("shows the last run, tracked tickets and themes", async () => {
    render(fakeApi(status()));
    expect((await screen.findAllByText("Agents keep reaching for npm")).length).toBeGreaterThan(0);
    expect(screen.getByText("Fixed and confirmed")).toBeTruthy();
    // Tracked problems appear by title, not by signature.
    expect(screen.getAllByText("local-server bridge.exited (codex): SIGKILL").length).toBe(2);
    expect(screen.getByText("Fix did not work, moved back to the backlog")).toBeTruthy();
    expect(screen.getByText(/read 12 parts, 9 new notes, 3 themes/)).toBeTruthy();
    expect(screen.getByText(/about \$0\.41 at list prices/)).toBeTruthy();
    expect(screen.getByText("Confirmed fixed")).toBeTruthy();
    expect(screen.getByText("Fix in instructions")).toBeTruthy();
    expect(
      screen.getByText(/Sonnet 5\.5 reads each conversation, Opus 5\.5 groups the notes/),
    ).toBeTruthy();
  });

  test("lists what a command node's run read from each connected machine", async () => {
    render(
      fakeApi(
        status({
          lastRun: {
            ...RUN,
            machines: [
              {
                nodeId: "bk_vps",
                name: "VPS",
                diagnostics: "read",
                appVersion: "2.31.0",
                conversations: "read",
                conversationParts: 4,
              },
              {
                nodeId: "bk_old",
                name: "Old laptop",
                diagnostics: "needs-update",
                conversations: "needs-update",
                conversationParts: 0,
              },
              {
                nodeId: "bk_away",
                name: "Away",
                diagnostics: "failed",
                conversations: "off",
                conversationParts: 0,
              },
            ],
          },
        }),
      ),
    );
    expect(await screen.findByText("Attempted reads from 3 connected machines")).toBeTruthy();
    const item = (name: string) => screen.getByText(name).closest("li")?.textContent;
    expect(item("VPS")).toBe("VPS (app 2.31.0): diagnostics, 4 conversation parts reviewed");
    expect(item("Old laptop")).toBe("Old laptop: needs an update to take part");
    expect(item("Away")).toBe("Away: diagnostics could not be read");
  });

  test("a run that read no other machine lists none", async () => {
    render(fakeApi(status()));
    await screen.findAllByText("Agents keep reaching for npm");
    expect(screen.queryByText(/connected machine/) === null).toBe(true);
  });

  test("Run now starts a run and follows it", async () => {
    const api = fakeApi(status());
    render(api);
    const button = await screen.findByRole("button", { name: /Run now/ });
    fireEvent.click(button);
    await waitFor(() => expect(api.runSelfImprovement).toHaveBeenCalledWith({ dryRun: false }));
    expect(await screen.findByRole("status")).toBeTruthy();
    expect(screen.getByRole("status").textContent).toContain("Reading conversations");
    expect((screen.getByRole("button", { name: /Run now/ }) as HTMLButtonElement).disabled).toBe(
      true,
    );
  });

  test("Preview asks for a dry run, and a refusal is explained", async () => {
    const api = fakeApi(
      status({
        settings: { projectId: null, conversationReview: true, dailyRun: false },
        project: null,
        lastRun: null,
      }),
    );
    api.runSelfImprovement.mockImplementationOnce(async () => ({
      started: false,
      refusal: "no-project" as const,
      status: await api.getSelfImprovementStatus(),
    }));
    render(api);
    expect(await screen.findByText(/No runs yet/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /Preview/ }));
    await waitFor(() => expect(api.runSelfImprovement).toHaveBeenCalledWith({ dryRun: true }));
    expect(
      await screen.findByText("Choose the project that should receive tickets first."),
    ).toBeTruthy();
  });

  test("switches save the whole settings object through a config patch", async () => {
    const api = fakeApi(status());
    render(api);
    const daily = await screen.findByRole("switch", { name: "Run daily" });
    fireEvent.click(daily);
    await waitFor(() =>
      expect(api.patchGlobalConfig).toHaveBeenCalledWith({
        selfImprovement: { projectId: "p1", conversationReview: true, dailyRun: true },
      }),
    );
    fireEvent.click(screen.getByRole("switch", { name: "Review conversations" }));
    await waitFor(() =>
      expect(api.patchGlobalConfig).toHaveBeenLastCalledWith({
        selfImprovement: { projectId: "p1", conversationReview: false, dailyRun: true },
      }),
    );
  });

  test("a switch flips before the save answers and rolls back when it fails (ui-performance 2006, FB-10a)", async () => {
    const api = fakeApi(status());
    let reject!: (error: Error) => void;
    api.patchGlobalConfig.mockImplementationOnce(
      () => new Promise<AppConfig>((_resolve, fail) => (reject = fail)),
    );
    render(api, undefined, undefined, { idle: 10, running: 10 });
    const daily = await screen.findByRole("switch", { name: "Run daily" });
    expect(daily.getAttribute("aria-checked")).toBe("false");
    fireEvent.click(daily);
    expect(daily.getAttribute("aria-checked")).toBe("true");
    await waitFor(() => expect(api.patchGlobalConfig).toHaveBeenCalledTimes(1));
    const conversation = screen.getByRole("switch", { name: "Review conversations" });
    const polled = status();
    api.getSelfImprovementStatus.mockResolvedValue({
      ...polled,
      settings: { ...polled.settings, conversationReview: false },
    });
    await waitFor(() => expect(conversation.getAttribute("aria-checked")).toBe("false"));
    expect(daily.getAttribute("aria-checked")).toBe("true");
    // Every successful poll clears the error. Hold all subsequent replies
    // while checking rollback, even if several intervals fire during act.
    api.getSelfImprovementStatus.mockImplementation(() => new Promise(() => {}));
    await act(async () => reject(new Error("offline")));
    await waitFor(() => expect(daily.getAttribute("aria-checked")).toBe("false"));
    expect(conversation.getAttribute("aria-checked")).toBe("false");
    expect(await screen.findByText("Could not save the setting. Try again.")).toBeTruthy();
  });

  test("a tracked ticket shows when it was created instead of its ticket id", async () => {
    render(fakeApi(status()));
    const created = new Date("2026-11-02T14:30:00.000Z").toLocaleString(undefined, {
      dateStyle: "medium",
      timeStyle: "short",
    });
    const row = await screen.findByRole("button", {
      name: "Open ticket: Agents keep reaching for npm",
      description: `Created ${created}`,
    });
    const time = within(row).getByText(created);
    expect(time.tagName).toBe("TIME");
    expect(time.getAttribute("dateTime")).toBe("2026-11-02T14:30:00.000Z");
    expect(within(row).queryByText("#418")).toBe(null);
    // An older backend sends no creation time: the row shows neither.
    const older = screen.getByRole("button", {
      name: "Open ticket: local-server bridge.exited (codex): SIGKILL",
      description: "",
    });
    expect(older.querySelector("time")).toBe(null);
    expect(within(older).queryByText("#412")).toBe(null);
  });

  test("a tracked ticket opens on the board of the project that holds it", async () => {
    const openTicket = mock((_projectId: string, _ticketId: string) => {});
    render(fakeApi(status()), undefined, openTicket);
    fireEvent.click(
      await screen.findByRole("button", { name: "Open ticket: Agents keep reaching for npm" }),
    );
    expect(openTicket).toHaveBeenLastCalledWith("p1", "418");
    // A ticket number in the last run's lists opens it too.
    fireEvent.click(screen.getByRole("button", { name: /^Open ticket 412:/ }));
    expect(openTicket).toHaveBeenLastCalledWith("p1", "412");
  });

  test("a ticket filed under an earlier project opens there, not on the receiving project", async () => {
    const openTicket = mock((_projectId: string, _ticketId: string) => {});
    const current = status();
    render(
      fakeApi(
        status({
          tracked: current.tracked.map((item) =>
            item.ticket === "418" ? { ...item, projectId: "p2" } : { ...item, projectId: "p1" },
          ),
        }),
      ),
      undefined,
      openTicket,
    );
    fireEvent.click(
      await screen.findByRole("button", { name: "Open ticket: Agents keep reaching for npm" }),
    );
    expect(openTicket).toHaveBeenLastCalledWith("p2", "418");
    // The last run's reference finds its project through the tracked problem.
    fireEvent.click(screen.getByRole("button", { name: /^Open ticket 418:/ }));
    expect(openTicket).toHaveBeenLastCalledWith("p2", "418");
    fireEvent.click(screen.getByRole("button", { name: /^Open ticket 412:/ }));
    expect(openTicket).toHaveBeenLastCalledWith("p1", "412");
  });

  test("a ticket whose project no longer exists is plain text", async () => {
    const current = status();
    render(
      fakeApi(
        status({
          tracked: current.tracked.map((item) =>
            item.ticket === "418" ? { ...item, projectId: "deleted" } : item,
          ),
        }),
      ),
    );
    await screen.findByRole("button", { name: /^Open ticket 412:/ });
    expect(
      screen.queryByRole("button", { name: "Open ticket: Agents keep reaching for npm" }),
    ).toBe(null);
    expect(screen.queryByRole("button", { name: /^Open ticket 418:/ })).toBe(null);
  });

  test("tracked tickets are plain text while no project receives them", async () => {
    render(
      fakeApi(
        status({
          settings: { projectId: null, conversationReview: true, dailyRun: false },
          project: null,
        }),
      ),
    );
    expect((await screen.findAllByText("Agents keep reaching for npm")).length).toBeGreaterThan(0);
    expect(screen.queryByRole("button", { name: /Open ticket/ }) === null).toBe(true);
  });

  test("on another machine it says where it runs and calls nothing", async () => {
    const api = fakeApi(status());
    render(api, "leaf-2");
    expect(await screen.findByText(/runs on the machine this window runs on/)).toBeTruthy();
    expect(api.getSelfImprovementStatus).not.toHaveBeenCalled();
  });
});
