import { afterEach, expect, test } from "bun:test";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { setDataSavingChosen, startLinkQuality } from "@/lib/link-quality";
import { useUIChromeStore } from "@/stores/uiChromeStore";
import { DataSavingSetting } from "./DataSavingSetting";

const realEntries = performance.getEntriesByType;
let stop: () => void = () => undefined;

afterEach(() => {
  cleanup();
  stop();
  performance.getEntriesByType = realEntries;
  delete window.__orkestratorReducedDataUse;
  setDataSavingChosen(false);
  useUIChromeStore.setState({ dataSaving: false });
});

/** Judge the link from requests that each took `roundTrip` to be answered. */
function measured(roundTrip: number): void {
  performance.getEntriesByType = (() =>
    Array.from({ length: 6 }, (_, index) => ({
      name: "http://127.0.0.1:1/__orkestrator/invoke",
      requestStart: 1 + index,
      responseStart: 1 + index + roundTrip,
      responseEnd: 2 + index + roundTrip,
      transferSize: 400,
    }))) as unknown as typeof realEntries;
  stop = startLinkQuality();
}

test("the switch reflects and changes this client's data-saving preference", () => {
  useUIChromeStore.setState({ dataSaving: false });
  render(<DataSavingSetting />);
  const toggle = screen.getByRole("switch", { name: "Data saving" });
  expect(toggle.getAttribute("aria-checked")).toBe("false");
  fireEvent.click(toggle);
  expect(useUIChromeStore.getState().dataSaving).toBe(true);
  expect(toggle.getAttribute("aria-checked")).toBe("true");
});

test("says that it is adapting to a slow connection, and why", () => {
  render(<DataSavingSetting />);
  const status = screen.getByRole("status");
  expect(status.textContent).toBe("");
  act(() => measured(420));
  expect(status.textContent).toContain("Adapting to a slow connection.");
  expect(status.textContent).toContain("about 420 ms");
  // The user's own choice is not something the app is doing by itself.
  act(() => setDataSavingChosen(true));
  expect(status.textContent).toBe("");
});

test("an open panel follows the device onto a limited connection and off it again", () => {
  measured(20);
  render(<DataSavingSetting />);
  const status = screen.getByRole("status");
  expect(status.textContent).toBe("");
  // As the iOS app reports it: an assignment, with no event and no request.
  act(() => {
    window.__orkestratorReducedDataUse = true;
  });
  expect(status.textContent).toContain("mobile, hotspot or Low Data Mode");
  act(() => {
    window.__orkestratorReducedDataUse = false;
  });
  expect(status.textContent).toBe("");
});

test("names the device's own report of a limited connection", () => {
  window.__orkestratorReducedDataUse = true;
  render(<DataSavingSetting />);
  expect(screen.getByRole("status").textContent).toContain("mobile, hotspot or Low Data Mode");
});
