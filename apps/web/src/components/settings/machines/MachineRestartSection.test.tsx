import { afterEach, expect, mock, spyOn, test } from "bun:test";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { HostMaintenanceSnapshot } from "@orkestrator/protocol/host-maintenance";
import { HOST_RESTART_RETURN_MS, type HostRestartJob } from "@orkestrator/protocol/host-restart";
import {
  hostMaintenanceSnapshotFixture as snapshot,
  hostRestartJobFixture as restartJob,
  hostRestartStatusFixture as restartStatus,
  hostUpdateJobFixture as updateJob,
} from "@orkestrator/protocol/testing/host-maintenance-fixtures";
import { invoke } from "@/lib/native/backend";
import { portalStore, REFRESH_DEBOUNCE_MS } from "@/lib/portal/portal-store";
import { installControlledTimeout } from "../../../../../../tests/helpers/controlled-timeout";
import { describeMachineRestart, MachineRestartSection } from "./MachineRestartSection";
import type { MachineEntry } from "./machine-list";

const invokeMock = invoke as unknown as ReturnType<typeof mock>;
const BY_HAND = "Quit the Orkestrator app on that machine and open it again.";
const machine: MachineEntry = {
  key: "node:bk_leaf",
  role: "node",
  nodeId: "bk_leaf",
  maintenance: true,
  name: "Leaf",
  colorToken: undefined,
  address: null,
  via: "HTTPS",
  connected: true,
  statusText: "Connected",
  current: false,
};
const idle = {
  workingAgents: 0,
  waitingAgents: 0,
  activePipelines: 0,
  terminals: 0,
  hostServers: 0,
  measuredAt: "t",
};

/**
 * What the portal reads again 100 ms after a restart was requested or
 * cancelled, because such a write changed that machine. The section does not
 * send these, so they are answered with nothing and not recorded as asked.
 */
const PORTAL_READS = new Set(["get_node_status", "get_node_summaries"]);
/** Commands `host()` does not know. The caller may swallow its error, so `endTest` tells too. */
let unknownCommands: string[] = [];

/** Runs after each test; fails it when the stand-in was sent a command it does not know. */
function endTest(): void {
  cleanup();
  mock.restore();
  // The read a test's last write scheduled must not land in the next test.
  portalStore.cancelScheduledRefresh();
  invokeMock.mockReset();
  invokeMock.mockImplementation(() => Promise.resolve());
  const unknown = unknownCommands;
  unknownCommands = [];
  if (unknown.length > 0) {
    throw new Error(`The stand-in was sent commands it does not know: ${unknown.join(", ")}.`);
  }
}

afterEach(endTest);

function refuse(command: string): never {
  unknownCommands.push(command);
  throw new Error(`The stand-in does not know the command ${command}.`);
}

/** A machine whose state is `current`, and what it was asked. */
function host(
  current: HostMaintenanceSnapshot,
  impact: unknown = idle,
  answer: (command: string, args: Record<string, unknown>) => Partial<HostRestartJob> = () => ({}),
) {
  const state = { current };
  const asked: Array<[string, Record<string, unknown>]> = [];
  invokeMock.mockImplementation(async (name: string, routed: Record<string, unknown>) => {
    if (PORTAL_READS.has(name)) return undefined;
    if (name !== "invoke_on_node") refuse(name);
    const command = String(routed.command);
    const args = (routed.args ?? {}) as Record<string, unknown>;
    if (command === "get_host_maintenance") return { outcome: "ok", result: state.current };
    if (command === "get_host_restart_impact") {
      if (impact instanceof Error) throw impact;
      return { outcome: "ok", result: impact };
    }
    if (command !== "request_host_restart" && command !== "cancel_host_restart") refuse(command);
    asked.push([command, args]);
    const job = restartJob(answer(command, args));
    state.current = {
      ...state.current,
      revision: state.current.revision + 1,
      restart: restartStatus({ job }),
    };
    return { outcome: "ok", result: { job, snapshot: state.current } };
  });
  return { state, asked };
}

/** Renders the section and lets its first read arrive. */
async function show(
  initial: HostMaintenanceSnapshot | null = null,
  entry: MachineEntry = machine,
): Promise<void> {
  await act(async () => {
    render(<MachineRestartSection machine={entry} initial={initial} />);
  });
}

async function press(button: HTMLElement): Promise<void> {
  await act(async () => {
    fireEvent.click(button);
  });
}

async function open() {
  await show();
  const button = screen.getByRole("button", { name: "Restart Orkestrator on Leaf" });
  await waitFor(() => expect(button.hasAttribute("disabled")).toBe(false));
  await press(button);
  return within(await screen.findByRole("alertdialog"));
}

test("a busy machine says what is interrupted and offers both ways; a lost answer is asked again with the same key", async () => {
  let lost = true;
  const { asked } = host(
    snapshot({ restart: restartStatus() }),
    { ...idle, workingAgents: 2, activePipelines: 1 },
    () => {
      if (!lost) return { state: "restarting" };
      lost = false;
      throw new Error("The connection was lost.");
    },
  );
  const dialog = await open();
  await waitFor(() =>
    expect(dialog.getByTestId("machine-restart-impact").textContent).toContain(
      "2 agents working · 1 build pipeline",
    ),
  );
  expect(dialog.getByRole("button", { name: "Restart when idle" })).toBeTruthy();
  // Only pipelines go on by themselves.
  expect(screen.getByRole("alertdialog").textContent).toContain(
    "Build pipelines go on afterwards. Other agents stay interrupted until you send them a message.",
  );
  await press(dialog.getByRole("button", { name: "Restart now" }));
  await waitFor(() =>
    expect(dialog.getByRole("alert").textContent).toContain("it is never restarted twice"),
  );
  await press(dialog.getByRole("button", { name: "Restart now" }));
  await waitFor(() => expect(screen.queryByRole("alertdialog") === null).toBe(true));
  expect(asked.map(([command, args]) => [command, args.drain])).toEqual([
    ["request_host_restart", "now"],
    ["request_host_restart", "now"],
  ]);
  expect(asked[0]![1].requestId).toEqual(expect.any(String));
  expect(asked[1]![1].requestId).toBe(asked[0]![1].requestId as string);
  expect(screen.getByRole("status").textContent).toContain("Restarting.");
});

test("the other choice after a lost answer takes back the restart that waits", async () => {
  let lost = true;
  const busy = { ...idle, workingAgents: 1 };
  const { state, asked } = host(
    snapshot({ restart: restartStatus() }),
    busy,
    (command, { requestId, drain }) => {
      const sent = { requestId: String(requestId), drain: drain as HostRestartJob["drain"] };
      if (command === "cancel_host_restart") return { state: "cancelled" };
      if (!lost) return { ...sent, id: "second" };
      lost = false;
      // It arrived; only the answer did not.
      state.current = {
        ...state.current,
        revision: 2,
        restart: restartStatus({
          job: restartJob({ ...sent, id: "first", state: "waiting-for-idle" }),
        }),
      };
      throw new Error("The connection was lost.");
    },
  );
  const dialog = await open();
  await press(await dialog.findByRole("button", { name: "Restart when idle" }));
  await dialog.findByRole("alert");
  await press(dialog.getByRole("button", { name: "Restart now" }));
  await waitFor(() => expect(screen.queryByRole("alertdialog") === null).toBe(true));
  expect(asked.map(([command, args]) => [command, args.drain ?? args.jobId])).toEqual([
    ["request_host_restart", "when-idle"],
    ["cancel_host_restart", "first"],
    ["request_host_restart", "now"],
  ]);
  expect(asked[2]![1].requestId).not.toBe(asked[0]![1].requestId as string);
});

test("the other choice asks for nothing more when the lost one has already restarted it", async () => {
  const { state, asked } = host(
    snapshot({ restart: restartStatus() }),
    { ...idle, workingAgents: 1 },
    (_command, { requestId }) => {
      const back = "2026-10-16T12:01:00.000Z";
      state.current = {
        ...state.current,
        revision: 2,
        restart: restartStatus({
          startedAt: back,
          job: restartJob({
            requestId: String(requestId),
            state: "succeeded",
            startedAt: back,
            version: "2.21.1",
          }),
        }),
      };
      throw new Error("The connection was lost.");
    },
  );
  const dialog = await open();
  await press(await dialog.findByRole("button", { name: "Restart when idle" }));
  await dialog.findByRole("alert");
  await press(dialog.getByRole("button", { name: "Restart now" }));
  await waitFor(() => expect(screen.queryByRole("alertdialog") === null).toBe(true));
  expect(asked.map(([command]) => command)).toEqual(["request_host_restart"]);
  expect(screen.getByRole("status").textContent).toContain("It is back");
});

test("the dialog opened anew is a new request, whatever became of a lost one", async () => {
  let lost = true;
  const { asked } = host(snapshot({ restart: restartStatus() }), idle, () => {
    if (!lost) return {};
    lost = false;
    throw new Error("The connection was lost.");
  });
  const dialog = await open();
  await press(await dialog.findByRole("button", { name: "Restart" }));
  await dialog.findByRole("alert");
  await press(dialog.getByRole("button", { name: "Cancel" }));
  await waitFor(() => expect(screen.queryByRole("alertdialog") === null).toBe(true));
  await press(screen.getByRole("button", { name: "Restart Orkestrator on Leaf" }));
  const again = within(await screen.findByRole("alertdialog"));
  await press(await again.findByRole("button", { name: "Restart" }));
  await waitFor(() =>
    expect(asked.map(([command]) => command)).toEqual([
      "request_host_restart",
      "request_host_restart",
    ]),
  );
  expect(asked[1]![1].requestId).not.toBe(asked[0]![1].requestId as string);
});

test("a machine that runs only host servers says that they restart", async () => {
  const { asked } = host(snapshot({ restart: restartStatus() }), { ...idle, hostServers: 1 });
  const dialog = await open();
  await dialog.findByText("1 host server (it restarts too)");
  expect(dialog.queryByRole("button", { name: "Restart now" }) === null).toBe(true);
  expect(asked).toEqual([]);
});

test("an idle machine has one button, which still never interrupts work that began since", async () => {
  const { asked } = host(snapshot({ restart: restartStatus() }));
  const dialog = await open();
  const button = await dialog.findByRole("button", { name: "Restart" });
  expect(dialog.queryByRole("button", { name: "Restart now" }) === null).toBe(true);
  await press(button);
  await waitFor(() =>
    expect(asked.map(([command, args]) => [command, args.drain])).toEqual([
      ["request_host_restart", "when-idle"],
    ]),
  );
});

test("work that cannot be read is treated as running", async () => {
  const { asked } = host(snapshot({ restart: restartStatus() }), new Error("no answer"));
  const dialog = await open();
  await dialog.findByText(/Work may be running/);
  expect(dialog.getByRole("button", { name: "Restart now" })).toBeTruthy();
  expect(asked).toEqual([]);
});

test("a waiting restart can be cancelled", async () => {
  const waiting = restartJob({ state: "waiting-for-idle", drain: "when-idle" });
  const { asked } = host(
    snapshot({ restart: restartStatus({ job: waiting }) }),
    idle,
    (command) => ({ state: command === "cancel_host_restart" ? "cancelled" : "requested" }),
  );
  await show();
  await press(await screen.findByRole("button", { name: "Cancel restart" }));
  await waitFor(() => expect(asked).toEqual([["cancel_host_restart", { jobId: waiting.id }]]));
  await waitFor(() => expect(screen.getByRole("status").textContent).toContain("cancelled"));
});

test("what the portal reads again after a restart was cancelled is not taken for a request", async () => {
  const waiting = restartJob({ state: "waiting-for-idle", drain: "when-idle" });
  const { asked } = host(snapshot({ restart: restartStatus({ job: waiting }) }), idle, () => ({
    state: "cancelled",
  }));
  // Only after its first read does the portal read one machine by name.
  await portalStore.refresh();
  await show();
  await press(await screen.findByRole("button", { name: "Cancel restart" }));
  // On a busy host this read lands in the middle of a test.
  await waitFor(() =>
    expect(invokeMock).toHaveBeenCalledWith("get_node_summaries", { nodeIds: ["bk_leaf"] }),
  );
  expect(asked).toEqual([["cancel_host_restart", { jobId: waiting.id }]]);
  expect(screen.getByRole("status").textContent).toContain("cancelled");
});

test("the read a cancelled restart scheduled ends with its test", async () => {
  const clock = installControlledTimeout(REFRESH_DEBOUNCE_MS, { label: "the portal's read" });
  try {
    const waiting = restartJob({ state: "waiting-for-idle", drain: "when-idle" });
    host(snapshot({ restart: restartStatus({ job: waiting }) }), idle, () => ({
      state: "cancelled",
    }));
    await show();
    await press(await screen.findByRole("button", { name: "Cancel restart" }));
    await waitFor(() => expect(clock.pendingCount()).toBe(1));
    endTest();
    expect(clock.pendingCount()).toBe(0);
  } finally {
    clock.restore();
  }
});

test("a command the stand-in does not know fails the test by name, even when its error is swallowed", async () => {
  const { asked } = host(snapshot({ restart: restartStatus() }));
  await expect(invokeMock("made_up_read")).rejects.toThrow("made_up_read");
  await invokeMock("invoke_on_node", { command: "made_up_write" }).catch(() => {});
  expect(asked).toEqual([]);
  expect(endTest).toThrow("made_up_read, made_up_write");
  // Told once: the next test starts clean.
  expect(endTest).not.toThrow();
});

test("a machine that does not come back says so, with how to restart it by hand", async () => {
  const timers: Array<() => void> = [];
  const real = globalThis.setTimeout.bind(globalThis);
  spyOn(globalThis, "setTimeout").mockImplementation(((callback: () => void, delay?: number) => {
    if (delay !== HOST_RESTART_RETURN_MS) return real(callback, delay);
    timers.push(callback);
    return 0;
  }) as typeof setTimeout);
  const restarting = snapshot({
    restart: restartStatus({ job: restartJob({ state: "restarting" }) }),
  });
  invokeMock.mockImplementation(() => Promise.reject(new Error("offline")));
  await show(restarting);
  expect(screen.getByRole("status").textContent).toContain("when it is back");
  act(() => timers.forEach((fire) => fire()));
  expect(screen.getByRole("status").textContent).toBe(
    `It has not come back in 10 minutes. To restart it by hand: ${BY_HAND}`,
  );
});

test.each([
  [
    "older",
    snapshot({ version: "2.20.0" }),
    true,
    "It runs Orkestrator 2.20.0, which cannot be restarted from here.",
  ],
  [
    "started by hand",
    snapshot({
      restart: restartStatus({
        available: false,
        reason: "Nothing would start it again.",
        byHand: "Start it again.",
      }),
    }),
    true,
    "Nothing would start it again. To restart it by hand: Start it again.",
  ],
  [
    "updating",
    snapshot({ restart: restartStatus(), job: updateJob() }),
    true,
    "An update is in progress",
  ],
  [
    "disconnected",
    snapshot({ restart: restartStatus() }),
    false,
    `It is not connected, so it cannot be restarted from here. To restart it by hand: ${BY_HAND}`,
  ],
])("a machine that is %s says why and offers nothing", async (_name, current, reachable, text) => {
  const { asked } = host(current);
  await show(current, { ...machine, maintenance: reachable });
  expect(screen.getByTestId("machine-restart-unavailable").textContent).toContain(text);
  expect(
    screen.getByRole("button", { name: "Restart Orkestrator on Leaf" }).hasAttribute("disabled"),
  ).toBe(true);
  expect(asked).toEqual([]);
});

const at = (job: Partial<HostRestartJob>, startedAt?: string) =>
  describeMachineRestart(
    restartStatus({ job: restartJob(job), ...(startedAt ? { startedAt } : {}) }),
    { answering: true, overdue: false },
  );

test("the outcome is told for the process that runs now, and no longer after another start", () => {
  const back = "2026-10-16T12:01:00.000Z";
  const done = { state: "succeeded", startedAt: back, version: "2.22.0" } as const;
  expect(at(done, back)?.text).toMatch(/^It is back: running since .* on version 2\.22\.0\.$/);
  expect(at(done, "2026-10-17T12:00:00.000Z")).toBeNull();
  const failed = at({ state: "failed", error: "It did not become idle in the time given." });
  expect(failed).toEqual({
    text: `It was not restarted: It did not become idle in the time given. To restart it by hand: ${BY_HAND}`,
    failed: true,
  });
  // A system error ends without a full stop.
  expect(at({ state: "failed", error: "EACCES: permission denied, mkdir '/data'" })?.text).toBe(
    `It was not restarted: EACCES: permission denied, mkdir '/data'. To restart it by hand: ${BY_HAND}`,
  );
  expect(at({ state: "failed" }, back)).toBeNull();
});

test("a request whose machine stopped answering is not told as waiting", () => {
  const status = restartStatus({ job: restartJob({ state: "requested" }) });
  const text = (answering: boolean) =>
    describeMachineRestart(status, { answering, overdue: false })?.text;
  expect(text(true)).toBe("Restarts in a few seconds.");
  expect(text(false)).toContain("It does not answer now");
});
