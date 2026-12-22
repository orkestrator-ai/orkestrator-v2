import { takeWorkerGitHubRequest } from "@/lib/settings-navigation";
import { afterEach, describe, expect, mock, test } from "bun:test";
import { act, cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { renderInAppCommandScope } from "@/test/render-in-node-scope";
import type { ProjectCopyOptions, ProjectCopyRecord } from "@orkestrator/protocol/project-copy";
import { emptyPortalLayout } from "@orkestrator/protocol/portal-layout";
import { invoke } from "@/lib/native/backend";
import { portalLayoutStore } from "@/lib/portal/portal-layout";
import { useProjectCopyStore } from "@/stores/projectCopyStore";
import { FederationProvider } from "./FederationProvider";
import { NodeActionRequestsDialog } from "./NodeActionRequestsDialog";
import { ProjectCopyDialog } from "./ProjectCopyDialog";

import { installFakeReadCoordinator } from "@/lib/testing/read-coordinator";
import { resetReadCoordinatorForTests } from "@/lib/read-coordinator";

import { useAsyncUtilHangWatchdog } from "@/test/async-util-hang-watchdog";
const invokeMock = invoke as unknown as ReturnType<typeof mock>;

afterEach(() => {
  cleanup();
  resetReadCoordinatorForTests();
  act(() => useProjectCopyStore.getState().close());
  invokeMock.mockReset();
  invokeMock.mockImplementation(() => Promise.resolve());
});

const OPTIONS: ProjectCopyOptions = {
  source: {
    nodeId: "bk_self",
    projectId: "p1",
    nodeName: "Desk",
    projectName: "site",
    gitUrl: "git@github.com:acme/site.git",
  },
  targets: [
    {
      nodeId: "bk_down",
      nodeName: "Old box",
      available: false,
      hasProject: false,
      projectId: null,
      defaultLocation: null,
      unavailableReason: "Old box is not connected.",
    },
    {
      nodeId: "bk_leaf",
      nodeName: "Build box",
      available: true,
      hasProject: false,
      projectId: null,
      defaultLocation: "/srv/projects/site",
    },
  ],
  candidates: [
    {
      path: ".env",
      kind: "file",
      ignored: true,
      bytes: 12,
      files: 1,
      truncated: false,
      suggested: true,
      heavy: false,
    },
    {
      path: "notes.txt",
      kind: "file",
      ignored: false,
      bytes: 5,
      files: 1,
      truncated: false,
      suggested: false,
      heavy: false,
    },
    {
      path: "node_modules/",
      kind: "directory",
      ignored: true,
      bytes: 5_000_000,
      files: 20_000,
      truncated: true,
      suggested: false,
      heavy: true,
    },
  ],
  candidatesTruncated: false,
  limits: { files: 10_000, bytes: 2 * 1024 * 1024 * 1024 },
};

function record(stage: ProjectCopyRecord["stage"]): ProjectCopyRecord {
  return {
    copyId: "copy-1",
    requestKey: "k",
    source: { nodeId: "bk_self", projectId: "p1", nodeName: "Desk", projectName: "site" },
    target: {
      nodeId: "bk_leaf",
      nodeName: "Build box",
      location: "/srv/projects/site",
      projectId: stage === "completed" ? "p9" : null,
    },
    paths: [".env"],
    rememberFiles: true,
    stage,
    reusedProject: false,
    progress: { files: 1, totalFiles: 1, bytes: 12, totalBytes: 12 },
    skipped: 0,
    tooLarge: [],
    startedAt: "2026-10-24T00:00:00.000Z",
  };
}

useAsyncUtilHangWatchdog();

describe("copying a project to another machine", () => {
  test("suggested files are ticked, dependencies hidden, and the copy names target, location and files", async () => {
    const { clock, document: visibility, coordinator } = installFakeReadCoordinator();
    const copies: Array<Record<string, unknown>> = [];
    let stage: ProjectCopyRecord["stage"] = "cloning";
    invokeMock.mockImplementation(async (command: string, args: Record<string, unknown>) => {
      if (command === "get_project_copy_options") return OPTIONS;
      if (command === "copy_project_to_node") {
        copies.push(args);
        return record("queued");
      }
      if (command === "list_project_copies")
        return [
          {
            ...record(stage),
            progress: {
              files: 1,
              totalFiles: 1,
              bytes: 12,
              totalBytes: 12,
              existing: 1,
              existingBytes: 12,
            },
          },
        ];
      return undefined;
    });
    renderInAppCommandScope(
      <FederationProvider>
        <ProjectCopyDialog />
      </FederationProvider>,
    );
    act(() =>
      useProjectCopyStore.getState().open({ source: { nodeId: "bk_self", projectId: "p1" } }),
    );

    const dialog = await screen.findByTestId("project-copy-dialog");
    await waitFor(() => expect(dialog.textContent).toContain("Copy site from Desk"));
    expect(screen.getByRole("checkbox", { name: ".env" }).getAttribute("data-state")).toBe(
      "checked",
    );
    expect(screen.getByRole("checkbox", { name: "notes.txt" }).getAttribute("data-state")).toBe(
      "unchecked",
    );
    // Dependencies are listed behind a toggle and never ticked.
    expect(screen.queryByRole("checkbox", { name: "node_modules/" }) === null).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: /Dependencies and build output/ }));
    expect(screen.getByRole("checkbox", { name: "node_modules/" }).getAttribute("data-state")).toBe(
      "unchecked",
    );
    // The unavailable machine cannot be picked; the connected one is.
    expect((screen.getByRole("radio", { name: "Old box" }) as HTMLInputElement).disabled).toBe(
      true,
    );
    expect((screen.getByRole("radio", { name: "Build box" }) as HTMLInputElement).checked).toBe(
      true,
    );
    expect((screen.getByLabelText("Location on Build box") as HTMLInputElement).value).toBe(
      "/srv/projects/site",
    );

    fireEvent.click(screen.getByRole("button", { name: "Copy" }));

    await waitFor(() => expect(copies).toHaveLength(1));
    expect(copies[0]).toMatchObject({
      source: { nodeId: "bk_self", projectId: "p1" },
      target: { nodeId: "bk_leaf", location: "/srv/projects/site" },
      paths: [".env"],
      rememberFiles: true,
    });
    await waitFor(() =>
      expect(dialog.textContent).toContain("Cloning the repository on Build box"),
    );
    const count = () =>
      invokeMock.mock.calls.filter(([command]) => command === "list_project_copies").length;
    const initial = count();
    visibility.setVisibility("hidden");
    await act(async () => {
      await clock.advance(30_000);
    });
    expect(count()).toBe(initial);
    stage = "completed";
    visibility.setVisibility("visible");
    await act(async () => {
      await clock.advance(500);
    });
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Open on Build box" })).toBeTruthy(),
    );
    expect(dialog.textContent).toContain("with 0 files (0 B)");
    cleanup();
    const stopped = count();
    await clock.advance(30_000);
    expect(count()).toBe(stopped);
    expect(coordinator.getDiagnostics().entries).toEqual([]);
  });

  test("machines are offered in tile order, the first that can take the copy chosen", async () => {
    const spare = { ...OPTIONS.targets[1]!, nodeId: "bk_spare", nodeName: "Spare box" };
    invokeMock.mockImplementation(async (command: string) =>
      command === "get_project_copy_options"
        ? { ...OPTIONS, targets: [...OPTIONS.targets, spare] }
        : undefined,
    );
    portalLayoutStore.setState({
      layout: {
        ...emptyPortalLayout(),
        revision: 99,
        machineOrder: ["bk_down", "bk_spare", "bk_leaf"],
      },
      loaded: true,
      error: null,
    });
    try {
      renderInAppCommandScope(<ProjectCopyDialog />);
      act(() =>
        useProjectCopyStore.getState().open({ source: { nodeId: "bk_self", projectId: "p1" } }),
      );
      await screen.findByRole("radio", { name: "Spare box" });
      const radios = screen.getAllByRole("radio") as HTMLInputElement[];
      expect(radios.map((radio) => [radio.getAttribute("aria-label"), radio.checked])).toEqual([
        ["Old box", false],
        ["Spare box", true],
        ["Build box", false],
      ]);
    } finally {
      cleanup();
      portalLayoutStore.setState({ layout: emptyPortalLayout(), loaded: false, error: null });
    }
  });

  test("a coordinator's copy request is approved from the copy dialog with the user's choices", async () => {
    const resolved: Array<Record<string, unknown>> = [];
    const retries: Array<Record<string, unknown>> = [];
    let stage: ProjectCopyRecord["stage"] = "copying";
    invokeMock.mockImplementation(async (command: string, args: Record<string, unknown>) => {
      if (command === "get_node_summaries") return { selfId: "bk_self", nodes: [] };
      if (command === "get_node_status") return { nodeId: "bk_self", mode: "command" };
      if (command === "list_node_action_requests") {
        return resolved.length
          ? []
          : [
              {
                requestId: "req-copy",
                kind: "create-project",
                targets: [
                  {
                    nodeId: "bk_leaf",
                    nodeName: "Build box",
                    projectName: "site",
                    files: ["notes.txt"],
                  },
                ],
                requestedBy: { projectId: "p1" },
                reason: "Run the tests there.",
                state: "pending",
              },
            ];
      }
      if (command === "get_project_copy_options") return OPTIONS;
      if (command === "resolve_node_action_request") {
        resolved.push(args);
        return { requestId: "req-copy", state: "executed", result: { code: "copying" } };
      }
      if (command === "copy_project_to_node") {
        retries.push(args);
        stage = "completed";
        return {
          ...record(stage),
          requestKey: "node-action:req-copy:bk_leaf",
          paths: [".env", "notes.txt"],
          actionRequestId: "req-copy",
        };
      }
      if (command === "list_project_copies")
        return [
          {
            ...record(stage),
            requestKey: "node-action:req-copy:bk_leaf",
            paths: [".env", "notes.txt"],
            actionRequestId: "req-copy",
            ...(stage === "failed"
              ? { error: { code: "disk", message: "Disk full on Build box" } }
              : {}),
          },
        ];
      return undefined;
    });
    renderInAppCommandScope(
      <FederationProvider>
        <NodeActionRequestsDialog />
        <ProjectCopyDialog />
      </FederationProvider>,
    );

    const request = await screen.findByTestId("node-action-request");
    expect(request.textContent).toContain("Copy site to Build box?");
    await waitFor(() =>
      expect(
        (screen.getByRole("button", { name: "Review and copy…" }) as HTMLButtonElement).disabled,
      ).toBe(false),
    );
    fireEvent.click(screen.getByRole("button", { name: "Review and copy…" }));

    const dialog = await screen.findByTestId("project-copy-dialog");
    await waitFor(() => expect(dialog.textContent).toContain("Run the tests there."));
    // The request's suggestion is ticked along with the suggested files.
    await waitFor(() =>
      expect(screen.getByRole("checkbox", { name: "notes.txt" }).getAttribute("data-state")).toBe(
        "checked",
      ),
    );
    expect(screen.queryByTestId("node-action-request") === null).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Approve and copy" }));

    await waitFor(() => expect(resolved).toHaveLength(1));
    expect(resolved[0]).toEqual({
      requestId: "req-copy",
      decision: "approve",
      approval: {
        location: "/srv/projects/site",
        paths: [".env", "notes.txt"],
        rememberFiles: true,
      },
    });
    await waitFor(() => expect(dialog.textContent).toContain("Copying files"));
    stage = "failed";
    await waitFor(() => expect(dialog.textContent).toContain("Disk full on Build box"));
    expect(screen.getAllByRole("button", { name: "Close" }).length).toBeGreaterThan(0);
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(retries).toHaveLength(1));
    expect(retries[0]).toMatchObject({
      requestKey: "node-action:req-copy:bk_leaf",
      paths: [".env", "notes.txt"],
      rememberFiles: true,
      target: { nodeId: "bk_leaf" },
    });
    expect(resolved).toHaveLength(1);
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Open on Build box" })).toBeTruthy(),
    );
  });
});

describe("portable worker GitHub access", () => {
  const worker = { nodeId: "bk_leaf", displayName: "Build box", portableWorker: true };
  const policy = { source: "command", containers: true };
  const calls = (name: string) => invokeMock.mock.calls.filter(([command]) => command === name);
  async function start(sync: string, revoked = false, portableWorker = true) {
    const { clock } = installFakeReadCoordinator();
    let saved = false;
    invokeMock.mockImplementation(async (command: string, args: Record<string, unknown>) => {
      if (command === "get_project_copy_options") return OPTIONS;
      if (command === "list_nodes")
        return {
          nodes: [
            saved && !revoked
              ? {
                  ...worker,
                  workerGitHub: policy,
                  workerGitHubSync: "synced",
                }
              : { ...worker, portableWorker },
          ],
        };
      if (command === "set_worker_github_access") {
        saved = true;
        return {
          ...worker,
          workerGitHub: { source: args.source, containers: args.containers },
          workerGitHubSync: sync,
        };
      }
      if (command === "copy_project_to_node")
        return saved
          ? record("cloning")
          : {
              ...record("failed"),
              error: {
                code: "clone-failed",
                message:
                  "No usable GitHub credential is available on this machine. Run `gh auth login` here.",
              },
            };
    });
    renderInAppCommandScope(
      <FederationProvider>
        <ProjectCopyDialog />
      </FederationProvider>,
    );
    act(() =>
      useProjectCopyStore.getState().open({ source: { nodeId: "bk_self", projectId: "p1" } }),
    );
    await screen.findByLabelText("Location on Build box");
    fireEvent.click(screen.getByRole("button", { name: "Copy" }));
    if (!portableWorker) return clock;
    await screen.findByText(/admin access to this Docker host/);
    expect(calls("set_worker_github_access")).toHaveLength(0);
    expect(calls("copy_project_to_node")).toHaveLength(0);
    return clock;
  }

  test("ordinary targets keep their local login advice", async () => {
    await start("synced", false, false);
    await screen.findByText(/gh auth login/);
    expect(calls("set_worker_github_access")).toHaveLength(0);
  });

  test("a confirmed dedicated credential starts a copy immediately when already synced", async () => {
    await start("synced");
    fireEvent.click(screen.getByText("Dedicated token"));
    fireEvent.change(screen.getByLabelText("GitHub personal access token"), {
      target: { value: "ghp_fixture" },
    });
    fireEvent.click(screen.getByText("Trust host and copy"));
    await screen.findByText(/Cloning the repository on Build box/);
    expect(calls("copy_project_to_node")).toHaveLength(1);
    expect(JSON.stringify(calls("copy_project_to_node"))).not.toContain("ghp_fixture");
  });

  test("only starts the copy after the command credential syncs", async () => {
    const clock = await start("pending");
    expect(
      screen.getByRole("switch", { name: "Share with containers" }).getAttribute("aria-checked"),
    ).toBe("true");
    fireEvent.click(screen.getByText("Trust host and copy"));
    await screen.findByText(/Waiting for this worker/);
    expect(calls("set_worker_github_access")[0]?.[1]).toEqual({
      nodeId: "bk_leaf",
      trusted: true,
      ...policy,
    });
    expect(calls("copy_project_to_node")).toHaveLength(0);
    await act(async () => {
      await clock.advance(2000);
    });
    await waitFor(() => expect(calls("copy_project_to_node")).toHaveLength(1));
    expect(calls("copy_project_to_node")[0]?.[1]).toMatchObject({
      paths: [".env"],
      target: { nodeId: "bk_leaf", location: "/srv/projects/site" },
    });
  });

  test("revocation while waiting stops the copy", async () => {
    const clock = await start("pending", true);
    fireEvent.click(screen.getByText("Trust host and copy"));
    await screen.findByText(/Waiting for this worker/);
    await act(async () => {
      await clock.advance(2000);
    });
    await screen.findByText(/GitHub access changed/);
    expect(calls("copy_project_to_node")).toHaveLength(0);
  });

  test.each(["failed", "unavailable"])(
    "a %s sync allows a dedicated token without container sharing",
    async (sync) => {
      await start(sync);
      fireEvent.click(screen.getByText("Dedicated token"));
      const field = screen.getByLabelText("GitHub personal access token");
      expect(field.getAttribute("type")).toBe("password");
      expect((screen.getByText("Trust host and copy") as HTMLButtonElement).disabled).toBe(true);
      fireEvent.change(field, { target: { value: "ghp_fixture" } });
      fireEvent.click(screen.getByRole("switch", { name: "Share with containers" }));
      fireEvent.click(screen.getByText("Trust host and copy"));
      await screen.findByText(/Sync failed|No usable GitHub/);
      expect(calls("set_worker_github_access")[0]?.[1]).toEqual({
        nodeId: "bk_leaf",
        trusted: true,
        source: "dedicated",
        containers: false,
        token: "ghp_fixture",
      });
      expect(calls("copy_project_to_node")).toHaveLength(0);
      expect(screen.getByTestId("project-copy-dialog").textContent).not.toContain("ghp_fixture");
    },
  );

  test("declining tries the clone and replaces old worker advice with a settings link", async () => {
    await start("synced");
    fireEvent.click(screen.getByText("Copy without sharing"));
    await screen.findByText(/not trusted with GitHub access/);
    expect(screen.getByTestId("project-copy-dialog").textContent).not.toContain("gh auth login");
    expect(calls("set_worker_github_access")).toHaveLength(0);
    fireEvent.click(screen.getByText("Settings → Machines → GitHub access"));
    expect(takeWorkerGitHubRequest()).toBe("bk_leaf");
  });
});

describe("portable worker GitHub access that was saved earlier", () => {
  const worker = { nodeId: "bk_leaf", displayName: "Build box", portableWorker: true };
  const policy = { source: "command", containers: true };
  const trusted = (sync: string, access: Record<string, unknown> = policy) => ({
    ...worker,
    workerGitHub: access,
    workerGitHubSync: sync,
  });
  const calls = (name: string) => invokeMock.mock.calls.filter(([command]) => command === name);
  const failedClone = {
    ...record("failed"),
    error: {
      code: "clone-failed",
      message: "No usable GitHub credential is available on this machine.",
    },
  };

  /**
   * Opens the dialog and presses Copy. `reads` answers `list_nodes` in turn
   * (the last answer repeats); an `Error` rejects that read.
   */
  async function start({
    reads,
    copies = [record("cloning")],
    saveSync = "synced",
    approval,
  }: {
    reads: Array<Record<string, unknown> | Error>;
    copies?: ProjectCopyRecord[];
    saveSync?: string;
    approval?: { state: string; resolved: Array<Record<string, unknown>> };
  }) {
    const environment = installFakeReadCoordinator();
    let read = 0;
    let copy = 0;
    invokeMock.mockImplementation(async (command: string, args: Record<string, unknown>) => {
      if (command === "get_project_copy_options") return OPTIONS;
      if (command === "list_nodes") {
        const answer = reads[Math.min(read++, reads.length - 1)];
        if (answer instanceof Error) throw answer;
        return { nodes: [answer] };
      }
      if (command === "set_worker_github_access")
        return trusted(saveSync, { source: args.source, containers: args.containers });
      if (command === "copy_project_to_node") return copies[Math.min(copy++, copies.length - 1)];
      if (command === "list_project_copies") return [];
      if (command === "resolve_node_action_request") {
        approval?.resolved.push(args);
        return { requestId: "req-copy", state: approval?.state ?? "executed" };
      }
      return undefined;
    });
    renderInAppCommandScope(
      <FederationProvider>
        <ProjectCopyDialog />
      </FederationProvider>,
    );
    act(() =>
      useProjectCopyStore.getState().open({
        source: { nodeId: "bk_self", projectId: "p1" },
        ...(approval ? { actionRequestId: "req-copy", targetNodeId: "bk_leaf" } : {}),
      }),
    );
    await screen.findByLabelText("Location on Build box");
    fireEvent.click(screen.getByRole("button", { name: approval ? "Approve and copy" : "Copy" }));
    return environment;
  }

  /**
   * Advances past one access poll. The poll starts in an effect that can run
   * after the waiting text is on screen; advancing before then would schedule
   * it past the only tick, and it would never run (flake 10523).
   */
  const tick = async ({ clock, coordinator }: ReturnType<typeof installFakeReadCoordinator>) => {
    await waitFor(() =>
      expect(
        coordinator
          .getDiagnostics()
          .entries.some(
            ({ id, timerDueAt }) => id.includes("project-copy-github") && timerDueAt !== null,
          ),
      ).toBe(true),
    );
    await act(async () => {
      await clock.advance(2000);
    });
  };

  test("a grant still syncing resumes its wait without writing it again", async () => {
    const environment = await start({
      reads: [trusted("pending"), trusted("pending"), trusted("synced")],
    });
    await screen.findByText(/Waiting for this worker/);
    expect(calls("set_worker_github_access")).toHaveLength(0);
    expect(calls("copy_project_to_node")).toHaveLength(0);
    await tick(environment);
    expect(calls("copy_project_to_node")).toHaveLength(0);
    await tick(environment);
    await waitFor(() => expect(calls("copy_project_to_node")).toHaveLength(1));
    expect(calls("set_worker_github_access")).toHaveLength(0);
  });

  test("a failed status read keeps waiting and the copy starts once the grant syncs", async () => {
    const environment = await start({
      reads: [trusted("pending"), new Error("connection reset"), trusted("synced")],
    });
    await screen.findByText(/Waiting for this worker/);
    await tick(environment);
    await screen.findByText(/Could not check this worker’s sync/);
    expect(screen.queryByText(/Sync failed/) === null).toBe(true);
    expect(screen.queryByText("Trust host and copy") === null).toBe(true);
    await tick(environment);
    await waitFor(() => expect(calls("copy_project_to_node")).toHaveLength(1));
    expect(calls("set_worker_github_access")).toHaveLength(0);
  });

  test("a failed status read followed by a revocation never copies", async () => {
    const environment = await start({
      reads: [trusted("pending"), new Error("connection reset"), { ...worker }],
    });
    await screen.findByText(/Waiting for this worker/);
    await tick(environment);
    await tick(environment);
    await screen.findByText(/GitHub access changed/);
    expect(calls("copy_project_to_node")).toHaveLength(0);
    expect(calls("set_worker_github_access")).toHaveLength(0);
  });

  test("retrying a failed sync does not overwrite a policy changed in Settings", async () => {
    await start({
      reads: [trusted("failed"), trusted("failed", { source: "dedicated", containers: false })],
    });
    await screen.findByText(/Sync failed/);
    fireEvent.click(screen.getByText("Trust host and copy"));
    await screen.findByText(/GitHub access changed/);
    expect(calls("set_worker_github_access")).toHaveLength(0);
    expect(calls("copy_project_to_node")).toHaveLength(0);
  });

  test("retrying a failed sync re-saves the current policy and copies once it syncs", async () => {
    await start({ reads: [trusted("failed")] });
    await screen.findByText(/Sync failed/);
    fireEvent.click(screen.getByText("Trust host and copy"));
    await waitFor(() => expect(calls("copy_project_to_node")).toHaveLength(1));
    expect(calls("set_worker_github_access")).toHaveLength(1);
    expect(calls("set_worker_github_access")[0]?.[1]).toEqual({
      nodeId: "bk_leaf",
      trusted: true,
      ...policy,
    });
  });

  test("a retry after a failed sync that has since landed copies without writing", async () => {
    await start({ reads: [trusted("unavailable"), trusted("synced")] });
    await screen.findByText(/No usable GitHub credential on the command node/);
    fireEvent.click(screen.getByText("Trust host and copy"));
    await waitFor(() => expect(calls("copy_project_to_node")).toHaveLength(1));
    expect(calls("set_worker_github_access")).toHaveLength(0);
  });

  test("Try again waits for a grant that has not synced, then retries the copy", async () => {
    const environment = await start({
      reads: [trusted("failed"), trusted("pending"), trusted("synced")],
      copies: [failedClone, record("cloning")],
    });
    await screen.findByText(/Sync failed/);
    fireEvent.click(screen.getByText("Copy without waiting"));
    await screen.findByText(/Check this worker’s GitHub access and credential sync/);
    expect(calls("copy_project_to_node")).toHaveLength(1);
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await screen.findByText(/Waiting for this worker/);
    expect(calls("copy_project_to_node")).toHaveLength(1);
    await tick(environment);
    await waitFor(() => expect(calls("copy_project_to_node")).toHaveLength(2));
    expect(calls("set_worker_github_access")).toHaveLength(0);
  });

  test("the access step can go back to the copy choices or cancel", async () => {
    await start({ reads: [{ ...worker }] });
    await screen.findByText(/admin access to this Docker host/);
    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    await screen.findByLabelText("Location on Build box");
    fireEvent.click(screen.getByRole("button", { name: "Copy" }));
    await screen.findByText(/admin access to this Docker host/);
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByTestId("project-copy-dialog") === null).toBe(true));
    expect(calls("copy_project_to_node")).toHaveLength(0);
  });

  test("a coordinator's request can be rejected from the access step", async () => {
    const resolved: Array<Record<string, unknown>> = [];
    await start({ reads: [{ ...worker }], approval: { state: "executed", resolved } });
    await screen.findByText(/admin access to this Docker host/);
    fireEvent.click(screen.getByRole("button", { name: "Reject" }));
    await waitFor(() => expect(resolved).toHaveLength(1));
    expect(resolved[0]).toMatchObject({ requestId: "req-copy", decision: "reject" });
    await waitFor(() => expect(screen.queryByTestId("project-copy-dialog") === null).toBe(true));
  });

  test("a coordinator's request that does not execute after trust closes without copying", async () => {
    const resolved: Array<Record<string, unknown>> = [];
    await start({ reads: [{ ...worker }], approval: { state: "expired", resolved } });
    await screen.findByText(/admin access to this Docker host/);
    fireEvent.click(screen.getByText("Trust host and copy"));
    await waitFor(() => expect(resolved).toHaveLength(1));
    expect(resolved[0]).toMatchObject({ requestId: "req-copy", decision: "approve" });
    expect(calls("set_worker_github_access")).toHaveLength(1);
    await waitFor(() => expect(screen.queryByTestId("project-copy-dialog") === null).toBe(true));
    expect(calls("copy_project_to_node")).toHaveLength(0);
  });
});
