import { afterEach, expect, mock, test } from "bun:test";
import { cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { renderInAppCommandScope } from "@/test/render-in-node-scope";
import { invoke } from "@/lib/native/backend";
import { ShellQueue } from "../federation/RemoteShellApprovalDialog";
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
  expect(screen.queryByRole("radio")).toBeNull();
});
