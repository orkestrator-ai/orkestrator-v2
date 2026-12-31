import { afterAll, afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { captureLogs } from "@orkestrator/protocol/testing/log-capture";
import * as clipboard from "@/lib/native/clipboard";
import { invoke } from "@/lib/native/backend";
import { mockToastError, resetSonnerMocks } from "../../../../tests/mocks/sonner";

const realClipboard = { ...clipboard };
const writeText = mock(async (_text: string) => undefined);
mock.module("@/lib/native/clipboard", () => ({ ...realClipboard, writeText }));
afterAll(() => {
  mock.module("@/lib/native/clipboard", () => realClipboard);
});

const { openPageOrShowAddress, openPageShowingAddress } = await import("./open-page");

const ADDRESS = "https://github.com/acme/app/pull/12";
const openExternal = mock(async (_url: string) => undefined);
const { orkestrator, orkestratorGateway } = window;

beforeEach(() => {
  resetSonnerMocks();
  writeText.mockReset();
  writeText.mockImplementation(async () => undefined);
  openExternal.mockReset();
  openExternal.mockImplementation(async () => undefined);
  // A desktop client connected to a host on another machine.
  window.orkestratorGateway = { enabled: true, desktop: true };
  window.orkestrator = { ...orkestrator, shell: { openExternal } } as typeof window.orkestrator;
});
afterEach(() => {
  window.orkestrator = orkestrator;
  window.orkestratorGateway = orkestratorGateway;
});

type AddressToast = { description: string; action: { label: string; onClick: () => void } };

describe("openPageOrShowAddress", () => {
  test("opens the page and says nothing", async () => {
    await openPageOrShowAddress(ADDRESS);
    expect(openExternal).toHaveBeenCalledWith(ADDRESS);
    expect(mockToastError).not.toHaveBeenCalled();
  });

  test.each([
    ["the desktop refuses", () => openExternal.mockRejectedValue(new Error("no handler"))],
    [
      "the client has no opener",
      () => {
        window.orkestrator = { ...orkestrator, shell: undefined } as typeof window.orkestrator;
      },
    ],
  ])("shows the address to copy when %s, and does not ask the host", async (_name, fail) => {
    fail();
    const logs = captureLogs();
    try {
      await openPageOrShowAddress(ADDRESS);
      expect(logs.records()).toEqual([
        expect.objectContaining({ level: "error", area: "web.page", event: "open-failed" }),
      ]);
      // An address can carry a token: it never reaches a log line.
      expect(logs.lines.join("\n")).not.toContain("github.com");
    } finally {
      logs.restore();
    }
    const [message, options] = mockToastError.mock.calls[0] as unknown as [string, AddressToast];
    expect(message).toBe("Could not open the page here");
    expect(options.description).toBe(ADDRESS);
    expect(options.action.label).toBe("Copy link");
    options.action.onClick();
    expect(writeText).toHaveBeenCalledWith(ADDRESS);
    expect(
      (invoke as unknown as ReturnType<typeof mock>).mock.calls.some(
        ([command, args]) =>
          command === "open_in_browser" && (args as { url?: string })?.url === ADDRESS,
      ),
    ).toBe(false);
  });
});

describe("openPageShowingAddress", () => {
  test("shows the address and rejects, leaving the log line to its caller", async () => {
    const logs = captureLogs();
    try {
      const failure = new Error("no handler");
      await expect(openPageShowingAddress(ADDRESS, () => Promise.reject(failure))).rejects.toBe(
        failure,
      );
      expect(mockToastError).toHaveBeenCalledTimes(1);
      expect(logs.records()).toEqual([]);
    } finally {
      logs.restore();
    }
  });
});
