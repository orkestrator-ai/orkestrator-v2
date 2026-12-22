import { afterEach, beforeEach, expect, jest, mock, test } from "bun:test";
import { act, cleanup, fireEvent, screen } from "@testing-library/react";
import { invoke } from "@/lib/native/backend";
import { renderInAppCommandScope } from "@/test/render-in-node-scope";
import { ShellQueue } from "./RemoteShellApprovalDialog";

const api = invoke as unknown as ReturnType<typeof mock>;
const POLL_MS = 3000;
const LIFETIME_MS = 90_000;

let sessions: ReturnType<typeof request>[];
let decisions: Record<string, unknown>[];
/** What the backend does next: answers, or fails reads, decisions or both. */
let changes: string;
let failing: { reads?: boolean; decisions?: boolean };

const request = (id: string) => ({
  id,
  state: "pending",
  source: "Desk",
  sourceId: "bk_desk",
  target: "Workshop",
  targetId: "bk_leaf",
  agent: "Codex · tab 9",
  scope: "node · container 8",
  purpose: `purpose ${id}`,
  startedAt: Date.now(),
  expiresAt: Date.now() + LIFETIME_MS,
});

beforeEach(() => {
  jest.useFakeTimers();
  sessions = [request("one")];
  decisions = [];
  failing = {};
  changes = "allowed";
  api.mockImplementation(async (command: string, args: Record<string, unknown>) => {
    if (command === "get_remote_access") {
      if (failing.reads) throw new Error("offline");
      const settings = { nodeId: "bk_desk", mode: "ask", disabled: [], revision: 0, machines: [] };
      return { ...settings, sessions, changes, unblock: false, auditFailed: false };
    }
    if (command !== "manage_remote_access") return undefined;
    decisions.push(args);
    if (failing.decisions) throw new Error("unknown outcome");
    sessions = sessions.filter((row) => row.id !== args.id);
    return { ok: true };
  });
});
afterEach(() => {
  cleanup();
  jest.useRealTimers();
  api.mockReset();
  api.mockImplementation(() => Promise.resolve());
});

/** Let time pass, then every answer it caused arrive. */
async function pass(ms = 0) {
  await act(async () => {
    jest.advanceTimersByTime(ms);
    for (let i = 0; i < 20; i++) await Promise.resolve();
  });
}
const click = async (name: string) => {
  fireEvent.click(screen.getByRole("button", { name }));
  await pass();
};
const dialog = () => screen.queryByRole("alertdialog");
const closed = () => dialog() === null;
const alerts = () => screen.queryAllByRole("alert").map((alert) => alert.textContent);
async function open() {
  renderInAppCommandScope(<ShellQueue owner="bk_desk" />);
  await pass();
  expect(dialog()?.textContent).toContain("purpose one");
}

test("Escape denies, and a click outside decides nothing", async () => {
  await open();
  fireEvent.pointerDown(document.body);
  fireEvent.click(document.body);
  await pass();
  expect(decisions).toEqual([]);
  expect(closed()).toBe(false);
  fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
  await pass();
  expect(decisions).toEqual([{ nodeId: "bk_desk", action: "deny", id: "one" }]);
  expect(closed()).toBe(true);
});

test("a denial the backend never confirmed still closes the popup, and stays closed", async () => {
  await open();
  failing = { decisions: true };
  await click("Deny");
  expect(closed()).toBe(true);
  // The backend still lists it, since the answer was lost.
  await pass(POLL_MS);
  expect(closed()).toBe(true);
  expect(decisions).toHaveLength(1);
});

test("a failed approval says so, is not retried, and closes when the request expires", async () => {
  await open();
  failing = { decisions: true };
  await click("Approve");
  expect(alerts()).toEqual([expect.stringContaining("could not be confirmed")]);
  await pass(POLL_MS * 2);
  expect(decisions).toHaveLength(1);
  failing = { reads: true, decisions: true };
  await pass(LIFETIME_MS);
  expect(closed()).toBe(true);
  expect(decisions).toHaveLength(1);
});

test("losing the connection turns Approve off, and recovery turns it on again", async () => {
  await open();
  const approve = () => screen.getByRole("button", { name: "Approve" }) as HTMLButtonElement;
  failing = { reads: true };
  await pass(POLL_MS);
  expect(alerts()).toEqual([expect.stringContaining("Connection lost")]);
  expect(approve().disabled).toBe(true);
  failing = {};
  await pass(POLL_MS);
  expect(alerts()).toEqual([]);
  expect(approve().disabled).toBe(false);
  await click("Approve");
  expect(decisions).toEqual([{ nodeId: "bk_desk", action: "approve", id: "one" }]);
});

test("while disconnected, Deny still closes the popup", async () => {
  await open();
  failing = { reads: true, decisions: true };
  await pass(POLL_MS);
  await click("Deny");
  expect(closed()).toBe(true);
});

test("the next queued request does not inherit the last one's failed approval", async () => {
  sessions = [request("one"), request("two")];
  await open();
  failing = { decisions: true };
  await click("Approve");
  expect(alerts()).toHaveLength(1);
  // The backend settled the first after all.
  failing = {};
  sessions = sessions.slice(1);
  await pass(POLL_MS);
  expect(dialog()?.textContent).toContain("purpose two");
  expect(alerts()).toEqual([]);
  await click("Deny");
  expect(decisions.at(-1)).toEqual({ nodeId: "bk_desk", action: "deny", id: "two" });
  expect(closed()).toBe(true);
});

test("a window that may not decide explains where to, and closing it answers nothing", async () => {
  changes = "desktop";
  await open();
  expect(dialog()?.textContent).toContain("in the Orkestrator desktop app");
  for (const name of ["Approve", "Deny"])
    expect(screen.queryByRole("button", { name }) === null).toBe(true);
  await click("Close");
  expect(closed()).toBe(true);
  // The request stays open for the desktop, and stays away here.
  await pass(POLL_MS);
  expect(closed()).toBe(true);
  sessions = [request("two")];
  await pass(POLL_MS);
  fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
  await pass();
  expect(closed()).toBe(true);
  expect(decisions).toEqual([]);
});
