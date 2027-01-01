import { afterAll, afterEach, beforeEach, expect, mock, test } from "bun:test";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { captureLogs } from "@orkestrator/protocol/testing/log-capture";
import * as clipboard from "@/lib/native/clipboard";
import { SignInDetails } from "./SignInDetails";

const realClipboard = { ...clipboard };
const writeText = mock(async (_text: string) => undefined);
mock.module("@/lib/native/clipboard", () => ({ ...realClipboard, writeText }));
afterAll(() => {
  mock.module("@/lib/native/clipboard", () => realClipboard);
});

const ADDRESS = "https://github.com/login/device";
const openExternal = mock(async (_url: string) => undefined);
const { orkestrator, orkestratorGateway } = window;

beforeEach(() => {
  writeText.mockClear();
  openExternal.mockClear();
  // A desktop client connected to a host on another machine.
  window.orkestratorGateway = { enabled: true, desktop: true };
  window.orkestrator = { ...orkestrator, shell: { openExternal } } as typeof window.orkestrator;
});
afterEach(() => {
  cleanup();
  window.orkestrator = orkestrator;
  window.orkestratorGateway = orkestratorGateway;
});

test("shows the code and the address, copies each and opens the page on this client", async () => {
  render(<SignInDetails url={ADDRESS} code="WDJB-MJHT" />);
  expect(screen.getByText("WDJB-MJHT")).toBeTruthy();
  expect(screen.getByText(ADDRESS)).toBeTruthy();

  fireEvent.click(screen.getByRole("button", { name: "Copy code" }));
  fireEvent.click(screen.getByRole("button", { name: "Copy link" }));
  expect(await screen.findByRole("button", { name: "Link copied" })).toBeTruthy();
  expect(writeText.mock.calls).toEqual([["WDJB-MJHT"], [ADDRESS]]);

  fireEvent.click(screen.getByRole("button", { name: "Open sign-in page" }));
  expect(openExternal).toHaveBeenCalledWith(ADDRESS);
  expect(screen.queryByRole("alert") === null).toBe(true);
});

test("a client that cannot open a page keeps the address and says to copy it", async () => {
  window.orkestrator = { ...orkestrator, shell: undefined } as typeof window.orkestrator;
  const logs = captureLogs();
  try {
    render(<SignInDetails url={ADDRESS} />);
    fireEvent.click(screen.getByRole("button", { name: "Open sign-in page" }));
    expect((await screen.findByRole("alert")).textContent).toContain("Copy the address");
    expect(screen.getByText(ADDRESS)).toBeTruthy();
    expect(logs.records()).toEqual([
      expect.objectContaining({ level: "error", area: "web.page", event: "open-failed" }),
    ]);
    // A sign-in address can carry a token: it never reaches a log line.
    expect(logs.lines.join("\n")).not.toContain("github.com");
  } finally {
    logs.restore();
  }
});

test("a failure to open one address is not shown for the next", async () => {
  window.orkestrator = { ...orkestrator, shell: undefined } as typeof window.orkestrator;
  const view = render(<SignInDetails url={ADDRESS} code="WDJB-MJHT" />);
  fireEvent.click(screen.getByRole("button", { name: "Open sign-in page" }));
  await screen.findByRole("alert");
  view.rerender(<SignInDetails url={`${ADDRESS}?retry=1`} code="ABCD-EFGH" />);
  expect(screen.queryByRole("alert") === null).toBe(true);
});
