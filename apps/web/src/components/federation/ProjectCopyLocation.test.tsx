import { afterEach, beforeEach, expect, test } from "bun:test";
import { act, cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import type { BackendId } from "@orkestrator/protocol/federation";
import type { ProjectCopyOptions } from "@orkestrator/protocol/project-copy";
import { HostPathPickerDialog } from "@/components/host-path/HostPathPickerDialog";
import {
  closeInTreeScopes,
  configureInTreeScopes,
  inTreeScopeHolds,
} from "@/lib/federation/in-tree-scopes";
import { pickHostPath, useHostPathPickerStore } from "@/lib/host-path-picker";
import type { NodeScope } from "@/lib/node-scope/node-scope";
import { WindowScope } from "@/lib/node-scope/window-scope";
import { useProjectCopyStore, type ProjectCopyDialogRequest } from "@/stores/projectCopyStore";
import {
  connectionList,
  installDesktopFake,
  remoteConnection,
  SELF_NODE_ID,
  uninstallDesktopFake,
} from "@/test/federation-desktop-fake";
import { cleanupNodeScopes, FakeNodeClient, renderInNodeScope } from "@/test/render-in-node-scope";
import { FederationProvider } from "./FederationProvider";
import { ProjectCopyDialog } from "./ProjectCopyDialog";

const ATTIC = "bk_attic" as BackendId;
const STUDIO = "bk_studio" as BackendId;

const target = (
  nodeId: string,
  nodeName: string,
  defaultLocation: string,
  hasProject = false,
): ProjectCopyOptions["targets"][number] => ({
  nodeId,
  nodeName,
  available: true,
  hasProject,
  projectId: hasProject ? "existing" : null,
  defaultLocation,
});

const OPTIONS: ProjectCopyOptions = {
  source: {
    nodeId: "bk_laptop",
    projectId: "p1",
    nodeName: "Laptop",
    projectName: "Meadow",
    gitUrl: "https://example.com/acme/meadow.git",
  },
  targets: [
    target(ATTIC, "Attic", "/srv/projects/meadow"),
    target(STUDIO, "Studio", "/home/sample/code/meadow"),
    target("bk_shed", "Shed", "/opt/meadow", true),
    target(SELF_NODE_ID, "Desk", "/home/desk/meadow"),
  ],
  candidates: [".env", "notes.txt"].map((path) => ({
    path,
    kind: "file",
    ignored: true,
    bytes: 1,
    files: 1,
    truncated: false,
    suggested: path === ".env",
    heavy: false,
  })),
  candidatesTruncated: false,
  limits: { files: 100, bytes: 1_000 },
};

/**
 * A machine whose folders are `paths`; a name with an extension is a file.
 * `emptyDirectory` replaces what it says about whether a listed folder is empty.
 */
function machine(
  nodeId: BackendId,
  paths: string[],
  { emptyDirectory }: { emptyDirectory?: false | "unsupported" } = {},
): FakeNodeClient {
  const all = new Set(["/", ...paths]);
  const isFile = (path: string) => /\/[^/]*\.[^/]*$/.test(path);
  const parentOf = (path: string) => path.slice(0, path.lastIndexOf("/")) || "/";
  return new FakeNodeClient({
    nodeId,
    invoke: {
      list_host_directory: (args: Readonly<Record<string, unknown>>) => {
        let path = typeof args.path === "string" ? args.path : "/";
        while (!all.has(path)) path = parentOf(path);
        return {
          path,
          requestedFile: null,
          parent: path === "/" ? null : parentOf(path),
          home: "/",
          roots: ["/"],
          truncated: false,
          ...(emptyDirectory === "unsupported"
            ? {}
            : {
                emptyDirectory:
                  emptyDirectory ??
                  !Array.from(all).some((entry) => entry !== "/" && parentOf(entry) === path),
              }),
          entries: Array.from(all)
            .filter((entry) => entry !== "/" && parentOf(entry) === path)
            .filter((entry) => args.showHidden || !entry.includes("/."))
            .map((entry) => ({
              name: entry.slice(entry.lastIndexOf("/") + 1),
              path: entry,
              isDirectory: !isFile(entry),
            }))
            .filter((entry) => entry.isDirectory || args.includeFiles),
        };
      },
      create_host_directory: ({ parent, name }: Readonly<Record<string, unknown>>) => {
        const path = `${parent === "/" ? "" : String(parent)}/${String(name)}`;
        all.add(path);
        return { path };
      },
    },
  });
}

let windowScope: WindowScope;
let desk: FakeNodeClient;
let clients: Record<string, FakeNodeClient>;
let sent: Array<{ command: string; args: Record<string, unknown> }>;
/** How the window connects to another machine; tests replace it. */
let openLeaf: (target: WindowScope, nodeId: BackendId) => Promise<NodeScope>;
let restoreScopes: () => void;

beforeEach(() => {
  sent = [];
  clients = {
    [ATTIC]: machine(ATTIC, ["/srv", "/srv/projects", "/srv/projects/shop", "/srv/projects/a.txt"]),
    [STUDIO]: machine(STUDIO, ["/home", "/home/sample", "/home/sample/code"]),
  };
  openLeaf = async (scope, nodeId) => scope.open({ role: "leaf", client: clients[nodeId]! });
  restoreScopes = configureInTreeScopes({
    host: { kind: "browser", openLeafScope: (scope, nodeId) => openLeaf(scope, nodeId) },
    startServices: () => () => undefined,
    prepare: null,
  });
  windowScope = new WindowScope();
  desk = machine(SELF_NODE_ID, ["/home", "/home/desk"]);
  windowScope.open({ role: "command", client: desk });
  installDesktopFake({
    list: connectionList([
      remoteConnection("attic", "Attic", "teal"),
      remoteConnection("studio", "Studio", "rose"),
    ]),
    datasets: {},
    respondPortal: (command, args) => {
      if (command === "get_project_copy_options") return OPTIONS;
      if (command === "copy_project_to_node" || command === "resolve_node_action_request") {
        sent.push({ command, args });
        // Neither needs to go further here: the dialog only has to send it.
        throw new Error("Stopped by the test");
      }
      return undefined;
    },
  });
});

afterEach(() => {
  act(() => {
    useHostPathPickerStore.getState().settle(null);
    useProjectCopyStore.getState().close();
  });
  cleanup();
  closeInTreeScopes(windowScope);
  cleanupNodeScopes();
  restoreScopes();
  uninstallDesktopFake();
});

async function open(request: Partial<ProjectCopyDialogRequest> = {}) {
  renderInNodeScope(
    <FederationProvider>
      <ProjectCopyDialog />
      <HostPathPickerDialog />
    </FederationProvider>,
    { client: desk, windowScope },
  );
  act(() =>
    useProjectCopyStore.getState().open({
      source: { nodeId: "bk_laptop", projectId: "p1" },
      targetNodeId: ATTIC,
      ...request,
    }),
  );
  await screen.findByLabelText(/^Location on/);
}

const hidden = { hidden: true };
const field = (name: string) => screen.getByLabelText(`Location on ${name}`) as HTMLInputElement;
const type = (name: string, value: string) => fireEvent.change(field(name), { target: { value } });
const pickMachine = (name: string) =>
  fireEvent.click(screen.getByRole("radio", { name, ...hidden }));
const browse = (name: string) =>
  fireEvent.click(screen.getByRole("button", { name: `Browse folders on ${name}` }));
const picker = () => useHostPathPickerStore.getState().request;

/** Waits until the folder browser lists `path`. */
async function listed(path: string) {
  await waitFor(() => expect((screen.getByLabelText("Path") as HTMLInputElement).value).toBe(path));
  await waitFor(() =>
    expect(screen.getByRole("button", { name: "Select this folder" })).toHaveProperty(
      "disabled",
      false,
    ),
  );
}
const select = () => fireEvent.click(screen.getByRole("button", { name: "Select this folder" }));
const released = (nodeId: string) =>
  waitFor(() => expect(inTreeScopeHolds(nodeId, windowScope)).toBe(0));

test("browses the chosen machine from the location's parent and copies into a folder inside the choice", async () => {
  await open();
  expect(field("Attic").value).toBe("/srv/projects/meadow");
  browse("Attic");
  await listed("/srv/projects");
  expect(
    screen.getByText(
      "Choose a folder on Attic. The copy goes into a new folder, “meadow”, inside it.",
    ),
  ).toBeTruthy();
  expect(inTreeScopeHolds(ATTIC, windowScope)).toBe(1);
  // A folder that holds other things: the copy goes beside them.
  select();
  await released(ATTIC);
  expect(field("Attic").value).toBe("/srv/projects/meadow");

  browse("Attic");
  await listed("/srv/projects");
  fireEvent.click(screen.getByRole("button", { name: "shop" }));
  await listed("/srv/projects/shop");
  select();
  await waitFor(() => expect(field("Attic").value).toBe("/srv/projects/shop/meadow"));
  await released(ATTIC);
  expect(sent).toEqual([]);
  expect(desk.calls("list_host_directory")).toHaveLength(0);

  fireEvent.click(screen.getByRole("button", { name: "Copy" }));
  await waitFor(() => expect(sent).toHaveLength(1));
  expect(sent[0]!.args).toMatchObject({
    target: { nodeId: ATTIC, location: "/srv/projects/shop/meadow" },
  });
});

test("a folder created while browsing holds the project's folder, under the name the user typed", async () => {
  await open();
  type("Attic", "/srv/projects/meadow-two");
  browse("Attic");
  await listed("/srv/projects");
  fireEvent.click(screen.getByRole("button", { name: "New folder" }));
  fireEvent.change(screen.getByLabelText("New folder name"), { target: { value: "clients" } });
  fireEvent.click(screen.getByRole("button", { name: "Create" }));
  await listed("/srv/projects/clients");
  select();
  await waitFor(() => expect(field("Attic").value).toBe("/srv/projects/clients/meadow-two"));
  expect(clients[ATTIC]!.calls("create_host_directory")).toHaveLength(1);
});

test.each([
  { holds: "nothing", extra: [], location: "/srv/projects/meadow" },
  {
    holds: "only a hidden file",
    extra: ["/srv/projects/meadow/.env"],
    location: "/srv/projects/meadow/meadow",
  },
  {
    // A broken link, or a folder that is itself a link: nothing is listed.
    holds: "something the listing leaves out",
    extra: [],
    emptyDirectory: false as const,
    location: "/srv/projects/meadow/meadow",
  },
  {
    holds: "nothing an older machine can vouch for",
    extra: [],
    emptyDirectory: "unsupported" as const,
    location: "/srv/projects/meadow/meadow",
  },
])(
  "a chosen folder that already has the name and holds $holds becomes $location",
  async ({ extra, emptyDirectory, location }) => {
    clients[ATTIC] = machine(ATTIC, ["/srv", "/srv/projects", "/srv/projects/meadow", ...extra], {
      emptyDirectory,
    });
    await open();
    browse("Attic");
    await listed("/srv/projects");
    fireEvent.click(screen.getByRole("button", { name: "meadow" }));
    await listed("/srv/projects/meadow");
    select();
    await released(ATTIC);
    expect(field("Attic").value).toBe(location);
  },
);

test("cancelling changes nothing and releases the connection", async () => {
  await open();
  type("Attic", "/srv/elsewhere/meadow");
  fireEvent.click(screen.getByRole("checkbox", { name: "notes.txt" }));
  browse("Attic");
  // The typed parent does not exist: browsing falls back to the nearest that does.
  await listed("/srv");
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  await released(ATTIC);
  expect(field("Attic").value).toBe("/srv/elsewhere/meadow");
  expect(screen.getByRole("radio", { name: "Attic" })).toHaveProperty("checked", true);
  expect(screen.getByRole("checkbox", { name: "notes.txt" }).getAttribute("data-state")).toBe(
    "checked",
  );
  expect(screen.queryByRole("alert") === null).toBe(true);
});

test("each machine keeps its own location, and one that has the project keeps it fixed", async () => {
  await open();
  type("Attic", "/srv/typed");
  pickMachine("Studio");
  expect(field("Studio").value).toBe("/home/sample/code/meadow");
  browse("Studio");
  await listed("/home/sample/code");
  fireEvent.click(screen.getByRole("button", { name: "Parent folder" }));
  await listed("/home/sample");
  select();
  await waitFor(() => expect(field("Studio").value).toBe("/home/sample/meadow"));

  pickMachine("Shed");
  expect(field("Shed").value).toBe("/opt/meadow");
  expect(field("Shed").disabled).toBe(true);
  expect(screen.queryByRole("button", { name: /Browse folders/ }) === null).toBe(true);

  pickMachine("Attic");
  expect(field("Attic").value).toBe("/srv/typed");
  // An emptied field is the user's choice too, not a return to the default.
  type("Attic", "");
  pickMachine("Studio");
  expect(field("Studio").value).toBe("/home/sample/meadow");
  pickMachine("Attic");
  expect(field("Attic").value).toBe("");
});

test("this machine is browsed over its own connection, without holding another", async () => {
  await open();
  pickMachine("Desk");
  browse("Desk");
  await listed("/home/desk");
  select();
  await waitFor(() => expect(picker()).toBeNull());
  expect(inTreeScopeHolds(SELF_NODE_ID, windowScope)).toBe(0);
  expect(clients[ATTIC]!.calls("list_host_directory")).toHaveLength(0);
});

test("a machine that cannot be reached says why, and a typed path still copies", async () => {
  openLeaf = async () => {
    throw new Error("Attic is not connected");
  };
  await open();
  browse("Attic");
  expect((await screen.findByRole("alert")).textContent).toBe(
    "Could not browse Attic: Attic is not connected. You can still type the location.",
  );
  expect(picker()).toBeNull();
  await released(ATTIC);
  type("Attic", "/srv/typed/meadow");
  expect(screen.queryByRole("alert") === null).toBe(true);
  fireEvent.click(screen.getByRole("button", { name: "Copy" }));
  await waitFor(() => expect(sent).toHaveLength(1));
  expect(sent[0]!.args).toMatchObject({ target: { location: "/srv/typed/meadow" } });
});

test("an open connection whose machine has gone is reported beside the field", async () => {
  clients[ATTIC]!.respond("list_host_directory", () => {
    throw new Error("The machine did not answer.");
  });
  await open();
  browse("Attic");
  expect((await screen.findByRole("alert")).textContent).toContain(
    "The machine did not answer. You",
  );
  expect(picker()).toBeNull();
  await released(ATTIC);
});

test("a connection that closes while browsing is reported, not taken for a cancel", async () => {
  await open();
  browse("Attic");
  await listed("/srv/projects");
  act(() => windowScope.get(ATTIC)!.dispose());
  expect((await screen.findByRole("alert")).textContent).toContain("Its connection was closed.");
  expect(field("Attic").value).toBe("/srv/projects/meadow");
  await released(ATTIC);
});

test.each(["another machine", "a typed path", "starting the copy", "closing the dialog"])(
  "%s ends a browse that is still connecting",
  async (interruption) => {
    const connection = Promise.withResolvers<void>();
    openLeaf = async (scope, nodeId) => {
      await connection.promise;
      return scope.open({ role: "leaf", client: clients[nodeId]! });
    };
    await open();
    browse("Attic");
    expect(inTreeScopeHolds(ATTIC, windowScope)).toBe(1);
    if (interruption === "another machine") pickMachine("Studio");
    else if (interruption === "a typed path") type("Attic", "/srv/typed");
    else if (interruption === "starting the copy") {
      // No folder has been picked yet, so the location shown can be copied to.
      fireEvent.click(screen.getByRole("button", { name: "Copy" }));
    } else act(() => useProjectCopyStore.getState().close());
    await released(ATTIC);
    await act(async () => {
      connection.resolve();
      await connection.promise;
    });
    expect(picker()).toBeNull();
    // The late connection was discarded, and nothing was listed over it.
    await waitFor(() => expect(windowScope.get(ATTIC)).toBeNull());
    expect(clients[ATTIC]!.calls("list_host_directory")).toHaveLength(0);
    if (interruption === "another machine") {
      expect(field("Studio").value).toBe("/home/sample/code/meadow");
    }
    expect(sent.map(({ args }) => args.target)).toEqual(
      interruption === "starting the copy"
        ? [{ nodeId: ATTIC, location: "/srv/projects/meadow" }]
        : [],
    );
  },
);

/** Picks Attic's `/srv/projects/meadow` and holds the check of whether it is empty. */
async function pickUnresolved() {
  clients[ATTIC] = machine(ATTIC, ["/srv", "/srv/projects", "/srv/projects/meadow"]);
  browse("Attic");
  await listed("/srv");
  fireEvent.click(screen.getByRole("button", { name: "projects" }));
  await listed("/srv/projects");
  fireEvent.click(screen.getByRole("button", { name: "meadow" }));
  await listed("/srv/projects/meadow");
  const answer = Promise.withResolvers<unknown>();
  clients[ATTIC]!.respond("list_host_directory", () => answer.promise);
  select();
  await waitFor(() => expect(picker()).toBeNull());
  return answer;
}

test.each([
  { action: "Copy", actionRequestId: undefined },
  { action: "Approve and copy", actionRequestId: "req-1" },
])(
  "$action waits for the location of a folder just picked",
  async ({ action, actionRequestId }) => {
    await open({ ...(actionRequestId ? { actionRequestId } : {}), location: "/srv/old/meadow" });
    const answer = await pickUnresolved();
    const copy = () => screen.getByRole("button", { name: action });
    await waitFor(() => expect(copy()).toHaveProperty("disabled", true));
    expect(field("Attic").value).toBe("/srv/old/meadow");
    fireEvent.click(copy());
    expect(sent).toEqual([]);

    await act(async () => {
      answer.resolve({ path: "/srv/projects/meadow", entries: [], emptyDirectory: true });
      await answer.promise;
    });
    await waitFor(() => expect(copy()).toHaveProperty("disabled", false));
    expect(field("Attic").value).toBe("/srv/projects/meadow");
    fireEvent.click(copy());
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]!.args).toMatchObject(
      actionRequestId
        ? { approval: { location: "/srv/projects/meadow" } }
        : { target: { location: "/srv/projects/meadow" } },
    );
  },
);

test.each(["typing a path", "another machine", "a failed check"])(
  "%s ends the wait for a picked folder, and the copy can start",
  async (ending) => {
    await open({ location: "/srv/old/meadow" });
    const answer = await pickUnresolved();
    const copy = () => screen.getByRole("button", { name: "Copy" });
    await waitFor(() => expect(copy()).toHaveProperty("disabled", true));
    if (ending === "typing a path") type("Attic", "/srv/typed");
    else if (ending === "another machine") pickMachine("Studio");
    else {
      await act(async () => {
        answer.reject(new Error("The machine did not answer."));
        await answer.promise.catch(() => undefined);
      });
      expect((await screen.findByRole("alert")).textContent).toContain("did not answer");
      expect(field("Attic").value).toBe("/srv/old/meadow");
    }
    await waitFor(() => expect(copy()).toHaveProperty("disabled", false));
    await released(ATTIC);
  },
);

test("an answer that arrives after another machine was picked changes neither location", async () => {
  clients[ATTIC] = machine(ATTIC, ["/srv", "/srv/projects", "/srv/projects/meadow"]);
  await open();
  browse("Attic");
  await listed("/srv/projects");
  fireEvent.click(screen.getByRole("button", { name: "meadow" }));
  await listed("/srv/projects/meadow");
  // Hold the check of whether the chosen folder is empty.
  const answer = Promise.withResolvers<unknown>();
  clients[ATTIC]!.respond("list_host_directory", () => answer.promise);
  select();
  await waitFor(() => expect(picker()).toBeNull());
  pickMachine("Studio");
  await released(ATTIC);
  await act(async () => {
    answer.resolve({ path: "/srv/projects/meadow", entries: [{}], emptyDirectory: false });
    await answer.promise;
  });
  expect(field("Studio").value).toBe("/home/sample/code/meadow");
  pickMachine("Attic");
  expect(field("Attic").value).toBe("/srv/projects/meadow");
});

test("closing the dialog closes its folder browser, but not one opened since", async () => {
  await open();
  browse("Attic");
  await listed("/srv/projects");
  act(() => useProjectCopyStore.getState().close());
  await released(ATTIC);
  expect(picker()).toBeNull();

  const view = new AbortController();
  const first = pickHostPath({ nodeId: SELF_NODE_ID, mode: "directory", signal: view.signal });
  let second: Promise<string | null>;
  act(() => {
    second = pickHostPath({ nodeId: SELF_NODE_ID, mode: "directory", title: "Second" });
  });
  expect(await first).toBeNull();
  act(() => view.abort());
  expect(picker()?.title).toBe("Second");
  act(() => useHostPathPickerStore.getState().settle(null));
  expect(await second!).toBeNull();
  expect(
    await pickHostPath({ nodeId: SELF_NODE_ID, mode: "directory", signal: view.signal }),
  ).toBeNull();
  expect(picker()).toBeNull();
});

test("approving a coordinator's request copies to the location browsed instead of its suggestion", async () => {
  await open({
    actionRequestId: "req-1",
    targetNodeId: ATTIC,
    location: "/srv/suggested/plan-b",
  });
  expect(field("Attic").value).toBe("/srv/suggested/plan-b");
  browse("Attic");
  await listed("/srv");
  fireEvent.click(screen.getByRole("button", { name: "projects" }));
  await listed("/srv/projects");
  select();
  await waitFor(() => expect(field("Attic").value).toBe("/srv/projects/plan-b"));
  expect(sent).toEqual([]);
  fireEvent.click(screen.getByRole("button", { name: "Approve and copy" }));
  await waitFor(() => expect(sent).toHaveLength(1));
  expect(sent[0]).toMatchObject({
    command: "resolve_node_action_request",
    args: { decision: "approve", approval: { location: "/srv/projects/plan-b" } },
  });
});

test.each(["/", "C:/", "C:\\"])(
  "the location %s names no folder and falls back to the default folder and name",
  async (location) => {
    await open();
    type("Attic", location);
    browse("Attic");
    await listed("/srv/projects");
    expect(picker()?.title).toContain("a new folder, “meadow”,");
    select();
    await waitFor(() => expect(field("Attic").value).toBe("/srv/projects/meadow"));
  },
);
