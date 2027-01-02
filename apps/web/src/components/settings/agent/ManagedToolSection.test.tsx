import { afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test";
import { act, cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { AGENT_PLATFORMS, type AgentPlatform } from "@orkestrator/protocol/agent-platforms";
import type {
  HostMaintenanceSnapshot,
  HostTask,
  HostToolStatus,
} from "@orkestrator/protocol/host-maintenance";
import { hostMaintenanceSnapshotFixture } from "@orkestrator/protocol/testing/host-maintenance-fixtures";
import * as backend from "@/lib/backend";
import * as coordinatedPoll from "@/lib/coordinated-poll";
import { resetReadCoordinatorForTests } from "@/lib/read-coordinator";
import { renderInAppCommandScope } from "@/test/render-in-node-scope";
import { expectDomAbsent } from "../../../../../../tests/bounded-test-diagnostics";
import { AccountMachineProvider } from "../account-machine";
import { ManagedToolSection } from "./ManagedToolSection";

type Machine = string | null | undefined;

/** What each machine's backend would answer; the window's own is `undefined`. */
let hosts: Map<Machine, { source: HostToolStatus["source"]; task?: HostTask; tools?: false }>;
let polls: Array<() => unknown>;
let repair: ReturnType<typeof spyOn<typeof backend, "startHostToolchainRepair">>;

const host = (machine: Machine) => {
  const found = hosts.get(machine);
  if (!found) throw new Error(`no such machine: ${String(machine)}`);
  return found;
};

function task(overrides: Partial<HostTask> = {}): HostTask {
  return {
    id: "repair-1",
    kind: "toolchain-repair",
    state: "running",
    stage: "Downloading grok 1.0.116…",
    error: null,
    result: null,
    startedAt: "2026-12-01T10:00:00.000Z",
    updatedAt: "2026-12-01T10:00:00.000Z",
    completedAt: null,
    ...overrides,
  };
}

function snapshotOf(machine: Machine, detail: boolean): HostMaintenanceSnapshot {
  const { source, task: current, tools } = host(machine);
  return hostMaintenanceSnapshotFixture({
    tasks: current ? { "toolchain-repair": current } : {},
    ...(detail && tools !== false
      ? {
          tools: ["grok", "opencode2", "pi"].map((name) => ({
            name,
            pinnedVersion: "1.0.116",
            source,
            installedVersion: source === "managed" ? "1.0.116" : null,
          })),
        }
      : {}),
  });
}

beforeEach(() => {
  resetReadCoordinatorForTests();
  hosts = new Map([[undefined, { source: "missing" }]]);
  polls = [];
  spyOn(coordinatedPoll, "startCoordinatedPoll").mockImplementation(({ read }) => {
    polls.push(read);
    return () => {
      polls = polls.filter((entry) => entry !== read);
    };
  });
  spyOn(backend, "getHostMaintenance").mockImplementation(async (detail, machine) =>
    snapshotOf(machine, detail === true),
  );
  repair = spyOn(backend, "startHostToolchainRepair").mockImplementation(async (machine) => {
    const started = task();
    host(machine).task = started;
    return started;
  });
});

afterEach(() => {
  cleanup();
  mock.restore();
  resetReadCoordinatorForTests();
});

async function tick() {
  await act(async () => {
    await Promise.all(polls.map((read) => read()));
  });
}

function mount(
  options: {
    platform?: AgentPlatform;
    enabled?: boolean;
    machine?: string | null;
    name?: string;
  } = {},
) {
  const onInstalled = mock(() => undefined);
  renderInAppCommandScope(
    <AccountMachineProvider value={{ machine: options.machine, name: options.name ?? null }}>
      <ManagedToolSection
        platform={options.platform ?? "grok"}
        enabled={options.enabled ?? true}
        onInstalled={onInstalled}
      >
        {(missing) => <p>{missing ? "sections hidden" : "sections shown"}</p>}
      </ManagedToolSection>
    </AccountMachineProvider>,
  );
  return onInstalled;
}

test("a missing tool installs with progress and is in use without a reload", async () => {
  const onInstalled = mount();
  const install = await screen.findByRole("button", { name: "Install: Grok Build" });
  expect(screen.getByText("Not installed")).toBeTruthy();
  expect(screen.getByText("sections hidden")).toBeTruthy();
  expect(document.body.textContent).not.toMatch(/restart/i);

  fireEvent.click(install);
  const busy = await screen.findByRole("button", { name: "Installing Grok Build" });
  expect((busy as HTMLButtonElement).disabled).toBe(true);
  fireEvent.click(busy);
  expect(repair).toHaveBeenCalledTimes(1);
  expect((await screen.findByRole("status")).textContent).toContain("Downloading grok 1.0.116");

  hosts.set(undefined, {
    source: "managed",
    task: task({ state: "succeeded", result: { restartRequired: false, versions: {} } }),
  });
  await tick();
  expect(await screen.findByText(/Version 1\.0\.116, installed and checked/)).toBeTruthy();
  expect(screen.getByText(/New sessions and terminals use it now/)).toBeTruthy();
  expect(screen.getByText("sections shown")).toBeTruthy();
  expectDomAbsent(screen.queryByRole("button"));
  expect(onInstalled).toHaveBeenCalledTimes(1);
});

test("an answer asked for before the click does not end the install on screen", async () => {
  mount();
  const install = await screen.findByRole("button", { name: "Install: Grok Build" });
  // The button shows when React commits; the effect that starts the poll can run later.
  await waitFor(() => expect(polls).toHaveLength(1));
  const beforeClick = snapshotOf(undefined, false);
  const answer = Promise.withResolvers<HostMaintenanceSnapshot>();
  const read = spyOn(backend, "getHostMaintenance").mockImplementation(() => answer.promise);
  read.mockClear();
  const stalePolls = polls.map((poll) => poll());
  expect(read).toHaveBeenCalledTimes(1);

  fireEvent.click(install);
  await waitFor(() =>
    expect(screen.getByRole("status").textContent).toContain("Downloading grok 1.0.116"),
  );
  await act(async () => {
    answer.resolve(beforeClick);
    await Promise.all(stalePolls);
  });
  const busy = screen.getByRole("button", { name: "Installing Grok Build" });
  expect((busy as HTMLButtonElement).disabled).toBe(true);
  expect(screen.getByRole("status").textContent).toContain("Downloading grok 1.0.116");
});

test("a failed install says why, keeps the button and can be tried again", async () => {
  const onInstalled = mount();
  fireEvent.click(await screen.findByRole("button", { name: "Install: Grok Build" }));
  await screen.findByRole("button", { name: "Installing Grok Build" });
  host(undefined).task = task({ state: "failed", error: "The download failed its checksum." });
  await tick();
  expect((await screen.findByRole("alert")).textContent).toBe(
    "Installation failed: The download failed its checksum. The tools that were already there are unchanged.",
  );
  fireEvent.click(screen.getByRole("button", { name: "Try again: Grok Build" }));
  await waitFor(() => expect(repair).toHaveBeenCalledTimes(2));
  await screen.findByRole("button", { name: "Installing Grok Build" });
  expectDomAbsent(screen.queryByRole("alert"));
  expect(onInstalled).not.toHaveBeenCalled();
});

test("an install the machine started by itself is shown, and when it tries again", async () => {
  hosts.set(undefined, {
    source: "missing",
    task: task({ stage: "Downloading grok 1.0.116… 42% of 61 MB" }),
  });
  mount();
  expect((await screen.findByRole("status")).textContent).toBe(
    "Downloading grok 1.0.116… 42% of 61 MB",
  );
  expect(screen.getByRole("button", { name: "Installing Grok Build" })).toBeTruthy();

  const failed = (result: HostTask["result"]) =>
    task({ state: "failed", error: "github.com is unreachable", result });
  host(undefined).task = failed({
    nextAttemptAt: new Date(Date.now() + 4.5 * 60_000).toISOString(),
  });
  await tick();
  expect((await screen.findByRole("alert")).textContent).toBe(
    "Installation failed: github.com is unreachable The tools that were already there are unchanged. Orkestrator tries again by itself in 5 minutes.",
  );
  expect(screen.getByRole("button", { name: "Try again: Grok Build" })).toBeTruthy();

  // Seconds away is not rounded up to a minute.
  host(undefined).task = failed({ nextAttemptAt: new Date(Date.now() + 20_000).toISOString() });
  await tick();
  await waitFor(() =>
    expect(screen.getByRole("alert").textContent).toContain(
      "Orkestrator tries again by itself in less than a minute.",
    ),
  );

  // The last attempt: the reason and the button stay.
  host(undefined).task = failed(null);
  await tick();
  await waitFor(() =>
    expect(screen.getByRole("alert").textContent).not.toContain("tries again by itself"),
  );
  expect(screen.getByRole("button", { name: "Try again: Grok Build" })).toBeTruthy();
  expect(repair).not.toHaveBeenCalled();
});

test("a copy on PATH stays in use while the managed tool downloads", async () => {
  hosts.set(undefined, { source: "path", task: task({ stage: "Downloading pi 0.9.0… 7%" }) });
  const onInstalled = mount({ platform: "pi" });
  expect((await screen.findByRole("status")).textContent).toBe("Downloading pi 0.9.0… 7%");
  expect(screen.getByText(/which Orkestrator does not manage/)).toBeTruthy();
  expect(screen.getByText("sections shown")).toBeTruthy();

  hosts.set(undefined, { source: "managed", task: task({ state: "succeeded" }) });
  await tick();
  expect(await screen.findByText(/installed and checked/)).toBeTruthy();
  expectDomAbsent(screen.queryByRole("button"));
  expect(onInstalled).toHaveBeenCalledTimes(1);
});

test("a copy on PATH says when the managed tool waits for a restart", async () => {
  hosts.set(undefined, { source: "path", task: task({ stage: "Downloading pi 0.9.0… 7%" }) });
  const onInstalled = mount({ platform: "pi" });
  await screen.findByRole("status");
  const installed = task({
    state: "succeeded",
    result: { restartRequired: true, versions: { pi: "0.9.0" } },
  });
  host(undefined).task = installed;
  await tick();
  expect(await screen.findByText("Restart needed")).toBeTruthy();
  expect(screen.getByText(/The copy already there stays in use until you restart/)).toBeTruthy();
  expect(screen.getByText("sections shown")).toBeTruthy();
  expectDomAbsent(screen.queryByRole("button"));

  // It goes on looking: only the tools tell of the restart.
  for (let poll = 0; poll < 12; poll += 1) await tick();
  expect(polls).toHaveLength(1);
  hosts.set(undefined, { source: "managed", task: installed });
  await tick();
  expect(await screen.findByText("Installed")).toBeTruthy();
  expectDomAbsent(screen.queryByText("Restart needed"));
  expect(onInstalled).toHaveBeenCalledTimes(1);
});

test("a copy on PATH is no longer polled once nothing goes on", async () => {
  hosts.set(undefined, { source: "path" });
  mount({ platform: "pi" });
  await screen.findByText(/which Orkestrator does not manage/);
  await waitFor(() => expect(polls).toHaveLength(1));
  // An install that starts shortly after the page opened is still seen.
  for (let poll = 0; poll < 3; poll += 1) await tick();
  host(undefined).task = task({ stage: "Downloading pi 0.9.0… 7%" });
  await tick();
  expect((await screen.findByRole("status")).textContent).toBe("Downloading pi 0.9.0… 7%");

  // So is the next attempt of a failed one, for as long as one is due.
  const failed = (result: HostTask["result"]) =>
    task({ state: "failed", error: "github.com is unreachable", result });
  host(undefined).task = failed({ nextAttemptAt: new Date(Date.now() + 600_000).toISOString() });
  for (let poll = 0; poll < 12; poll += 1) await tick();
  expect(polls).toHaveLength(1);

  host(undefined).task = failed(null);
  for (let poll = 0; poll < 12; poll += 1) await tick();
  expect(polls).toEqual([]);
  expect(screen.getByRole("alert").textContent).toContain("github.com is unreachable");
});

test("a missing tool is polled for as long as the page is open", async () => {
  mount();
  await screen.findByRole("button", { name: "Install: Grok Build" });
  await waitFor(() => expect(polls).toHaveLength(1));
  for (let poll = 0; poll < 12; poll += 1) await tick();
  expect(polls).toHaveLength(1);
});

test("an install another client started is shown, before and after a refused click", async () => {
  repair.mockImplementation(async () => {
    host(undefined).task = task({ id: "theirs", stage: "Downloading pi…" });
    throw new Error("A toolchain-repair is already running");
  });
  mount();
  fireEvent.click(await screen.findByRole("button", { name: "Install: Grok Build" }));
  await waitFor(() => expect(screen.getByRole("status").textContent).toContain("Downloading pi…"));
  expectDomAbsent(screen.queryByRole("alert"));

  cleanup();
  resetReadCoordinatorForTests();
  mount();
  const button = await screen.findByRole("button", { name: "Installing Grok Build" });
  expect((button as HTMLButtonElement).disabled).toBe(true);
});

test("a refused start shows its reason", async () => {
  repair.mockRejectedValue(new Error("This device may not change the host"));
  mount();
  fireEvent.click(await screen.findByRole("button", { name: "Install: Grok Build" }));
  expect((await screen.findByRole("alert")).textContent).toContain(
    "This device may not change the host",
  );
});

test("a refusal gives way to what the machine does next", async () => {
  const nextAttemptAt = new Date(Date.now() + 4.5 * 60_000).toISOString();
  const failed = (id: string, error: string) =>
    task({ id, state: "failed", error, result: { nextAttemptAt } });
  hosts.set(undefined, { source: "missing", task: failed("first", "connection reset") });
  repair.mockRejectedValue(new Error("This device may not change the host"));
  mount();
  fireEvent.click(await screen.findByRole("button", { name: "Try again: Grok Build" }));
  await waitFor(() =>
    expect(screen.getByRole("alert").textContent).toContain("This device may not change the host"),
  );
  // The refused click changed nothing about the attempt that is due.
  await tick();
  expect(screen.getByRole("alert").textContent).toContain("This device may not change the host");
  expect(screen.getByRole("alert").textContent).toContain("tries again by itself in 5 minutes");

  host(undefined).task = task({ id: "second", stage: "Downloading grok 1.0.116… 1%" });
  await tick();
  expect((await screen.findByRole("status")).textContent).toBe("Downloading grok 1.0.116… 1%");
  host(undefined).task = failed("second", "github.com is unreachable");
  await tick();
  expect((await screen.findByRole("alert")).textContent).toBe(
    "Installation failed: github.com is unreachable The tools that were already there are unchanged. Orkestrator tries again by itself in 5 minutes.",
  );
});

test("installs on the chosen machine only", async () => {
  hosts.set("studio-id", { source: "missing" });
  mount({ machine: "studio-id", name: "Studio" });
  expect(await screen.findByText(/Grok Build is not installed on Studio\./)).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Install: Grok Build" }));
  await waitFor(() => expect(repair).toHaveBeenCalledTimes(1));
  expect(repair).toHaveBeenCalledWith("studio-id");
  expect(host(undefined).task).toBeUndefined();
});

test("an older machine that cannot switch while running says it needs a restart", async () => {
  hosts.set("studio-id", { source: "missing" });
  mount({ machine: "studio-id", name: "Studio" });
  fireEvent.click(await screen.findByRole("button", { name: "Install: Grok Build" }));
  await screen.findByRole("button", { name: "Installing Grok Build" });
  const installed = task({
    state: "succeeded",
    result: { restartRequired: true, versions: { grok: "1.0.116" } },
  });
  host("studio-id").task = installed;
  await tick();
  expect(await screen.findByText("Restart needed")).toBeTruthy();
  expect(screen.getByText(/Restart Orkestrator there to use Grok Build/)).toBeTruthy();
  expectDomAbsent(screen.queryByRole("button"));

  // The restart leaves the finished task as it was; the tools tell.
  hosts.set("studio-id", { source: "managed", task: installed });
  await tick();
  expect(await screen.findByText("Installed")).toBeTruthy();
});

test("an earlier restart notice for other tools does not hide the button", async () => {
  hosts.set(undefined, {
    source: "missing",
    task: task({
      state: "succeeded",
      result: { restartRequired: true, versions: { codex: "0.179.0" } },
    }),
  });
  mount();
  expect(await screen.findByRole("button", { name: "Install: Grok Build" })).toBeTruthy();
});

test("a repair from before the machine's last start does not hide the button", async () => {
  // A backend clears the request when it starts: that was the restart.
  hosts.set(undefined, {
    source: "missing",
    task: task({
      state: "succeeded",
      result: { restartRequired: false, versions: { grok: "1.0.116" } },
    }),
  });
  mount();
  expect(await screen.findByRole("button", { name: "Install: Grok Build" })).toBeTruthy();
  expectDomAbsent(screen.queryByText("Restart needed"));
});

test("a managed copy of unknown version is not called checked or given the pin", async () => {
  spyOn(backend, "getHostMaintenance").mockImplementation(async () =>
    hostMaintenanceSnapshotFixture({
      tools: [
        { name: "grok", pinnedVersion: "1.0.116", source: "managed", installedVersion: null },
      ],
    }),
  );
  mount();
  const card = await screen.findByRole("region", { name: "Grok Build tool" });
  expect(card.textContent).toContain("Installed on this machine, version unavailable.");
  expect(card.textContent).not.toMatch(/checked|1\.0\.116/);
});

test.each([
  ["has no tool to install", { platform: "cursor" as const }, {}],
  ["is not enabled there", { enabled: false }, {}],
  ["is on a machine that does not report its tools", {}, { tools: false as const }],
])("shows no card for a provider that %s", async (_case, options, answer) => {
  hosts.set(undefined, { source: "missing", ...answer });
  mount(options);
  await act(async () => undefined);
  expect(screen.getByText("sections shown")).toBeTruthy();
  expectDomAbsent(screen.queryByRole("region"));
});

test("a copy on PATH is named as the machine's own", async () => {
  hosts.set(undefined, { source: "path" });
  mount({ platform: "pi" });
  expect(await screen.findByText(/which Orkestrator does not manage/)).toBeTruthy();
  expectDomAbsent(screen.queryByRole("button"));
});

test("every provider with a managed tool offers it", async () => {
  const { AGENT_PLATFORM_TOOLS } = await import("@orkestrator/protocol/agent-tools");
  spyOn(backend, "getHostMaintenance").mockImplementation(async () =>
    hostMaintenanceSnapshotFixture({
      tools: Object.values(AGENT_PLATFORM_TOOLS)
        .filter((name) => name !== null)
        .map((name) => ({
          name,
          pinnedVersion: "1.0.0",
          source: "missing",
          installedVersion: null,
        })),
    }),
  );
  for (const platform of AGENT_PLATFORMS.filter((entry) => entry !== "cursor")) {
    mount({ platform });
    expect(await screen.findByRole("button", { name: /^Install: / })).toBeTruthy();
    cleanup();
  }
});
