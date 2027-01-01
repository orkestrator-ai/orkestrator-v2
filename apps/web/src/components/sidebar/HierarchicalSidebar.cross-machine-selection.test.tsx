/**
 * Multi-select treats every row in the sidebar alike, whichever machine owns
 * it: Cmd/Ctrl-click and Shift-click select without opening anything, a range
 * follows the list as drawn, and bulk actions reach each row's own machine.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { renderInAppCommandScope } from "@/test/render-in-node-scope";
import {
  environmentKey,
  environmentRef,
  projectKey,
  projectRef,
  type BackendId,
} from "@orkestrator/protocol/federation";
import { isNodeReadCommand } from "@orkestrator/protocol/command-nodes";
import { FederationProvider } from "@/components/federation/FederationProvider";
import { repositoryCollapseKey } from "@/components/federation/useRevealMachineProject";
import { portalStore } from "@/lib/portal/portal-store";
import { useMachineViewStore } from "@/stores/machineViewStore";
import { useRemoteWorkspaceStore } from "@/stores/remoteWorkspaceStore";
import { environmentStore, projectStore, uiStore } from "@/stores";
import { useUIChromeStore } from "@/stores/uiChromeStore";
import {
  OUTCOME_UNKNOWN,
  connectionList,
  installDesktopFake,
  remoteConnection,
  uninstallDesktopFake,
} from "@/test/federation-desktop-fake";
import type { Environment, Project } from "@/types";
import {
  mockToastError,
  mockToastSuccess,
  mockToastWarning,
} from "../../../../../tests/mocks/sonner";
import { HierarchicalSidebar } from "./HierarchicalSidebar";
import { appCommandStore } from "@/test/app-command-store";

const initialView = useMachineViewStore.getState();
const initialUI = appCommandStore(uiStore).getState();
const initialProjects = appCommandStore(projectStore).getState();
const initialEnvironments = appCommandStore(environmentStore).getState();
const initialRemote = useRemoteWorkspaceStore.getState();

const localProject = {
  id: "p1",
  name: "Here",
  gitUrl: "git@github.com:acme/one.git",
  localPath: "/work/p1",
  addedAt: "2026-01-01T00:00:00.000Z",
  order: 0,
} as Project;

const localEnvironment = (id: string, order: number) =>
  ({
    id,
    projectId: "p1",
    name: `Own ${id}`,
    branch: id,
    containerId: null,
    environmentType: "local",
    status: "running",
    worktreePath: `/work/p1/${id}`,
    prUrl: null,
    prState: null,
    hasMergeConflicts: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    networkAccessMode: "restricted",
    order,
  }) as Environment;

const remoteEnvironment = (id: string, name: string, status = "running") => ({
  id,
  projectId: "rp",
  name,
  status,
  environmentType: "local",
  agentActivityState: "idle",
  lifecycleOperation: "" as string,
  deletionRequestedAt: undefined as string | undefined,
  cleanupAfterMergeError: undefined as string | undefined,
});

const dataset = (...environments: ReturnType<typeof remoteEnvironment>[]) => ({
  projects: [{ id: "rp", name: "remote-project", order: 0 }],
  environments: { rp: environments },
});

const keyOn = (machine: string, id: string) =>
  environmentKey(environmentRef(`bk_${machine}` as BackendId, id));

function setup({
  sortMode = "activity",
  respond,
}: {
  sortMode?: "activity" | "project";
  respond?: Parameters<typeof installDesktopFake>[0]["respond"];
} = {}) {
  const environments = [localEnvironment("b1", 0), localEnvironment("b2", 1)];
  const datasets = {
    // The same environment ID on two machines is two environments.
    a: dataset(remoteEnvironment("shared", "On A"), remoteEnvironment("a2", "Second on A")),
    b: dataset(remoteEnvironment("shared", "On B")),
    down: dataset(remoteEnvironment("d1", "On Down")),
  };
  const fake = installDesktopFake({
    list: connectionList([
      remoteConnection("a", "Machine A", "teal"),
      remoteConnection("b", "Machine B", "rose"),
      remoteConnection("down", "Machine Down", "amber", { transport: "unreachable" }),
    ]),
    datasets,
    ...(respond ? { respond } : {}),
    respondPortal: (command, args) =>
      command === "get_projects"
        ? [localProject]
        : command === "get_environments" || command === "get_environment_snapshots"
          ? environments.filter((entry) => entry.projectId === args.projectId)
          : undefined,
  });
  appCommandStore(projectStore).getState().setProjects([localProject]);
  appCommandStore(environmentStore).getState().setEnvironments(environments);
  useMachineViewStore.setState({
    grouping: "repository",
    machineFilter: [],
    collapsedMachines: [],
    collapsedProjectKeys: [],
    collapsedFolderKeys: [],
    revealedProject: null,
    recentKeys: [],
  });
  useUIChromeStore.setState({ environmentSortMode: sortMode });
  renderInAppCommandScope(
    <FederationProvider>
      <HierarchicalSidebar />
    </FederationProvider>,
  );
  return { fake, datasets };
}

const row = (name: string) => screen.findByRole("button", { name: new RegExp(`^${name}, on `) });
const selected = () => appCommandStore(uiStore).getState().selectedEnvironmentIds;

/** Every selectable row's id, top to bottom. */
function rowIdsOnScreen(): string[] {
  return Array.from(document.querySelectorAll("[data-environment-selection-id]"), (element) =>
    element.getAttribute("data-environment-selection-id")!,
  );
}

const rowWithId = (id: string) =>
  document.querySelector(`[data-environment-selection-id='${id}']`) as HTMLElement;

/** Mutations sent to a machine. Mounted rows and tiles also issue background reads. */
const writesTo = (fake: ReturnType<typeof setup>["fake"], machine: string) =>
  fake.callsTo(machine).filter((call) => !isNodeReadCommand(call.command));

async function everyRowDrawn() {
  await row("Own b1");
  await row("On A");
  await row("On B");
  await row("On Down");
}

beforeEach(() => {
  if (!HTMLElement.prototype.scrollIntoView) HTMLElement.prototype.scrollIntoView = () => {};
  mockToastWarning.mockClear();
  mockToastError.mockClear();
  mockToastSuccess.mockClear();
  useRemoteWorkspaceStore.setState({ active: null });
  appCommandStore(uiStore).setState({
    selectedProjectId: "p1",
    selectedEnvironmentId: null,
    selectedEnvironmentIds: [],
    recentProjectIds: [],
    collapsedProjects: [],
    collapsedProjectFolders: [],
  });
});

afterEach(() => {
  cleanup();
  uninstallDesktopFake();
  useMachineViewStore.setState(initialView, true);
  appCommandStore(uiStore).setState(initialUI, true);
  appCommandStore(projectStore).setState(initialProjects, true);
  appCommandStore(environmentStore).setState(initialEnvironments, true);
  useRemoteWorkspaceStore.setState(initialRemote, true);
});

describe("selecting", () => {
  test("Cmd-click selects any row and opens nothing", async () => {
    setup();
    await everyRowDrawn();
    fireEvent.click(await row("On A"), { metaKey: true });
    fireEvent.click(await row("Own b2"), { metaKey: true });
    fireEvent.click(await row("On Down"), { metaKey: true });

    expect(selected()).toEqual([keyOn("a", "shared"), "b2", keyOn("down", "d1")]);
    expect(useRemoteWorkspaceStore.getState().active).toBeNull();
    expect(screen.getByText("3 selected")).toBeTruthy();
    // Every row in the list offers its checkbox, not only this window's.
    expect(screen.getAllByRole("checkbox").length).toBe(rowIdsOnScreen().length);
  });

  test("Ctrl-click and the keyboard work the same on another machine's row", async () => {
    setup();
    await everyRowDrawn();
    fireEvent.click(await row("On A"), { ctrlKey: true });
    fireEvent.keyDown(await row("On B"), { key: "Enter", metaKey: true });

    expect(selected()).toEqual([keyOn("a", "shared"), keyOn("b", "shared")]);
    expect(useRemoteWorkspaceStore.getState().active).toBeNull();
  });

  test("the same environment ID on two machines is selected separately", async () => {
    setup();
    await everyRowDrawn();
    fireEvent.click(await row("On A"), { metaKey: true });

    const checked = screen
      .getAllByRole("checkbox")
      .filter((box) => box.getAttribute("aria-checked") === "true");
    expect(checked.length).toBe(1);
    expect(selected()).toEqual([keyOn("a", "shared")]);

    fireEvent.click(await row("On A"), { metaKey: true });
    expect(selected()).toEqual([]);
  });

  test("Cmd-clicking a checkbox on another machine's row toggles it", async () => {
    setup();
    await everyRowDrawn();
    fireEvent.click(await row("Own b1"), { metaKey: true });
    const onA = (await row("On A")).parentElement!;
    fireEvent.click(within(onA).getByRole("checkbox"));

    expect(selected()).toEqual(["b1", keyOn("a", "shared")]);
    expect(useRemoteWorkspaceStore.getState().active).toBeNull();
  });

  test("a plain click on any row ends the selection and opens that row", async () => {
    setup();
    await everyRowDrawn();
    fireEvent.click(await row("Own b1"), { metaKey: true });
    fireEvent.click(await row("On A"), { metaKey: true });

    fireEvent.click(await row("On B"));
    expect(selected()).toEqual([]);
    expect(useRemoteWorkspaceStore.getState().active).toMatchObject({
      nodeId: "bk_b",
      environmentId: "shared",
    });
  });

  test("a plain click on this window's row also drops other machines' rows", async () => {
    setup();
    await everyRowDrawn();
    fireEvent.click(await row("On A"), { metaKey: true });

    fireEvent.click(await row("Own b1"));
    expect(selected()).toEqual([]);
    expect(appCommandStore(uiStore).getState().selectedEnvironmentId).toBe("b1");
  });
});

describe("ranges", () => {
  test("Shift-click runs from the shown environment over every machine's rows as drawn", async () => {
    setup();
    await everyRowDrawn();
    const onScreen = rowIdsOnScreen();

    // The list mixes machines, whatever the activity order puts first.
    expect(new Set(onScreen).size).toBe(6);
    fireEvent.click(rowWithId(onScreen[0]!));
    fireEvent.click(rowWithId(onScreen.at(-1)!), { shiftKey: true });

    expect(selected()).toEqual(onScreen);
  });

  test("a range can start at another machine's shown environment", async () => {
    setup();
    await everyRowDrawn();
    fireEvent.click(await row("On A"));
    const onScreen = rowIdsOnScreen();
    fireEvent.click(await row("Own b2"), { shiftKey: true });

    const [from, to] = [onScreen.indexOf(keyOn("a", "shared")), onScreen.indexOf("b2")];
    expect(selected()).toEqual(onScreen.slice(Math.min(from, to), Math.max(from, to) + 1));
    expect(selected().length).toBeGreaterThan(1);
  });

  test("in the repository list a range crosses machines and skips a collapsed repository", async () => {
    setup({ sortMode: "project" });
    // The repository list hides a machine that is not connected.
    await row("Own b1");
    await row("On A");
    await row("On B");
    expect(screen.getByTestId("federated-repository-list")).toBeTruthy();
    expect(rowIdsOnScreen()).not.toContain(keyOn("down", "d1"));

    fireEvent.click(await row("Own b1"));
    // Machine B's project reports no repository, so it is a heading of its own.
    act(() =>
      useMachineViewStore
        .getState()
        .setFolderKeyCollapsed(
          repositoryCollapseKey(projectKey(projectRef("bk_b" as BackendId, "rp"))),
          true,
        ),
    );
    await waitFor(() => expect(rowIdsOnScreen()).not.toContain(keyOn("b", "shared")));

    const visible = rowIdsOnScreen();
    expect(visible).toContain(keyOn("a", "a2"));
    fireEvent.click(rowWithId(visible.at(-1)!), { shiftKey: true });
    expect(selected()).toEqual(visible.slice(visible.indexOf("b1")));
    expect(selected().some((id) => id !== "b1")).toBe(true);
  });

  test("a range crosses repository headings and machines as drawn", async () => {
    setup({ sortMode: "project" });
    await row("Own b1");
    await row("On A");
    await row("On B");
    const onScreen = rowIdsOnScreen();
    expect(onScreen).toContain("b1");
    expect(onScreen).toContain(keyOn("b", "shared"));

    fireEvent.click(await row("Own b1"));
    const from = onScreen.indexOf("b1");
    const to = onScreen.indexOf(keyOn("b", "shared"));
    fireEvent.click(await row("On B"), { shiftKey: true });
    expect(selected()).toEqual(onScreen.slice(Math.min(from, to), Math.max(from, to) + 1));
  });
});

describe("bulk actions", () => {
  async function selectAcrossMachines() {
    await everyRowDrawn();
    fireEvent.click(await row("Own b1"), { metaKey: true });
    fireEvent.click(await row("On A"), { metaKey: true });
    fireEvent.click(await row("On B"), { metaKey: true });
    fireEvent.click(await row("On Down"), { metaKey: true });
  }

  test("Stop reaches each environment's own machine and skips an unavailable one", async () => {
    const { fake } = setup();
    await selectAcrossMachines();

    fireEvent.click(screen.getByTitle("Stop selected"));

    await waitFor(() => {
      expect(fake.callsTo("a", "run_environment_lifecycle").map((call) => call.args)).toEqual([
        expect.objectContaining({ environmentIds: ["shared"] }),
      ]);
      expect(fake.callsTo("b", "run_environment_lifecycle").map((call) => call.args)).toEqual([
        expect.objectContaining({ environmentIds: ["shared"] }),
      ]);
    });
    expect(writesTo(fake, "down")).toEqual([]);
    // This window's own environment goes through this window's backend, not the router.
    expect(writesTo(fake, "self")).toEqual([]);
    expect(fake.invoke.mock.calls).toContainEqual([
      "run_environment_lifecycle",
      expect.objectContaining({ kind: "stop", environmentIds: ["b1"] }),
    ]);
    expect(mockToastWarning).toHaveBeenCalledWith(
      "Stop: skipped 1 environment on unavailable machines",
    );
    expect(selected().length).toBe(4);
  });

  test("Restart confirms the captured selection by machine, then stops and starts on the owner", async () => {
    const { fake } = setup();
    await selectAcrossMachines();

    fireEvent.click(screen.getByTitle("Restart selected"));
    let dialog = await screen.findByRole("alertdialog");
    expect(
      within(dialog)
        .getAllByRole("listitem")
        .map((item) => item.textContent),
    ).toEqual(
      expect.arrayContaining([
        "Own b1 on This computer",
        "On A on Machine A",
        "On B on Machine B",
        "On Down on Machine Down (unavailable, skipped)",
      ]),
    );
    // Cancel writes nothing anywhere.
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog") === null).toBe(true));
    expect(writesTo(fake, "a")).toEqual([]);
    expect(writesTo(fake, "b")).toEqual([]);
    expect(fake.invoke.mock.calls.map(([command]) => command)).not.toContain(
      "run_environment_lifecycle",
    );

    // Only the targets on screen are submitted, even if the selection changes.
    fireEvent.click(screen.getByTitle("Restart selected"));
    dialog = await screen.findByRole("alertdialog");
    act(() => appCommandStore(uiStore).getState().setMultiSelection([]));
    fireEvent.click(within(dialog).getByRole("button", { name: "Restart backend" }));
    await waitFor(() => {
      expect(fake.callsTo("a", "run_environment_lifecycle").map((call) => call.args)).toEqual([
        expect.objectContaining({ kind: "restart", environmentIds: ["shared"] }),
      ]);
      expect(fake.callsTo("b", "run_environment_lifecycle").map((call) => call.args)).toEqual([
        expect.objectContaining({ kind: "restart", environmentIds: ["shared"] }),
      ]);
    });
    expect(writesTo(fake, "down")).toEqual([]);
  });

  test("Restart stops then starts on the owner", async () => {
    const { fake } = setup();
    await everyRowDrawn();
    fireEvent.click(await row("On A"), { metaKey: true });

    fireEvent.click(screen.getByTitle("Restart selected"));
    fireEvent.click(await screen.findByRole("button", { name: "Restart backend" }));

    await waitFor(() =>
      expect(writesTo(fake, "a").map((call) => call.command)).toEqual([
        "run_environment_lifecycle",
      ]),
    );
  });

  test("a stopped environment is not stopped again", async () => {
    const { fake, datasets } = setup();
    datasets.a.environments.rp[1]!.status = "stopped";
    await act(() => portalStore.refresh());
    await everyRowDrawn();
    fireEvent.click(await row("Second on A"), { metaKey: true });

    expect((screen.getByTitle("Stop selected") as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByTitle("Restart selected") as HTMLButtonElement).disabled).toBe(true);
    expect(writesTo(fake, "a")).toEqual([]);
  });

  test("only unavailable machines selected: nothing can be sent", async () => {
    setup();
    await everyRowDrawn();
    fireEvent.click(await row("On Down"), { metaKey: true });

    expect((screen.getByTitle("Stop selected") as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByTitle("Delete selected") as HTMLButtonElement).disabled).toBe(true);
  });

  test("a lost answer is reported as unknown, naming the machine", async () => {
    setup({ respond: (call) => (call.connectionId === "a" ? OUTCOME_UNKNOWN : undefined) });
    await everyRowDrawn();
    fireEvent.click(await row("On A"), { metaKey: true });

    fireEvent.click(screen.getByTitle("Stop selected"));

    await waitFor(() =>
      expect(mockToastWarning.mock.calls.map((call) => call[0])).toContain(
        "Stop: outcome unknown on Machine A",
      ),
    );
  });

  test("Delete confirms by machine, reaches each owner, and clears the selection", async () => {
    const { fake } = setup();
    await selectAcrossMachines();

    fireEvent.click(screen.getByTitle("Delete selected"));

    const dialog = await screen.findByRole("alertdialog");
    expect(within(dialog).getByText("Delete 4 Environments")).toBeTruthy();
    const items = within(dialog)
      .getAllByRole("listitem")
      .map((item) => item.textContent);
    expect(items).toContain("Own b1 on This computer");
    expect(items).toContain("On A on Machine A");
    expect(items).toContain("On B on Machine B");
    expect(items).toContain("On Down on Machine Down (unavailable, skipped)");
    // Model a CPU read arriving while confirmation is open, regardless of timer scheduling.
    await act(async () => {
      await portalStore.invokeOnNode("bk_a" as BackendId, "get_system_usage");
    });
    expect(fake.callsTo("a", "get_system_usage").length).toBeGreaterThan(0);
    expect(writesTo(fake, "a")).toEqual([]);

    fireEvent.click(within(dialog).getByRole("button", { name: "Delete all" }));

    await waitFor(() => expect(selected()).toEqual([]));
    expect(fake.callsTo("a", "run_environment_lifecycle").map((call) => call.args)).toEqual([
      expect.objectContaining({ environmentIds: ["shared"] }),
    ]);
    expect(fake.callsTo("b", "run_environment_lifecycle").map((call) => call.args)).toEqual([
      expect.objectContaining({ environmentIds: ["shared"] }),
    ]);
    expect(writesTo(fake, "down")).toEqual([]);
  });

  test("a machine still deleting after a minute is followed, not reported as a failed delete", async () => {
    const { fake } = setup({
      respond: ({ connectionId, command, args }) => {
        if (connectionId !== "a") return undefined;
        if (command === "run_environment_lifecycle") return OUTCOME_UNKNOWN;
        if (command === "get_environment_work" && args.requestId)
          return {
            namespace: "test",
            installationId: "owner",
            operation: {
              kind: "delete",
              environmentId: args.targetId,
              targetId: args.targetId,
              state: "running",
              stage: "deleting",
              actions: ["refresh"],
              revision: 1,
              operationId: "op",
            },
          };
        // Finished by the time it is asked.
        return command === "get_environment" ? null : undefined;
      },
    });
    await everyRowDrawn();
    fireEvent.click(await row("On A"), { metaKey: true });
    fireEvent.click(await row("On B"), { metaKey: true });
    fireEvent.click(screen.getByTitle("Delete selected"));
    const dialog = await screen.findByRole("alertdialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "Delete all" }));
    await waitFor(() =>
      expect(mockToastSuccess.mock.calls.map((call) => call[0])).toEqual([
        "Deleted “On A” on Machine A.",
      ]),
    );
    expect(mockToastError).not.toHaveBeenCalled();
    expect(mockToastWarning).not.toHaveBeenCalled();
    expect(fake.callsTo("a", "run_environment_lifecycle")).toHaveLength(1);
  });

  test("a refused delete is reported while another machine is still deleting", async () => {
    const finished = Promise.withResolvers<null>();
    const operation = (id: unknown, extra: object) => ({
      kind: "delete",
      environmentId: id,
      targetId: id,
      revision: 1,
      operationId: "op",
      ...extra,
    });
    const { fake } = setup({
      respond: ({ connectionId, command, args }) => {
        if (connectionId === "b" && command === "run_environment_lifecycle")
          return (args.environmentIds as string[]).map((environmentId) => ({
            environmentId,
            operation: operation(environmentId, {
              state: "failed",
              stage: "deleting",
              actions: ["review"],
              failure: "Merge in progress",
            }),
          }));
        if (connectionId !== "a") return undefined;
        if (command === "run_environment_lifecycle") return OUTCOME_UNKNOWN;
        if (command === "get_environment_work" && args.requestId)
          return {
            namespace: "test",
            installationId: "owner",
            operation: operation(args.targetId, {
              state: "running",
              stage: "deleting",
              actions: ["refresh"],
            }),
          };
        return command === "get_environment" ? finished.promise : undefined;
      },
    });
    await everyRowDrawn();
    fireEvent.click(await row("On A"), { metaKey: true });
    fireEvent.click(await row("On B"), { metaKey: true });
    fireEvent.click(screen.getByTitle("Delete selected"));
    const dialog = await screen.findByRole("alertdialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "Delete all" }));
    await waitFor(() =>
      expect(mockToastError.mock.calls).toMatchObject([
        [
          "Delete failed on Machine B",
          { description: expect.stringContaining("Merge in progress") },
        ],
      ]),
    );
    expect(mockToastSuccess).not.toHaveBeenCalled();
    finished.resolve(null);
    await waitFor(() =>
      expect(mockToastSuccess.mock.calls.map((call) => call[0])).toEqual([
        "Deleted “On A” on Machine A.",
      ]),
    );
    expect(mockToastError).toHaveBeenCalledTimes(1);
    expect(fake.callsTo("a", "run_environment_lifecycle")).toHaveLength(1);
  });

  test("an environment deleted elsewhere leaves the selection", async () => {
    const { datasets } = setup();
    await everyRowDrawn();
    fireEvent.click(await row("Own b1"), { metaKey: true });
    fireEvent.click(await row("Second on A"), { metaKey: true });
    expect(screen.getByText("2 selected")).toBeTruthy();

    datasets.a.environments.rp.pop();
    await act(() => portalStore.refresh());

    await waitFor(() => expect(selected()).toEqual(["b1"]));
    expect(screen.getByText("1 selected")).toBeTruthy();
  });
});

describe("bulk action admission", () => {
  test.each(["Stop selected", "Restart selected"])(
    "a pending restart blocks %s and repeated activation",
    async (title) => {
      let finish!: () => void;
      const stopped = new Promise<void>((resolve) => {
        finish = resolve;
      });
      const { fake } = setup({
        respond: (call) =>
          call.connectionId === "a" && call.command === "run_environment_lifecycle"
            ? stopped
            : undefined,
      });
      await everyRowDrawn();
      fireEvent.click(await row("On A"), { metaKey: true });
      fireEvent.click(screen.getByTitle("Restart selected"));
      const confirm = await screen.findByRole("button", { name: "Restart backend" });
      // Same batch, before React has rendered disabled controls: the claim must be synchronous.
      act(() => {
        fireEvent.click(confirm);
        fireEvent.click(confirm);
        fireEvent.click(screen.getByTitle(title));
      });
      // A second Restart opens a new confirmation; confirming it is refused by the claim.
      const again = screen.queryByRole("button", { name: "Restart backend" });
      if (again) fireEvent.click(again);
      await waitFor(() => expect(fake.callsTo("a", "run_environment_lifecycle")).toHaveLength(1));
      expect((screen.getByTitle(title) as HTMLButtonElement).disabled).toBe(true);
      expect((screen.getByTitle("Delete selected") as HTMLButtonElement).disabled).toBe(true);
      expect((await row("On A")).getAttribute("aria-busy")).toBe("true");
      expect(fake.callsTo("a", "start_environment_background")).toHaveLength(0);
      await act(async () => {
        finish();
        await stopped;
      });
      await waitFor(() =>
        expect(writesTo(fake, "a").map((call) => call.command)).toEqual([
          "run_environment_lifecycle",
        ]),
      );
      await waitFor(() =>
        expect((screen.getByTitle("Stop selected") as HTMLButtonElement).disabled).toBe(false),
      );
      expect((await row("On A")).hasAttribute("aria-busy")).toBe(false);
    },
  );

  test("a rejection is reported per machine while another target succeeds and can act again", async () => {
    let finish!: () => void;
    const pending = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const { fake } = setup({
      respond: async (call) => {
        if (call.connectionId === "a" && call.command === "run_environment_lifecycle") {
          await pending;
          return new Error("Rejected by owner");
        }
        return undefined;
      },
    });
    await everyRowDrawn();
    fireEvent.click(await row("On A"), { metaKey: true });
    fireEvent.click(await row("On B"), { metaKey: true });
    fireEvent.click(screen.getByTitle("Restart selected"));
    fireEvent.click(await screen.findByRole("button", { name: "Restart backend" }));
    await waitFor(() => expect(fake.callsTo("b", "run_environment_lifecycle")).toHaveLength(1));
    fireEvent.click(screen.getByTitle("Stop selected"));
    await waitFor(() => expect(fake.callsTo("b", "run_environment_lifecycle")).toHaveLength(2));
    expect(fake.callsTo("a", "run_environment_lifecycle")).toHaveLength(1);
    await act(async () => {
      finish();
      await pending;
    });
    await waitFor(() =>
      expect(mockToastError).toHaveBeenCalledWith("Restart failed on Machine A", {
        description: "Rejected by owner",
      }),
    );
    expect(fake.callsTo("a", "start_environment_background")).toHaveLength(0);
    expect(mockToastError).toHaveBeenCalledTimes(1);
    // A rejected claim is released, permitting an explicit new attempt.
    fireEvent.click(screen.getByTitle("Stop selected"));
    await waitFor(() => expect(fake.callsTo("a", "run_environment_lifecycle")).toHaveLength(2));
    await waitFor(() => expect(mockToastError).toHaveBeenCalledTimes(2));
  });

  test("deleting remote rows ignore Cmd/Shift clicks, leave selection and range order, and cannot be stopped", async () => {
    const { fake, datasets } = setup();
    await everyRowDrawn();
    fireEvent.click(await row("On A"), { metaKey: true });
    fireEvent.click(await row("On B"), { metaKey: true });
    datasets.a.environments.rp[0]!.lifecycleOperation = "deleting";
    await act(() => portalStore.refresh());
    await waitFor(() => expect(selected()).toEqual([keyOn("b", "shared")]));
    const deleting = await row("On A");
    expect(rowIdsOnScreen()).not.toContain(keyOn("a", "shared"));
    expect(within(deleting.parentElement!).queryByRole("checkbox") === null).toBe(true);
    fireEvent.click(deleting, { metaKey: true });
    fireEvent.click(deleting, { shiftKey: true });
    fireEvent.keyDown(deleting, { key: "Enter", ctrlKey: true });
    expect(selected()).toEqual([keyOn("b", "shared")]);
    fireEvent.click(screen.getByTitle("Stop selected"));
    await waitFor(() => expect(fake.callsTo("b", "run_environment_lifecycle")).toHaveLength(1));
    expect(writesTo(fake, "a")).toEqual([]);
  });

  test("a failed cleanup on another machine can be selected and bulk deleted to retry it", async () => {
    const { fake, datasets } = setup();
    Object.assign(datasets.a.environments.rp[0]!, {
      lifecycleOperation: "deleting",
      deletionRequestedAt: "2026-11-05T00:00:00.000Z",
      cleanupAfterMergeError: "delete failed",
    });
    await act(() => portalStore.refresh());
    await everyRowDrawn();
    await waitFor(() => expect(rowIdsOnScreen()).toContain(keyOn("a", "shared")));

    fireEvent.click(await row("On A"), { metaKey: true });
    expect(selected()).toEqual([keyOn("a", "shared")]);
    expect(within((await row("On A")).parentElement!).getByRole("checkbox")).toBeTruthy();

    fireEvent.click(screen.getByTitle("Delete selected"));
    const dialog = await screen.findByRole("alertdialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "Delete all" }));

    await waitFor(() =>
      expect(fake.callsTo("a", "run_environment_lifecycle").map((call) => call.args)).toEqual([
        expect.objectContaining({ environmentIds: ["shared"] }),
      ]),
    );
  });

  test("a machine filter limits ranges while later-hidden selections still receive bulk actions", async () => {
    const { fake } = setup();
    await everyRowDrawn();
    fireEvent.click(await row("On B"), { metaKey: true });
    act(() => useMachineViewStore.getState().setMachineFilter(["bk_a"]));
    await waitFor(() => expect(rowIdsOnScreen()).toHaveLength(2));
    expect(rowIdsOnScreen()).toEqual(
      expect.arrayContaining([keyOn("a", "shared"), keyOn("a", "a2")]),
    );
    // Hidden anchor falls back to the clicked row, never a hidden range.
    fireEvent.click(await row("On A"), { shiftKey: true });
    expect(selected()).toEqual([keyOn("a", "shared")]);
    fireEvent.click(await row("Second on A"), { shiftKey: true });
    expect(selected()).toEqual(rowIdsOnScreen());
    act(() => useMachineViewStore.getState().setMachineFilter(["bk_b"]));
    await waitFor(() => expect(rowIdsOnScreen()).toEqual([keyOn("b", "shared")]));
    expect(selected()).toHaveLength(2);
    fireEvent.click(screen.getByTitle("Stop selected"));
    await waitFor(() => expect(fake.callsTo("a", "run_environment_lifecycle")).toHaveLength(1));
    expect(fake.callsTo("a", "run_environment_lifecycle")[0]!.args).toMatchObject({
      kind: "stop",
      environmentIds: expect.arrayContaining(["a2", "shared"]),
    });
    expect(writesTo(fake, "b")).toEqual([]);
  });
});
