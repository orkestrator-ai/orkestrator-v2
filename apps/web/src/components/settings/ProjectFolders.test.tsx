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
