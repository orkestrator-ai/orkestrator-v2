import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { toast } from "sonner";
import type { KeepAwakeApi, KeepAwakeState } from "@orkestrator/protocol/keep-awake";
import { KeepAwakeButton } from "./KeepAwakeButton";

let toastError = spyOn(toast, "error");
const originalApi = window.orkestrator;
/** Main's one switch, as every window reaches it. */
let state: KeepAwakeState;
let answer: (enabled: boolean) => Promise<KeepAwakeState>;
const listeners = new Set<(enabled: boolean) => void>();
const set = mock((enabled: boolean) => answer(enabled));
const api: KeepAwakeApi = {
  get: async () => state,
  set,
  onChange(listener) {
    listeners.add(listener);
    return () => void listeners.delete(listener);
  },
};
const change = (enabled: boolean) => {
  state = { enabled };
  for (const listener of listeners) listener(enabled);
};

beforeEach(() => {
  state = { enabled: false };
  answer = async (enabled) => {
    change(enabled);
    return { enabled };
  };
  set.mockClear();
  toastError = spyOn(toast, "error").mockImplementation(() => "toast");
  window.orkestrator = { keepAwake: api } as unknown as Window["orkestrator"];
});
afterEach(() => {
  cleanup();
  toastError.mockRestore();
  window.orkestrator = originalApi;
  expect(listeners.size).toBe(0);
});

const buttons = () => screen.getAllByRole("button", { name: "Keep this computer awake" });
const pressed = () => buttons().map((button) => button.getAttribute("aria-pressed"));
const flame = () => buttons()[0]!.querySelector(".keep-awake-flame")!;
async function renderReady(copies = 1) {
  render(Array.from({ length: copies }, (_, index) => <KeepAwakeButton key={index} />));
  await waitFor(() =>
    expect(buttons().every((button) => !(button as HTMLButtonElement).disabled)).toBe(true),
  );
}

describe("KeepAwakeButton", () => {
  test("a client without the desktop app's switch shows nothing", () => {
    window.orkestrator = {} as Window["orkestrator"];
    const { container } = render(<KeepAwakeButton />);
    expect(container.childElementCount).toBe(0);
  });

  test("turns on and off, and every window shows the same", async () => {
    await renderReady(2);
    expect(pressed()).toEqual(["false", "false"]);
    expect(flame().hasAttribute("data-lit")).toBe(false);
    fireEvent.click(buttons()[0]!);
    await waitFor(() => expect(pressed()).toEqual(["true", "true"]));
    expect(flame().hasAttribute("data-lit")).toBe(true);
    fireEvent.click(buttons()[1]!);
    await waitFor(() => expect(pressed()).toEqual(["false", "false"]));
    expect(set.mock.calls).toEqual([[true], [false]]);
    expect(toastError).not.toHaveBeenCalled();
  });

  test("starts lit when it was on already, and pauses while the window is hidden", async () => {
    state = { enabled: true };
    await renderReady();
    expect(pressed()).toEqual(["true"]);
    expect(flame().hasAttribute("data-paused")).toBe(false);
    const visibility = Object.getOwnPropertyDescriptor(document, "visibilityState");
    try {
      Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
      act(() => void document.dispatchEvent(new Event("visibilitychange")));
      expect(flame().hasAttribute("data-paused")).toBe(true);
    } finally {
      if (visibility) Object.defineProperty(document, "visibilityState", visibility);
      else Reflect.deleteProperty(document, "visibilityState");
    }
    act(() => void document.dispatchEvent(new Event("visibilitychange")));
    expect(flame().hasAttribute("data-paused")).toBe(false);
  });

  test("a refusal keeps it off and says it could not be turned on", async () => {
    answer = async () => ({ enabled: false, failure: "refused" });
    await renderReady();
    fireEvent.click(buttons()[0]!);
    await waitFor(() => expect(toastError).toHaveBeenCalledTimes(1));
    expect(toastError.mock.calls[0]![0]).toBe("Keep awake could not be turned on");
    expect(toastError.mock.calls[0]![1]?.description).toContain("refused");
    expect(pressed()).toEqual(["false"]);
    answer = async () => {
      throw new Error("gone");
    };
    fireEvent.click(buttons()[0]!);
    await waitFor(() => expect(toastError).toHaveBeenCalledTimes(2));
    expect(pressed()).toEqual(["false"]);
  });

  test("says when it could not be turned back on as the app started", async () => {
    state = { enabled: false, failure: "no-service" };
    await renderReady();
    expect(toastError.mock.calls.map(([title]) => title)).toEqual([
      "Keep awake could not be turned back on",
    ]);
  });

  test("clicks while a request is on its way send nothing more", async () => {
    const pending = Promise.withResolvers<KeepAwakeState>();
    answer = () => pending.promise;
    await renderReady();
    fireEvent.click(buttons()[0]!);
    fireEvent.click(buttons()[0]!);
    expect(set).toHaveBeenCalledTimes(1);
    await act(async () => pending.resolve({ enabled: true }));
    expect(pressed()).toEqual(["true"]);
  });

  test("focus explains which computer it is and what it cannot prevent", async () => {
    await renderReady();
    fireEvent.focus(buttons()[0]!);
    const tip = await screen.findByRole("tooltip");
    expect(tip.textContent).toContain("computer running this app");
    expect(tip.textContent).toContain("another machine");
    expect(tip.textContent).toContain("Closing the lid");
    expect(buttons()[0]!.getAttribute("aria-describedby")).toBe(tip.id);
    fireEvent.blur(buttons()[0]!);
  });
});
