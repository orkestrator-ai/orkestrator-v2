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
function setup(pending = false) {
  let state = {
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
