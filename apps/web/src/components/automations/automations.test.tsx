import { afterEach, describe, expect, test } from "bun:test";
import { cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import type { ScheduledJob } from "@orkestrator/protocol/scheduled-jobs";
import { ScheduleManager } from "@/components/settings/ScheduleManager";
import { projectStore } from "@/stores";
import { appCommandStore } from "@/test/app-command-store";
import { renderInAppCommandScope } from "@/test/render-in-node-scope";
import type { Project } from "@/types";
import { kilnApi, kilnFire, kilnJob } from "./automations-test-support";

afterEach(cleanup);

function show(jobs: ScheduledJob[], projectId?: string) {
  const fake = kilnApi(jobs);
  renderInAppCommandScope(
    <ScheduleManager
      api={fake.api}
      projectId={projectId}
      emptyText="None"
      frame={({ actions, children }) => (
        <>
          {actions}
          {children}
        </>
      )}
    />,
  );
  return fake.calls;
}

async function choose(within_: HTMLElement, name: string, option: string | RegExp) {
  fireEvent.click(await within(within_).findByRole("combobox", { name }));
  fireEvent.click(await screen.findByRole("option", { name: option }));
}

async function newOnEvent() {
  fireEvent.click(screen.getByRole("button", { name: "New automation" }));
  const dialog = await screen.findByRole("dialog");
  await choose(dialog, "When", "When something happens");
  await choose(dialog, "Event", "Kiln finished");
  return dialog;
}

describe("an automation on an event", () => {
  test("an event from the catalogue is chosen, filtered and acted on", async () => {
    const calls = show([]);
    const dialog = await newOnEvent();
    expect(within(dialog).getByText("Kilns are looked at once a minute.")).toBeTruthy();
    await waitFor(() =>
      expect(
        (within(dialog).getByRole("combobox", { name: "Kiln" }) as HTMLButtonElement).disabled,
      ).toBe(false),
    );
    await choose(dialog, "Kiln", /North kiln/);
    await choose(dialog, "Kiln", /South kiln/);
    await choose(dialog, "Glaze", "Salt glaze");
    await choose(dialog, "Wait for", "All of them");
    fireEvent.change(within(dialog).getByLabelText("Act anyway after (minutes)"), {
      target: { value: "60" },
    });
    expect(within(dialog).getByTestId("automation-summary").textContent).toContain(
      "all of: Kiln finished (North kiln or South kiln; Salt glaze), or after 1h",
    );
    expect(within(dialog).getByTestId("automation-summary").textContent).toContain(
      "it acts as soon as you save",
    );
    await choose(dialog, "Who to tell", "The potter");
    fireEvent.change(within(dialog).getByLabelText("Message"), { target: { value: "Unload it" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Create" }));
    await waitFor(() => expect(calls.createScheduledJob).toHaveBeenCalledTimes(1));
    expect(calls.createScheduledJob.mock.calls[0]).toEqual([
      {
        on: {
          events: [{ event: "kiln.fired", where: { kiln: ["k1", "k2"], glaze: ["salt"] } }],
          wait: "all",
          repeat: false,
          deadlineMinutes: 60,
          limits: { perHour: 20, withoutProgress: 10 },
        },
        action: { kind: "tell", to: { kind: "event", role: "potter" }, message: "Unload it" },
      },
    ]);
  });

  test("a closed tab may launch an environment, only when chosen", async () => {
    appCommandStore(projectStore).setState({ projects: [{ id: "p1", name: "Shop" } as Project] });
    const calls = show([], "p1");
    const dialog = await newOnEvent();
    // The project's own page has chosen the project, so it is not asked for again.
    expect(within(dialog).queryByRole("combobox", { name: "Studio" }) === null).toBe(true);
    await choose(dialog, "Who to tell", "The potter");
    expect(
      within(dialog).getByRole("combobox", { name: "If that tab is closed" }).textContent,
    ).toBe("Show it in the alerts pane");
    await choose(dialog, "If that tab is closed", "Launch an environment for it");
    fireEvent.change(within(dialog).getByLabelText("Message"), { target: { value: "Unload" } });
    fireEvent.change(within(dialog).getByLabelText("Initial prompt"), {
      target: { value: "Take over" },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "Create" }));
    await waitFor(() => expect(calls.createScheduledJob).toHaveBeenCalledTimes(1));
    expect(calls.createScheduledJob.mock.calls[0]![0]).toMatchObject({
      on: { events: [{ event: "kiln.fired", where: { studio: ["p1"] } }] },
      action: {
        kind: "tell",
        ifGone: "launch",
        launch: { kind: "launch", projectId: "p1", agent: "claude", prompt: "Take over" },
      },
    });
  });

  test("telling someone is offered only on an event, and an unchosen event is refused", async () => {
    const calls = show([]);
    fireEvent.click(screen.getByRole("button", { name: "New automation" }));
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(within(dialog).getByRole("combobox", { name: "Action" }));
    expect(screen.queryByRole("option", { name: "Tell an agent or me" }) === null).toBe(true);
    fireEvent.click(await screen.findByRole("option", { name: "Launch an environment" }));
    await choose(dialog, "When", "When something happens");
    await within(dialog).findByRole("combobox", { name: "Event" });
    fireEvent.click(within(dialog).getByRole("button", { name: "Create" }));
    expect((await within(dialog).findByRole("alert")).textContent).toBe("Choose what happens");
    expect(calls.createScheduledJob).not.toHaveBeenCalled();
    await choose(dialog, "When", "Cron");
    expect(within(dialog).getByRole("combobox", { name: "Action" }).textContent).toBe(
      "Send agent mail",
    );
  });

  test("a rename keeps the event, and a changed limit sends it", async () => {
    const saved = kilnJob({
      events: [{ event: "kiln.fired", where: { kiln: ["gone"] } }],
      repeat: true,
      until: [{ event: "kiln.cracked" }],
    });
    const calls = show([saved]);
    fireEvent.click(await screen.findByRole("button", { name: "Edit Kiln watch" }));
    let dialog = await screen.findByRole("dialog");
    await within(dialog).findByRole("combobox", { name: "Stop when" });
    fireEvent.change(within(dialog).getByLabelText("Name"), { target: { value: "Renamed" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(calls.updateScheduledJob).toHaveBeenCalledTimes(1));
    expect(calls.updateScheduledJob.mock.calls[0]).toEqual([
      "sch_kiln",
      { name: "Renamed", expectedRevision: 1 },
    ]);

    await waitFor(() => expect(screen.queryByRole("dialog") === null).toBe(true));
    fireEvent.click(await screen.findByRole("button", { name: "Edit Kiln watch" }));
    dialog = await screen.findByRole("dialog");
    fireEvent.click(await within(dialog).findByRole("button", { name: "Limits" }));
    fireEvent.change(within(dialog).getByLabelText("Failed checks in a row"), {
      target: { value: "8" },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(calls.updateScheduledJob).toHaveBeenCalledTimes(2));
    expect(calls.updateScheduledJob.mock.calls[1]![1]).toMatchObject({
      on: {
        events: [{ event: "kiln.fired", where: { kiln: ["gone"] } }],
        repeat: true,
        until: [{ event: "kiln.cracked" }],
        limits: { failedReads: 8 },
      },
    });
  });

  test("events that cannot be read say so instead of offering nothing", async () => {
    const calls = show([]);
    calls.listAutomationEvents.mockRejectedValueOnce(new Error("offline"));
    fireEvent.click(screen.getByRole("button", { name: "New automation" }));
    const dialog = await screen.findByRole("dialog");
    await choose(dialog, "When", "When something happens");
    expect((await within(dialog).findByRole("alert")).textContent).toBe(
      "Could not read the events: offline",
    );
  });
});

describe("a ready-made automation", () => {
  async function start(projectId?: string) {
    const calls = show([], projectId);
    fireEvent.click(screen.getByRole("button", { name: "New automation" }));
    const dialog = await screen.findByRole("dialog");
    await choose(dialog, "Start from", "Unload these kilns");
    return { calls, dialog };
  }
  const create = (dialog: HTMLElement) =>
    fireEvent.click(within(dialog).getByRole("button", { name: "Create" }));

  test("asks only for its own inputs, says what it will do and sends the template", async () => {
    const { calls, dialog } = await start();
    expect(within(dialog).getByText("Tells the potter each time.")).toBeTruthy();
    for (const name of ["When", "Action", "How often"]) {
      expect(within(dialog).queryByRole("combobox", { name }) === null).toBe(true);
    }
    create(dialog);
    expect((await within(dialog).findByRole("alert")).textContent).toBe("Fill in Which kilns");

    await choose(dialog, "Which kilns", /North kiln/);
    await choose(dialog, "Which kilns", /South kiln/);
    await choose(dialog, "Studio", /North kiln/);
    // Only one studio can be chosen, so another replaces it.
    await choose(dialog, "Studio", /South kiln/);
    await choose(dialog, "Agent", "Agent B");
    expect(within(dialog).queryByTestId("automation-summary") === null).toBe(true);
    fireEvent.change(within(dialog).getByLabelText("Prompt"), { target: { value: "Unload" } });
    fireEvent.change(within(dialog).getByLabelText("Wait at most (minutes)"), {
      target: { value: "90" },
    });
    const summary = within(dialog).getByTestId("automation-summary").textContent;
    expect(summary).toContain("Acts whenever Kiln finished (North kiln or South kiln; South kiln)");
    expect(summary).toContain("after 4 times in a row without progress");
    expect(summary).toContain("nothing follows for 15 minutes");
    create(dialog);
    await waitFor(() => expect(calls.createScheduledJob).toHaveBeenCalledTimes(1));
    expect(calls.createScheduledJob.mock.calls[0]).toEqual([
      {
        on: {
          template: "unload-kilns",
          values: {
            which: ["k1", "k2"],
            studio: "k2",
            minutes: "90",
            agent: "b",
            prompt: "Unload",
          },
        },
      },
    ]);
  });

  test("a project's own page fills in the project", async () => {
    appCommandStore(projectStore).setState({ projects: [{ id: "p1", name: "Shop" } as Project] });
    const { calls, dialog } = await start("p1");
    expect(within(dialog).queryByRole("combobox", { name: "Studio" }) === null).toBe(true);
    await choose(dialog, "Which kilns", /North kiln/);
    fireEvent.change(within(dialog).getByLabelText("Prompt"), { target: { value: "Unload" } });
    fireEvent.change(within(dialog).getByLabelText("Name"), { target: { value: "Shed" } });
    // By its name, although nothing on this page looks it up.
    expect(within(dialog).getByTestId("automation-summary").textContent).toContain(
      "(North kiln; Shop)",
    );
    create(dialog);
    await waitFor(() => expect(calls.createScheduledJob).toHaveBeenCalledTimes(1));
    expect(calls.createScheduledJob.mock.calls[0]).toEqual([
      {
        name: "Shed",
        on: {
          template: "unload-kilns",
          values: { which: ["k1"], studio: "p1", agent: "a", prompt: "Unload" },
        },
      },
    ]);
  });

  test("starting over brings the ordinary fields back, and editing offers no template", async () => {
    const { dialog } = await start();
    await choose(dialog, "Start from", "Your own time or event");
    expect(within(dialog).getByRole("combobox", { name: "When" })).toBeTruthy();
    cleanup();
    show([kilnJob({ events: [{ event: "kiln.fired" }] })]);
    fireEvent.click(await screen.findByRole("button", { name: "Edit Kiln watch" }));
    const edit = await screen.findByRole("dialog");
    await within(edit).findByRole("combobox", { name: "Event" });
    expect(within(edit).queryByRole("combobox", { name: "Start from" }) === null).toBe(true);
  });
});

describe("the list", () => {
  test("shows what it waits for, and when that cannot be checked", async () => {
    show([
      kilnJob(
        { events: [{ event: "kiln.fired", where: { glaze: "ash" } }], repeat: true },
        {
          action: { kind: "tell", to: { kind: "event", role: "potter" }, message: "Unload it" },
          watch: {
            health: {
              state: "unreadable",
              message: "Kilns: the shed is locked",
              since: "2026-12-20T10:00:00.000Z",
              failures: 2,
              countedAt: "2026-12-20T10:01:00.000Z",
            },
          },
        },
      ),
    ]);
    const row = await screen.findByTestId("schedule-row");
    expect(row.textContent).toContain("whenever Kiln finished (Ash glaze)");
    expect(row.textContent).toContain("Tell the potter");
    expect(within(row).getByTestId("schedule-owner").textContent).toBe("You");
    expect(within(row).getByTestId("schedule-next").textContent).toBe("Unknown");
    expect(within(row).getByTestId("automation-health").textContent).toBe(
      "Cannot be checked right now. Kilns: the shed is locked",
    );
  });

  test("history says why it fired, and what it reported can be dismissed", async () => {
    const event = {
      seq: 4,
      type: "kiln.fired",
      subject: "kilns:k1",
      projectId: "p1",
      facts: { kiln: "k1" },
      summary: "North kiln finished",
      at: "2026-12-20T11:00:00.000Z",
    };
    const calls = show([
      kilnJob(
        { events: [{ event: "kiln.fired" }] },
        {
          state: "paused",
          pausedReason: "limit-reached",
          pausedMessage: "It fired 20 times within an hour, which is its limit.",
          fires: [
            kilnFire({
              cause: {
                reason: "deadline",
                events: [event],
                total: 3,
                outstanding: ["Kiln finished: South kiln"],
                chain: ["sch_kiln"],
              },
            }),
          ],
          watch: {
            notices: [
              {
                id: "n1",
                at: "2026-12-20T11:00:00.000Z",
                kind: "paused",
                title: "“Kiln watch” was paused",
                body: "It fired 20 times within an hour.",
                channel: "alerts",
              },
            ],
          },
        },
      ),
    ]);
    const row = await screen.findByTestId("schedule-row");
    expect(row.textContent).toContain("paused: limit reached");
    fireEvent.click(within(row).getByRole("button", { name: "History" }));
    const history = await screen.findByTestId("schedule-history");
    expect(history.textContent).toContain(
      "Time ran out. Had not happened: Kiln finished: South kiln.",
    );
    expect(history.textContent).toContain("North kiln finished");
    expect(history.textContent).toContain("and 2 more");
    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    await waitFor(() =>
      expect(screen.queryByRole("list", { name: "Reported" }) === null).toBe(true),
    );
    expect(calls.dismissAutomationNotice.mock.calls).toEqual([["sch_kiln", "n1"]]);
  });
});
