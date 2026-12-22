import { afterEach, expect, mock, test } from "bun:test";
import { cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { renderInAppCommandScope } from "@/test/render-in-node-scope";
import { invoke } from "@/lib/native/backend";
import { ShellQueue } from "../federation/RemoteShellApprovalDialog";
import { AccountMachineProvider } from "./account-machine";
import { RemoteAccessSettings } from "./RemoteAccessSettings";

const api = invoke as unknown as ReturnType<typeof mock>;
afterEach(() => {
  cleanup();
  api.mockReset();
  api.mockImplementation(() => Promise.resolve());
});
const row = {
  id: "one",
  state: "open",
  source: "Desk",
  sourceId: "bk_desk",
  target: "Workshop",
  targetId: "bk_leaf",
  agent: "Codex · tab 9",
  scope: "node · container 8",
  startedAt: Date.now(),
  expiresAt: Date.now() + 90000,
};
const AUTHORITY = { changes: "allowed", unblock: true, auditFailed: false };
function setup(pending = false) {
  let state = {
    ...AUTHORITY,
    nodeId: "bk_desk",
    mode: "off",
    disabled: [],
    revision: 0,
    machines: [{ id: "bk_leaf", name: "Workshop" }],
    sessions: [pending ? { ...row, state: "pending", purpose: "Inspect disk usage" } : row],
  };
  const updates: Record<string, unknown>[] = [];
  api.mockImplementation(async (command: string, args: Record<string, unknown>) => {
    if (command === "get_remote_access") return state;
    if (command === "manage_remote_access") {
      updates.push(args);
      state =
        args.action === "policy"
          ? { ...state, ...args, revision: state.revision + 1 }
          : { ...state, sessions: [] };
      return { ok: true };
    }
  });
  return updates;
}
test("Remote access defaults off, persists modes and overrides, and can terminate the displayed shell", async () => {
  const updates = setup();
  renderInAppCommandScope(<RemoteAccessSettings />);
  const radio = (name: string) => screen.getByRole("radio", { name }) as HTMLInputElement;
  await screen.findByText("Orkestrator shell");
  expect(radio("No Orkestrator shell").checked).toBe(true);
  for (const name of ["With approval", "Always allow"]) {
    fireEvent.click(radio(name));
    await waitFor(() => expect(radio(name).checked).toBe(true));
  }
  const toggle = screen.getByRole("switch", { name: "Allow shells with Workshop" });
  fireEvent.click(toggle);
  await waitFor(() => expect(toggle.getAttribute("aria-checked")).toBe("false"));
  expect(updates[2]).toMatchObject({
    nodeId: "bk_desk",
    action: "policy",
    mode: "always",
    revision: 2,
    disabled: ["bk_leaf"],
  });
  expect(screen.getByText("Desk → Workshop")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Terminate" }));
  await screen.findByText("No active shells.");
  expect(updates[3]).toMatchObject({ nodeId: "bk_desk", action: "terminate", id: "one" });
});
test.each(["Deny", "Approve"])(
  "trusted shell dialog names both endpoints, agent, purpose and scope before %s",
  async (label) => {
    const updates = setup(true);
    renderInAppCommandScope(<ShellQueue owner="bk_desk" />);
    const dialog = await screen.findByRole("alertdialog");
    for (const text of ["Desk", "Workshop", row.agent, row.scope, "Inspect disk usage"])
      expect(dialog.textContent).toContain(text);
    expect(updates).toHaveLength(0);
    fireEvent.click(screen.getByRole("button", { name: label }));
    await waitFor(() =>
      expect(updates).toEqual([{ nodeId: "bk_desk", action: label.toLowerCase(), id: "one" }]),
    );
  },
);
test("failure to read a machine never displays a writable default", async () => {
  api.mockImplementation(async () => {
    throw new Error("offline");
  });
  renderInAppCommandScope(<RemoteAccessSettings />);
  expect((await screen.findByRole("alert")).textContent).toContain("unavailable");
  expect(screen.queryByRole("radio") === null).toBe(true);
});

/** Two backends with their own settings, the second reached through the window's own. */
function twoMachines() {
  const access = (nodeId: string, peer: string, mode: string) => ({
    ...AUTHORITY,
    nodeId,
    mode,
    disabled: [] as string[],
    revision: 0,
    machines: [{ id: peer, name: peer === "bk_leaf" ? "Workshop" : "Desk" }],
    sessions: [] as object[],
  });
  const nodes: Record<string, ReturnType<typeof access>> = {
    bk_desk: access("bk_desk", "bk_leaf", "off"),
    bk_leaf: access("bk_leaf", "bk_desk", "ask"),
  };
  const writes: { on: string; args: Record<string, unknown> }[] = [];
  const answer = (on: string, command: string, args: Record<string, unknown>) => {
    if (command === "get_remote_access") return nodes[on];
    if (command !== "manage_remote_access") return undefined;
    writes.push({ on, args });
    if (args.action === "policy")
      nodes[on] = { ...nodes[on]!, ...args, revision: nodes[on]!.revision + 1 };
    return { ok: true };
  };
  api.mockImplementation(async (command: string, args: Record<string, unknown> = {}) =>
    command === "invoke_on_node"
      ? {
          outcome: "ok",
          result: answer(
            String(args.nodeId),
            String(args.command),
            args.args as Record<string, unknown>,
          ),
        }
      : answer("bk_desk", command, args),
  );
  return { nodes, writes };
}
const settingsFor = (machine: string | null, name: string) => (
  <AccountMachineProvider value={{ machine, name }}>
    <RemoteAccessSettings />
  </AccountMachineProvider>
);

test("switching machines reads and changes the chosen backend, and a peer override survives a reload", async () => {
  const { nodes, writes } = twoMachines();
  const own = renderInAppCommandScope(settingsFor(null, "Desk"));
  await screen.findByRole("switch", { name: "Allow shells with Workshop" });
  own.unmount();

  const other = renderInAppCommandScope(settingsFor("bk_leaf", "Workshop"));
  const toggle = await screen.findByRole("switch", { name: "Allow shells with Desk" });
  expect((screen.getByRole("radio", { name: "With approval" }) as HTMLInputElement).checked).toBe(
    true,
  );
  fireEvent.click(toggle);
  await waitFor(() => expect(toggle.getAttribute("aria-checked")).toBe("false"));
  expect(writes).toEqual([
    {
      on: "bk_leaf",
      args: {
        nodeId: "bk_leaf",
        action: "policy",
        mode: "ask",
        disabled: ["bk_desk"],
        revision: 0,
      },
    },
  ]);
  expect(nodes.bk_desk!.disabled).toEqual([]);
  other.unmount();

  renderInAppCommandScope(settingsFor("bk_leaf", "Workshop"));
  const reloaded = await screen.findByRole("switch", { name: "Allow shells with Desk" });
  expect(reloaded.getAttribute("aria-checked")).toBe("false");
  expect(writes).toHaveLength(1);
});

test("a machine that answers for another one is shown as unavailable, not as its settings", async () => {
  const { nodes } = twoMachines();
  nodes.bk_leaf = nodes.bk_desk!;
  renderInAppCommandScope(settingsFor("bk_leaf", "Workshop"));
  expect((await screen.findByRole("alert")).textContent).toContain("unavailable");
  expect(screen.queryByRole("radio") === null).toBe(true);
});

test("a shell whose process is not confirmed stopped says so and can be stopped again", async () => {
  const { nodes, writes } = twoMachines();
  nodes.bk_desk!.sessions = [{ ...row, state: "closing" }];
  renderInAppCommandScope(<RemoteAccessSettings />);
  expect((await screen.findByText(/not confirmed stopped/)).isConnected).toBe(true);
  fireEvent.click(screen.getByRole("button", { name: "Retry stop" }));
  await waitFor(() =>
    expect(writes).toEqual([
      { on: "bk_desk", args: { nodeId: "bk_desk", action: "terminate", id: "one" } },
    ]),
  );
});

/** One machine's settings as the backend answers them, with every write kept. */
function answering(state: Record<string, unknown>, refusal?: string) {
  const writes: Record<string, unknown>[] = [];
  api.mockImplementation(async (command: string, args: Record<string, unknown>) => {
    if (command === "get_remote_access")
      return {
        ...AUTHORITY,
        nodeId: "bk_leaf",
        mode: "ask",
        disabled: [],
        revision: 4,
        machines: [{ id: "bk_desk", name: "Desk" }],
        sessions: [],
        ...state,
      };
    if (command !== "manage_remote_access") return undefined;
    writes.push(args);
    if (refusal) throw new Error(refusal);
    return { ok: true };
  });
  return writes;
}
const KEY = "0123456789abcdef".repeat(4);
const radios = () => screen.getAllByRole("radio") as HTMLInputElement[];
const button = (name: string) => screen.queryByRole("button", { name }) as HTMLButtonElement | null;

test.each([
  ["desktop", "Change them in the Orkestrator desktop app"],
  ["unconfirmed", "does not trust this command machine's key"],
  ["blocked", "blocks this command machine"],
])(
  "a window the backend refuses (%s) shows the settings and where to change them",
  async (changes, text) => {
    const key = { fingerprint: KEY, state: "new" };
    const writes = answering({
      changes,
      unblock: false,
      machines: [{ id: "bk_desk", name: "Desk", key }],
    });
    renderInAppCommandScope(<RemoteAccessSettings />);
    expect((await screen.findByRole("note")).textContent).toContain(text);
    const group = screen.getByRole("group") as HTMLFieldSetElement;
    expect(group.disabled).toBe(true);
    expect(radios().map((radio) => radio.checked)).toEqual([false, true, false]);
    const toggle = screen.getByRole("switch", { name: "Allow shells with Desk" });
    expect((toggle as HTMLButtonElement).disabled).toBe(true);
    expect(button("Trust the key of Desk") === null).toBe(true);
    fireEvent.click(toggle);
    expect(writes).toEqual([]);
  },
);

test("a new or changed key is trusted only by its own button, as it was shown", async () => {
  const writes = answering({
    machines: [
      { id: "bk_desk", name: "Desk", key: { fingerprint: KEY, state: "changed" } },
      { id: "bk_lap", name: "Laptop", key: { fingerprint: KEY, state: "trusted" } },
    ],
  });
  renderInAppCommandScope(<RemoteAccessSettings />);
  await screen.findByText(/The key of Desk changed/);
  expect(screen.getAllByTitle(KEY)[0]!.textContent).toBe("0123 4567 89ab cdef 0123 4567");
  expect(button("Trust the key of Laptop") === null).toBe(true);
  // Turning access up trusts nothing by itself.
  fireEvent.click(screen.getByRole("radio", { name: "Always allow" }));
  await waitFor(() => expect(writes).toHaveLength(1));
  expect(writes[0]).not.toHaveProperty("controllers");
  await waitFor(() => expect(button("Trust the key of Desk")!.disabled).toBe(false));
  fireEvent.click(button("Trust the key of Desk")!);
  await waitFor(() => expect(writes).toHaveLength(2));
  expect(writes[1]).toEqual({
    nodeId: "bk_leaf",
    action: "policy",
    mode: "ask",
    disabled: [],
    revision: 4,
    controllers: [{ id: "bk_desk", fingerprint: KEY }],
  });
});

test("a key cannot be trusted while shells are off or its machine is blocked", async () => {
  const machines = [{ id: "bk_desk", name: "Desk", key: { fingerprint: KEY, state: "new" } }];
  for (const state of [{ mode: "off" }, { disabled: ["bk_desk"] }]) {
    answering({ machines, ...state });
    const view = renderInAppCommandScope(<RemoteAccessSettings />);
    await screen.findByText(/until you trust its key/);
    expect(button("Trust the key of Desk")!.disabled).toBe(true);
    view.unmount();
  }
});

test("a command machine may block, but not unblock, where the backend says so", async () => {
  answering({
    unblock: false,
    disabled: ["bk_desk"],
    machines: [
      { id: "bk_desk", name: "Desk" },
      { id: "bk_lap", name: "Laptop" },
    ],
  });
  renderInAppCommandScope(<RemoteAccessSettings />);
  const toggle = async (name: string) =>
    (await screen.findByRole("switch", { name: `Allow shells with ${name}` })) as HTMLButtonElement;
  expect((await toggle("Desk")).disabled).toBe(true);
  expect((await toggle("Laptop")).disabled).toBe(false);
});

test("a refused change gives the backend's reason, and an audit failure is explained", async () => {
  answering({ auditFailed: true }, "A command node's key changed. Check it and try again.");
  renderInAppCommandScope(<RemoteAccessSettings />);
  expect((await screen.findByRole("alert")).textContent).toContain("audit log");
  fireEvent.click(screen.getByRole("radio", { name: "Always allow" }));
  expect((await screen.findByText(/key changed\. Check it/)).isConnected).toBe(true);
});
