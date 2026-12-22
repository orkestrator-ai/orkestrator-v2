import { afterEach, expect, test } from "bun:test";
import { act, cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { FederationProvider } from "@/components/federation/FederationProvider";
import { HostPathPickerDialog } from "@/components/host-path/HostPathPickerDialog";
import { useHostPathPickerStore } from "@/lib/host-path-picker";
import { WindowScope } from "@/lib/node-scope/window-scope";
import {
  connectionList,
  installDesktopFake,
  remoteConnection,
  SELF_NODE_ID,
  uninstallDesktopFake,
} from "@/test/federation-desktop-fake";
import { cleanupNodeScopes, FakeNodeClient, renderInNodeScope } from "@/test/render-in-node-scope";
import { ProjectFolders } from "./ProjectFolders";

const project = {
  id: "a",
  name: "Site",
  localPath: "/local/site",
  gitUrl: "https://example.com/org/site.git",
  addedAt: "2026-02-03T00:00:00Z",
  order: 0,
};

afterEach(() => {
  act(() => useHostPathPickerStore.getState().settle(null));
  cleanup();
  cleanupNodeScopes();
  uninstallDesktopFake();
});

test("shows both paths, browses and moves only the selected machine's copy", async () => {
  const windowScope = new WindowScope();
  const client = new FakeNodeClient({
    nodeId: SELF_NODE_ID,
    invoke: { get_project_move: { state: "idle", localPath: project.localPath } },
  });
  windowScope.open({ role: "command", client });
  const leaf = remoteConnection("b", "Studio", "teal");
  const remote = {
    ...project,
    id: "b-project",
    gitUrl: "git@example.com:org/site.git",
    localPath: "/remote/site",
  };
  installDesktopFake({
    list: connectionList([leaf]),
    datasets: {
      b: {
        projects: [remote, { ...remote, id: "other", gitUrl: "https://example.org/other/site" }],
        environments: {},
      },
    },
  });
  let moved = false;
  const other = new FakeNodeClient({
    nodeId: leaf.backendId!,
    invoke: {
      get_project_move: () =>
        moved
          ? { state: "completed", localPath: "/work/new-site" }
          : { state: "idle", localPath: remote.localPath },
      start_project_move: () => {
        moved = true;
        return { state: "running", localPath: remote.localPath };
      },
      list_host_directory: {
        path: "/work",
        home: "/work",
        parent: "/",
        roots: ["/"],
        entries: [],
        truncated: false,
      },
    },
  });
  windowScope.open({ role: "leaf", client: other });
  renderInNodeScope(
    <FederationProvider>
      <ProjectFolders project={project} disabled={false} />
      <HostPathPickerDialog />
    </FederationProvider>,
    { client, windowScope },
  );
  await screen.findByText(remote.localPath);
  expect(screen.getByText(project.localPath)).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Move folder on Studio" }));
  await screen.findByText("Choose a parent folder on Studio");
  const select = screen.getByRole("button", { name: "Select this folder" });
  await waitFor(() => expect(select.hasAttribute("disabled")).toBe(false));
  fireEvent.click(select);
  const name = (await screen.findByLabelText("Folder name")) as HTMLInputElement;
  expect(name.value).toBe("site");
  expect(other.calls("start_project_move")).toHaveLength(0);
  fireEvent.change(name, { target: { value: "new-site" } });
  fireEvent.click(screen.getByRole("button", { name: "Move folder" }));
  await screen.findByText("Folder moved.");
  expect(screen.getByText("/work/new-site")).toBeTruthy();
  expect(other.calls("start_project_move")[0]?.args).toMatchObject({
    projectId: remote.id,
    expectedPath: remote.localPath,
    parent: "/work",
    folderName: "new-site",
  });
  expect(other.calls("list_host_directory")[0]?.args.path).toBe("/remote");
  expect(client.calls("list_host_directory")).toHaveLength(0);
  expect(client.calls("start_project_move")).toHaveLength(0);
});

test("a pre-move backend still shows its path and why the move is unavailable", async () => {
  const client = new FakeNodeClient({
    invoke: {
      get_project_move: () => {
        throw new Error("Unknown backend command: get_project_move");
      },
      get_project: project,
    },
  });
  renderInNodeScope(<ProjectFolders project={project} disabled={false} />, { client });
  await screen.findByText(/Update Orkestrator/);
  expect(screen.getByText(project.localPath)).toBeTruthy();
  expect(screen.getByRole("button", { name: /Move folder on/ }).hasAttribute("disabled")).toBe(
    true,
  );
});

test("reopens on a pending move and follows the outcome even after leaving settings", async () => {
  let state = "running";
  const client = new FakeNodeClient({
    invoke: {
      get_project_move: () => ({
        state,
        localPath: project.localPath,
        message: "Stop environment feature first.",
      }),
    },
  });
  const view = renderInNodeScope(<ProjectFolders project={project} disabled={false} />, { client });
  await screen.findByText(/Moving folder/);
  view.rerender(<div />);
  state = "failed";
  view.rerender(<ProjectFolders project={project} disabled={false} />);
  expect((await screen.findByRole("alert")).textContent).toContain(
    "Stop environment feature first.",
  );
  expect(client.calls("start_project_move")).toHaveLength(0);
});

const hostDirectory = {
  path: "/work",
  home: "/work",
  parent: "/",
  roots: ["/"],
  entries: [],
  truncated: false,
};

/** Opens the picker on `machine`, keeps the folder name and confirms the move. */
async function chooseAndConfirm(machine: string) {
  fireEvent.click(screen.getByRole("button", { name: `Move folder on ${machine}` }));
  const select = await screen.findByRole("button", { name: "Select this folder" });
  await waitFor(() => expect(select.hasAttribute("disabled")).toBe(false));
  fireEvent.click(select);
  await screen.findByLabelText("Folder name");
  fireEvent.click(screen.getByRole("button", { name: "Move folder" }));
}

test("a window holding only a leaf scope still lists and moves that machine's folder", async () => {
  const leaf = new FakeNodeClient({
    nodeId: "leaf-only" as never,
    invoke: {
      get_project_move: { state: "idle", localPath: project.localPath },
      list_host_directory: hostDirectory,
      start_project_move: { state: "running", localPath: project.localPath },
    },
  });
  const view = renderInNodeScope(
    <>
      <ProjectFolders project={project} disabled={false} />
      <HostPathPickerDialog />
    </>,
    { client: leaf, role: "leaf" },
  );
  expect(view.windowScope.findCommandScope()).toBeNull();
  await screen.findByText(project.localPath);
  await chooseAndConfirm("leaf-only");
  await waitFor(() => expect(leaf.calls("start_project_move")).toHaveLength(1));
  expect(leaf.calls("list_host_directory")[0]?.args.path).toBe("/local");
});

test("lists every real checkout of the repository on a machine, skipping a pathless record", async () => {
  const windowScope = new WindowScope();
  const client = new FakeNodeClient({
    nodeId: SELF_NODE_ID,
    invoke: { get_project_move: { state: "idle", localPath: project.localPath } },
  });
  windowScope.open({ role: "command", client });
  const leaf = remoteConnection("b", "Studio", "teal");
  const https = { ...project, id: "https-copy", localPath: "/remote/https" };
  const ssh = {
    ...project,
    id: "ssh-copy",
    gitUrl: "git@example.com:org/site.git",
    localPath: "/remote/ssh",
  };
  installDesktopFake({
    list: connectionList([leaf]),
    datasets: {
      b: {
        projects: [{ ...project, id: "pathless", localPath: null }, https, ssh],
        environments: {},
      },
    },
  });
  windowScope.open({
    role: "leaf",
    client: new FakeNodeClient({
      nodeId: leaf.backendId!,
      invoke: {
        get_project_move: ({ projectId }: { projectId: string }) => ({
          state: "idle",
          localPath: projectId,
        }),
      },
    }),
  });
  renderInNodeScope(
    <FederationProvider>
      <ProjectFolders project={project} disabled={false} />
    </FederationProvider>,
    { client, windowScope },
  );
  await screen.findByText("ssh-copy");
  const rows = screen
    .getAllByRole("button", { name: /Move folder on Studio/ })
    .map((button) => button.getAttribute("aria-label"));
  expect(rows).toEqual([
    "Move folder on Studio · Site (https-co)",
    "Move folder on Studio · Site (ssh-copy)",
  ]);
  expect(screen.getByText("https-copy")).toBeTruthy();
  expect(screen.queryByText("pathless") === null).toBe(true);
});

test("machines are listed in tile order, one machine's copies keeping theirs", async () => {
  const windowScope = new WindowScope();
  const invoke = {
    get_project_move: ({ projectId }: { projectId: string }) => ({
      state: "idle",
      localPath: `/at/${projectId}`,
    }),
  };
  const client = new FakeNodeClient({ nodeId: SELF_NODE_ID, invoke });
  windowScope.open({ role: "command", client });
  const a = remoteConnection("a", "Attic", "rose");
  const b = remoteConnection("b", "Studio", "teal");
  installDesktopFake({
    list: connectionList([a, b]),
    datasets: {
      a: { projects: [{ ...project, id: "attic" }], environments: {} },
      b: {
        projects: [
          { ...project, id: "second" },
          { ...project, id: "first" },
        ],
        environments: {},
      },
    },
    layout: { revision: 1, machineOrder: ["bk_b", SELF_NODE_ID, "bk_a"] },
  });
  for (const leaf of [a, b])
    windowScope.open({
      role: "leaf",
      client: new FakeNodeClient({ nodeId: leaf.backendId!, invoke }),
    });
  renderInNodeScope(
    <FederationProvider>
      <ProjectFolders project={project} disabled={false} />
    </FederationProvider>,
    { client, windowScope },
  );
  await waitFor(() =>
    expect(screen.getAllByText(/^\/at\//).map((path) => path.textContent)).toEqual([
      "/at/second",
      "/at/first",
      "/at/a",
      "/at/attic",
    ]),
  );
});

test("confirms a move without crypto.randomUUID (plain-HTTP clients)", async () => {
  const randomUUID = Object.getOwnPropertyDescriptor(globalThis.crypto, "randomUUID");
  Object.defineProperty(globalThis.crypto, "randomUUID", { value: undefined, configurable: true });
  try {
    const client = new FakeNodeClient({
      invoke: {
        get_project_move: { state: "idle", localPath: project.localPath },
        list_host_directory: hostDirectory,
        start_project_move: { state: "running", localPath: project.localPath },
      },
    });
    renderInNodeScope(
      <>
        <ProjectFolders project={project} disabled={false} />
        <HostPathPickerDialog />
      </>,
      { client },
    );
    await screen.findByText(project.localPath);
    await chooseAndConfirm("This machine");
    await waitFor(() => expect(client.calls("start_project_move")).toHaveLength(1));
    expect(client.calls("start_project_move")[0]?.args.requestKey).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
  } finally {
    if (randomUUID) Object.defineProperty(globalThis.crypto, "randomUUID", randomUUID);
  }
});

test("a start whose reply was lost shows only the outcome of the job it started", async () => {
  let started: string | undefined;
  const client = new FakeNodeClient({
    invoke: {
      get_project_move: () =>
        started
          ? { state: "completed", requestKey: started, localPath: "/work/site" }
          : { state: "completed", requestKey: "an-earlier-move", localPath: project.localPath },
      list_host_directory: hostDirectory,
      start_project_move: ({ requestKey }: { requestKey: string }) => {
        // The backend accepted it, but the reply never arrived.
        started = requestKey;
        throw new Error("Request timed out");
      },
    },
  });
  renderInNodeScope(
    <>
      <ProjectFolders project={project} disabled={false} />
      <HostPathPickerDialog />
    </>,
    { client },
  );
  await screen.findByText("Folder moved.");
  await chooseAndConfirm("This machine");
  // The "Move to" preview also reads /work/site until the backend's answer
  // clears the choice, so wait for that answer before reading the folder.
  await waitFor(() => expect(screen.queryByLabelText("Folder name") === null).toBe(true));
  await screen.findByText("/work/site");
  expect(screen.getByText("Folder moved.")).toBeTruthy();
  expect(screen.queryByRole("alert") === null).toBe(true);
});

test("a start that failed and matches no job keeps its error over an earlier success", async () => {
  const client = new FakeNodeClient({
    invoke: {
      get_project_move: {
        state: "completed",
        requestKey: "an-earlier-move",
        localPath: project.localPath,
      },
      list_host_directory: hostDirectory,
      start_project_move: () => {
        throw new Error("Request timed out");
      },
    },
  });
  renderInNodeScope(
    <>
      <ProjectFolders project={project} disabled={false} />
      <HostPathPickerDialog />
    </>,
    { client },
  );
  await screen.findByText("Folder moved.");
  await chooseAndConfirm("This machine");
  expect((await screen.findByRole("alert")).textContent).toContain("Request timed out");
  await waitFor(() => expect(client.calls("get_project_move").length).toBeGreaterThan(1));
  expect(screen.queryByText("Folder moved.") === null).toBe(true);
});
